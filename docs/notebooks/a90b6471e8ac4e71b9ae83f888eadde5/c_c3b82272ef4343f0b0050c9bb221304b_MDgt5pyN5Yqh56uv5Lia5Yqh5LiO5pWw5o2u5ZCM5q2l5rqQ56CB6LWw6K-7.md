# 08 · 服务端业务与数据同步：函数级源码走读

本文接续 [07 · 登录与改密](07-核心流程函数级源码走读(登录与改密鲁棒性).md)，从当前工作区源码出发，学习 API 分发、成长奖励、权益签名、云记忆和角色档案。规则会随代码调整；下列数值以 `shared/progress-rules.mjs` 为准。

## 1. 从请求走到业务函数

阅读顺序：`server/src/worker.js` 的 `fetch()` → `server/src/app.js` 的 `createApi()` / `handle()` → `route()` → 具体业务函数 → `server/src/db.js`。

1. `worker.fetch()` 将 `/api` 与 `/api/` 开头的请求交给 API，其余交给静态资源处理；符合条件的无扩展名页面深链接可回退到 `index.html`。未知 API 不会回退成页面。
2. `handle()` 统一处理来源检查、OPTIONS、上下文（数据库、发信器、当前时间、客户端 IP）、响应安全头和错误。允许来源来自 `ALLOWED_ORIGINS` 与请求自身 origin；无 Origin 的请求不会因缺失 Origin 被拒绝。业务接口自身仍需鉴权。
3. `route()` 按方法和路径分发，需读取 JSON 的路由通过 `readJson(request, 64 * 1024)` 限制请求体；其中删除聊天记录容忍读取 JSON 失败并以空对象继续，意味着该路由的错误处理有特别行为，应结合代码检查。
4. 非下载 API 成功响应使用 `Cache-Control: no-store`；公共下载接口可使用公共缓存。错误响应由 `errorResponse()` 统一转换。不要把 CORS 当成鉴权：用户身份由受保护业务函数的 `authenticate()` 确认。

`server/src/backend-worker.js` 是另一入口，API 和定时任务复用完整 Worker，非 API 返回占位文字；部署入口应看所使用的 Wrangler 配置。

## 2. 签到与成长：服务端决定奖励

关键文件：`server/src/progress.js`、`shared/progress-rules.mjs`、`server/migrations/0001_init.sql`。

### 2.1 `checkIn()`：一次签到的执行顺序

`authenticate()` → 以服务端 `now` 和 `Asia/Shanghai` 计算业务日 → 向 `login_days` 插入 `(user_id, business_date)`，唯一冲突时不重复插入 → `applyLedgerForDay()` 尝试发奖 → 计算累计签到日、补记可解锁皮肤 → `progressResponse()` 返回进度和签名快照。

- 当天重复请求返回 `counted: false`；即使签到记录已经存在，代码仍尝试插入当日奖励流水。这能修复“签到记录已写入、奖励流水尚未写入”时的中断，流水唯一键防止重复奖励。
- 当前初始好感度 35，范围 35–100，每日签到 +2。签到和互动奖励共用每日好感度上限 12；如果额度已用尽，签到天数仍可增加，但签到奖励可能不再增加。
- 注册时会创建 `user_progress`；`progressRow()` 也负责缺失时初始化。`login_days` 的日期以服务端业务日为准，不依赖客户端时钟。

### 2.2 `submitEvents()` 与 `applyLedgerForDay()`：去重、限额、记账

客户端提交 `events`，每次最多 20 条；每条只接受合法的 `eventId` 和指定 `type`。服务端使用规则表计算数值，不采信客户端提交的奖励金额或用户 ID。

| 类型 | 每次好感度 | 同类每日上限 |
| --- | ---: | ---: |
| `message` | 1 | 8 |
| `pet-interaction` | 1 | 6 |
| `manual-voice` | 1 | 3 |

`progress_events` 按用户和事件 ID 识别重复；`reward_ledger` 再以唯一键防止流水重复。`applyLedgerForDay()` 使用 D1 `batch()`，在事务中按类型次数与全局额度条件插入流水、累加进度、标记流水已应用。结果可为 `accepted`、`duplicate`、`capped` 或 `rejected`。

注意事务边界：事件登记及之后更新 `accepted/reason` 不在上述流水 batch 中。不能因此宣称整次 `submitEvents()` 连同所有事件是单一事务；排查中断时应分别检查两张表。

### 2.3 `addEligibleSkins()` / `progressResponse()`：永久解锁与离线快照

`eligibleSkins()` 按好感度或累计签到天数筛选，`addEligibleSkins()` 将符合条件的记录写入 `skin_unlocks`，冲突时不删除已有记录。`skinCatalog()` 还处理基础服装与旧 ID 到新 ID 的兼容。规则来源为 `shared/outfit-rules.json` 和相关模块。

`entitlementPayload()` 包含用户 ID、好感度、签到天数、已解锁 ID、规则版本和签发时间；`signSnapshot()` 对规范化 JSON 使用 ES256 私钥签名，客户端用公钥验证。它是已确认权益的缓存凭证，不是访问 API 的令牌。若签名配置产生 `ApiError`，`progressResponse()` 返回 `entitlement: null`，进度仍可读取；其他非 `ApiError` 不会被此处吞掉。签名不提供数据保密，也不保证被修改过的客户端无法绕过自身检查。

## 3. 云记忆：开关、版本和冲突

关键文件：`server/src/memory.js`、`server/migrations/0004_cloud_memory.sql`。先看 `getSettings()` / `putSettings()`，再看 `putMemory()`、`deleteMemory()`，最后看对话接口。

- 默认 `syncMemory`、`syncChat` 均为 false；两个开关独立。打开相应开关后才允许写入相应类别，读取及删除函数并不依赖开关。提交设置时只有值严格等于 `true` 才开启，未提交的另一个字段会被置为 false。
- 所有数据按 `authenticate()` 得出的用户 ID 限定，角色 ID 只允许字母、数字、下划线和连字符，长度 1–64。云记忆上限 12,000 Unicode 码点，并过滤部分控制字符。
- `putMemory()` 接收 `text` 和非负整数 `baseVersion`。对未删除记录，版本不符返回 `409 memory_conflict` 和远端内容；版本匹配后仍以 `WHERE version = ? AND deleted_at IS NULL` 做条件更新，避免两个设备读取相同版本后都成功覆盖。
- `deleteMemory()` 清空文本、递增版本并标记 `deleted_at`；它没有 `baseVersion` 条件，属于软删除。重建已删除记录时允许旧客户端的低版本，服务端通过 `max(baseVersion, currentVersion) + 1` 保证新版本递增。因此不要把“所有删除和重建都做了版本冲突保护”当成当前实现。
- 数据以 UTF-8 明文存入 D1，只有文字，不是端到端加密；不应把这里当成存储图片、音频或完整本地状态文件的接口。

示例：设备 A 和 B 都读到版本 3。A 以 3 写入得到版本 4；B 再以 3 写入会得到 409 和版本 4 的远端内容，客户端应先决定如何合并，再用新版本重试。

## 4. 云文字对话与角色档案

### `postChat()` / `getChat()` / `deleteChat()`

上传前检查 `syncChat`、会话 ID、消息 ID、`user` / `assistant` 角色、非空文本和时间。一次 1–50 条，每条文本最多 4,000 Unicode 码点，用户活跃消息总量上限 2,000。`(user_id, id)` 是消息主键：同一角色相同 ID 可更新，其他角色已占用该 ID 时返回 `409 message_conflict`。重试已有活跃消息不会被当作新增条数；软删除消息重新上传会再次计入额度。

分页使用 `created_at < before`，降序查询后反转输出为时间正序，最大 50 条。此游标只含时间戳，同一时间戳跨页时应留意边界；代码不提供复合游标保证。`deleteChat()` 根据可选 `conversationId` 软删除指定会话或整个角色的对话；软删除不是物理擦除，且同 ID 的后续上传可使记录重新激活。配额检查和逐条写入不是单一事务，不应推断它对并发请求提供严格原子限额。

### `listCharacters()` / `saveCharacter()`

`server/src/character-profiles.js` 按已认证用户读写名字和文字设定。写入仅接受 `name`、`persona`，名字非空且最长 60 个 JavaScript 字符单位，设定最长 12,000；SQL 允许更新已有角色或新增至最多 100 个。路由 `PUT /api/v1/characters/:id` 的 ID 限制为 1–100 位字母、数字、下划线或连字符，并排除 `yukino`。这是角色档案，和上面的角色长期记忆是不同数据表、不同接口。

## 5. 用测试反向验证理解

在项目根目录运行 `npm run api:test`；只想聚焦本章可运行：

```powershell
node --test server/test/progress.test.mjs server/test/memory.test.mjs server/test/character-profiles.test.mjs
```

阅读 `progress.test.mjs` 中跨上海午夜签到、并发签到、重放事件和篡改签名测试；阅读 `memory.test.mjs` 中默认关闭、用户隔离、409 冲突、额度边界重试；再看 `character-profiles.test.mjs` 的校验和限制。测试证明所覆盖场景的行为，并不自动证明所有并发或故障场景都安全。

建议练习：画出一次 `POST /api/v1/progress/events` 的数据流；再模拟两个设备同时修改记忆，标出版本检查与条件更新各自阻止了什么。
