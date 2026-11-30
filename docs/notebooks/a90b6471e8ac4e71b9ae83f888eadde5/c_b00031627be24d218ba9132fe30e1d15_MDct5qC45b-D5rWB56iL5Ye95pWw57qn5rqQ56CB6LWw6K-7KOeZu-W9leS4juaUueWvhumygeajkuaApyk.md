# 07 · 核心流程函数级源码走读：登录、改密与系统鲁棒性

> **学习目标**：看懂一个商业级系统是如何处理**"并发竞争、防破解、事务原子性、弱网超时降级"**这些棘手问题的。下面每一段都直接对应项目里的真实函数与源码位置。

---

## 1. 登录流程全解析：`login()` (`server/src/auth.js`)

当用户在前端点击“登录”时，请求最终进入 `server/src/auth.js` 的 `login({request, env, db, body, now})`。它的执行步骤如下：

### 第 1 步：输入清洗与双重限流（防暴力破解）
1. `normalizeEmail(body.email)`：统一转小写、去首尾空格，校验邮箱格式。
2. 校验密码长度上限（JavaScript 字符串 `length <= 512`，按 UTF-16 代码单元计），防止超长字符串消耗过多 CPU。
3. **双维度限流 (`consumeRate`)**：
   - 按 IP 限流：`login:ip:<sha256("ip:" + ip)>`，15 分钟内最多 20 次。
   - 按邮箱限流：`login:email:<sha256(email)>`，15 分钟内最多 10 次。
   - **鲁棒性细节**：IP 和邮箱在存入限流表前都先用 `sha256Hex()` 做了单向哈希脱敏，该限流键不直接保存明文 IP；哈希并不等于匿名化。

### 第 2 步：查用户与防邮箱枚举 (`burnPasswordCheck`)
```javascript
const user = await first(db, 'SELECT * FROM users WHERE email = ?', email);
if (!user) {
  await burnPasswordCheck(body.password);
  if (body.checkAccount === true) fail(404, 'account_not_found', '该邮箱尚未注册账号，请前往注册。');
  fail(401, 'invalid_credentials', '邮箱或密码不正确。');
}
```
- **鲁棒性亮点**：如果数据库里根本没有这个邮箱，系统**不会直接返回错误**！而是调用 `burnPasswordCheck()` 对一个虚拟密码空转一遍完整的 10,000 轮 PBKDF2 哈希计算。
- **为什么？** 这会降低两类请求之间明显的计算耗时差，但首次初始化、旧哈希参数、数据库和网络差异都可能影响耗时，不能保证完全一致。启用 `checkAccount: true` 时该分支还会明确返回 404；验证码登录申请也可能明确返回账号不存在，因此不能宣称该系统整体防止邮箱枚举。

### 第 3 步：密码校验与无感升级 (`verifyPassword` + `needsRehash`)
1. 调用 `verifyPassword(body.password, user.password_hash)`（内部使用 `timingSafeEqual` 辅助比对；不能据此保证整个请求耗时恒定）。
2. 如果密码正确，但 `verified.needsRehash === true`（表示验证成功且存储迭代次数低于当前参数；当前最小允许迭代数与当前值均为 10,000，是否可触发须结合后续参数变更判断）：
   - 现场用新参数重新算一遍 `hashPassword(body.password)`。
   - 用**乐观锁 SQL**更新数据库：
     ```sql
     UPDATE users SET password_hash = ?, updated_at = ?
     WHERE id = ? AND status = 'active' AND password_hash = ? AND security_version = ?
     ```
   - **鲁棒性亮点**：`WHERE` 条件里咬死了旧的 `password_hash` 和 `security_version`。如果在计算新哈希的几十毫秒里，另一个请求刚好修改了密码，这条 `UPDATE` 的 `changes` 会是 `0`，系统立刻中断登录，防止把用户刚改的新密码覆盖掉！

### 第 4 步：原子签发会话 (`createSession` + `sessionResponse`)
- 调用 `server/src/session.js` 的 `createSession()`：
  - 生成 48 字节随机 `refreshToken`，只把它的 `SHA-256` 哈希存入 `sessions` 表。
  - 插入语句使用 `INSERT INTO sessions ... SELECT ... WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND security_version = ?)`，**再次确认密码在登录期间没有被别人篡改**。
- 如果是网页端（`client === 'web'`），通过 `HttpOnly; SameSite=Lax` Cookie 下发 `refreshToken`，`Secure` 根据环境和请求条件设置；HttpOnly 减少脚本直接读取 Cookie 的风险，不能防住所有 XSS 影响；如果是桌面端（`client === 'desktop'`），则在 JSON 响应体中返回给 Electron 主进程加密保管。

---

> 三站登录补充：当前账号服务在请求主机为 `fqxxzyw.cn` 或其子域时，为 refresh Cookie 设置 `Domain=.fqxxzyw.cn`；Cookie 路径、代理和跳转后的刷新流程见 [09-三个网站共享账号与登录态源码走读.md](./09-三个网站共享账号与登录态源码走读.md)。具体生效仍取决于部署和浏览器。

---

## 2. 修改密码全解析：`changePassword()` (`server/src/auth.js`)

已登录用户修改密码，是最容易出现**并发漏洞**和**旧设备未踢出**的地方。

### 第 1 步：身份鉴权与前置校验
1. `authenticate(request, env, db, now)`：
   - 解析请求头 `Authorization: Bearer <JWT>`，验证 HS256 签名与 15 分钟有效期。
   - 查 `sessions` 表确认该会话未被吊销（`revoked_at IS NULL`）。
   - **关键检查**：比对 `Number(user.security_version) !== Number(payload.sv)`，如果不相等说明密码/安全状态已变更，旧 JWT 即使没过期也直接作废！
2. `rate(..., 5, HOUR)`：限制每小时最多改密 5 次。
3. `verifyPassword(body.currentPassword, user.password_hash)`：验证旧密码正确，且新旧密码不能相同（`password_reused`）。

### 第 2 步：`db.batch()` 单事务原子三连击（核心鲁棒性）
为了保证"改密 + 踢掉所有旧设备 + 给当前设备保留新登录态"要么全成功、要么全失败，代码把三条 SQL 放进 `db.batch([...])` 在同一个 SQLite 事务中执行：
1. **改密码并升版本号**：
   - 更新 `users` 表的 `password_hash`，同时把 **`security_version` 加 1**。
   - 条件里必须同时满足：旧密码哈希未变、版本号未变、且当前 `session` 仍处于有效未吊销状态。
2. **吊销名下所有旧设备**：
   - `UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`
   - 只有当第 1 步的新哈希和 `nextSecurityVersion` 已经生效时才执行，把用户在其他电脑/浏览器上的登录态全部踢下线。
3. **为当前设备签发新会话**：
   - 插入一条全新的 `nextSession`，让当前正在操作的设备保持登录，不用用户重新输入一遍新密码。

### 第 3 步：非核心逻辑的失败隔离（优雅降级）
```javascript
// Notification failure never rolls back a successful password change.
await queueSecurityNotice({db, mailer, user, kind: 'password-changed', now});
```
- 改密成功后，系统会发一封"您的密码已修改"的安全提醒邮件。
- **鲁棒性亮点**：哪怕此时邮件服务器挂了，`queueSecurityNotice()` 内部会捕获异常，把邮件记录为 `pending` 存进 `mail_outbox` 表等待后续重试，密码修改已在发信前提交，不会因后续发信回滚；如果写入 outbox 自身失败，接口仍可能报错，不能保证提醒成功送达！

---

## 3. 忘记密码重置：`verifyReset()` & `resetPassword()` (`server/src/auth.js`)

当用户忘记密码时，分三步：`requestReset`（发6位验证码） → `verifyReset`（验证验证码换取一次性 `resetToken`） → `resetPassword`（提交新密码）。

- **防邮箱枚举 (`verifyReset`)**：`verifyReset()` 先验证并消费有效验证码；之后如果邮箱没有对应用户，仍返回不入库的伪 `resetToken`，使该成功响应结构一致，伪令牌无法改密码。请求验证码时 `checkAccount: true` 可能直接返回 404，因此不能据此认定所有路径都隐藏账号存在性。
- **防并发重放 (`resetPassword`)**：如果攻击者或用户连续双击两次“确认重置”，两个请求同时读到未消费的 `resetToken` 并开始计算 PBKDF2。
  - `db.batch()` 中的每一条 `UPDATE` 语句都绑定了 `liveToken` 子查询（检查 `consumed_at IS NULL AND expires_at > now`），并把"将 `password_resets` 标记为 `consumed_at = now`"放在 batch 的最后一句。
  - 利用数据库事务的串行化特性，只有**第一个提交事务的请求**能把 `changes` 变成 1；第二个请求哪怕算完了哈希，也会因为 `consumed_at` 已被改写而直接失败。

---

## 4. Token 刷新并发保护：`rotateSession()` (`server/src/session.js`)

Access Token 只有 15 分钟有效期，过期后客户端需要拿着 Refresh Token 调 `/api/v1/auth/refresh` 换新的。

1. **一次性轮换（Refresh Token Rotation）**：
   - 每次刷新都会作废旧的 Refresh Token（写入 `revoked_at` 和 `replaced_by = nextId`），并签发一个全新的。
2. **盗用检测 vs 多标签页并发竞争（45 秒宽限期）**：
   - 如果一个已经被 `revoked_at` 吊销的旧 Refresh Token 再次发来请求，通常意味着 Token 泄露（黑客或用户其中一方已经用过它了）。正常安全策略是调用 `revokeFamily()` **把整个会话家族全部踢下线**。
   - **但现实中有一个经典坑**：用户同时打开了两个网页标签页，Access Token 同时过期，两个标签页几乎在同一毫秒发起 `/refresh`！第 1 个成功了，第 2 个晚到 50 毫秒，如果直接毁掉整个会话家族，用户就会莫名其妙被踢出登录。
   - **解法 (`REFRESH_REUSE_GRACE_MS = 45 * 1000`)**：
     ```javascript
     if (row.replaced_by && since >= 0 && since < REFRESH_REUSE_GRACE_MS) {
       throw new ApiError(409, 'refresh_in_progress', '登录状态正在更新，请稍后重试。', {retryAfter: 1});
     }
     ```
     如果距离上一次轮换不到 45 秒且存在合法的 `replaced_by`，服务端按时间和 `replaced_by` 返回 `409` 与 `retryAfter: 1`，并不能识别请求者到底是另一标签页还是攻击者；超出宽限期或不满足条件时按重用处理并吊销整族。客户端需要获取最新令牌，单纯一直重试旧令牌不能完成刷新。

---

## 5. 桌面端网络容错：`AccountClient.request()` (`electron/account-client.cjs`)

桌面端软件和纯网页不同，用户经常在**无网络**或**公司/校园弱网**环境下打开软件，绝不能因为连不上云端服务器就卡死或闪退：
1. **协议强制校验 (`validateBase`)**：只允许 `https://` 协议，唯独对本机回环地址（`127.0.0.1` / `localhost`）放行 `http://` 用于本地调试。
2. **默认 9 秒超时 (`AbortController`)**：请求使用默认 9000ms 定时器，可配置或按请求覆盖；中断效果依赖 fetch 实现响应 `AbortSignal`，且此计时器覆盖 fetch 阶段。
3. **优雅降级为离线模式**：捕获到 `AbortError` 或网络错误时，抛出带有 `network: true` 标记的 `AccountError`（提示“无法连接账号服务，已继续使用本地档案”），上层可据此处理网络失败和本地档案。离线权益读取与验签由其他模块负责；本地聊天还取决于模型、配置与资源，不能由此保证始终可用。

## 6. 安全参数与阅读练习

`server/src/password.js` 注释明确指出当前 PBKDF2 为 10,000 轮，是针对运行环境 CPU 限额的候选配置，低于注释列出的推荐值，哈希泄露时离线猜测抵抗能力较弱；源码的限流不能替代对泄露哈希的保护。练习时追踪 `login()`、`verifyReset()` 的每个错误分支，再对照 `server/test/auth.test.mjs`；不要把局部措施当作对所有攻击的证明。
