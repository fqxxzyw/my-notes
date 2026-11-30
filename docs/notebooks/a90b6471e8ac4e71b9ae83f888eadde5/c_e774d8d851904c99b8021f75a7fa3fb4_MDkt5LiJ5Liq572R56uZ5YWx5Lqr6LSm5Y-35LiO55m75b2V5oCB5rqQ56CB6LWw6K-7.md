# 09 · 三个网站如何共享账号、接口和登录态

> 本文依据 2026-11-29 工作区源码及 `wrangler.toml` 整理。配置和代码表明了设计与实现，**不等于已验证当前线上部署、浏览器策略及每一种跳转都成功**。三个站共用的是账号体系与账号 D1；各站业务数据另有自己的数据库。

## 1. 先区分：三个网站，三个数据库

| 项目 | 常用网站 | Worker 入口 | D1 绑定与职责 |
| --- | --- | --- | --- |
| Yukino Companion 官网与账号服务 | `https://yukino.fqxxzyw.cn` | `E:/JAVA/yukino-companion/server/src/worker.js`、`app.js` | `DB = yukino-account`：用户、会话、签到等；`BLOG_DB = fqxxzyw-blog`；`ARCHIVE_DB = loveyukino-community`，用于资料聚合 |
| Personal_web 个人主站 | `https://fqxxzyw.cn`、`https://www.fqxxzyw.cn` | `E:/JAVA/Personal_web/worker/index.ts` | `DB = fqxxzyw-blog`：文章、评论、管理员授权等；`ACCOUNT_DB = yukino-account`：账号查询 |
| loveyukino-community 雪乃档案馆/社区 | `https://loveyukino.fqxxzyw.cn` | `E:/JAVA/loveyukino-community/worker/index.ts` | `DB = loveyukino-community`：帖子、社区身份与贡献等；`ACCOUNT_DB = yukino-account`：账号资料查询 |

打开各仓库的 `wrangler.toml` 可以比对 D1 `database_id`：三个 Worker 的账号绑定 ID 相同；其余两个内容库 ID 各不相同。Worker 内的 `DB`、`ACCOUNT_DB` 是**绑定名称**，不是数据库名，名字不同也可以指向同一个 D1。

```mermaid
flowchart LR
 B[浏览器] --> P[个人站 Worker]
 B --> C[社区 Worker]
 B --> Y[Companion 账号 Worker]
 P -->|账号接口转发 / 鉴权| Y
 C -->|Bearer 鉴权调用 me| Y
 Y --> A[(yukino-account)]
 P --> A
 C --> A
 P --> D[(fqxxzyw-blog)]
 C --> E[(loveyukino-community)]
 Y --> D
 Y --> E
```

共同的连接键主要是账号服务返回的 `user.id`；每个站的帖子、角色和管理员授权不能因为账号相同就自动认为保存在同一个表里。

## 2. 核心接口表：复用了什么

以下路径由 `yukino-companion/server/src/app.js` 分发，真正实现主要在 `server/src/auth.js`、`session.js` 和 `profile.js`。个人站通过自己的 Worker 代理 `/api/v1/*`；社区生产配置默认直接请求 Companion 域名。

| 方法与路径 | 实际用途 | 调用位置示例 |
| --- | --- | --- |
| `POST /api/v1/auth/register/request-code` | 申请注册验证码，返回 challenge 等 | 两站 `src/lib/yukinoAuth.ts` 的 `requestRegisterCode()`；个人站代理另做限制和邮箱存在检查 |
| `POST /api/v1/auth/register` | 提交邮箱、密码、验证码、challengeId 和可选昵称，成功创建账号及会话 | 两站 `registerAccount()`；对应账号服务 `register()` |
| `POST /api/v1/auth/login` | 邮箱和密码登录；`remember` 决定 Cookie 持久属性 | 两站 `loginWithPassword()`；账号服务 `login()` |
| `POST /api/v1/auth/login/request-code` 和 `POST /api/v1/auth/login/code` | 先申请，再凭 challenge 和验证码免密登录 | 个人站 `requestLoginCode()`、`loginWithEmailCode()`；社区 `requestLoginCode()`、`loginWithCode()` |
| `POST /api/v1/auth/refresh` | 用浏览器 Cookie 轮换 refresh token，取得新的 access token 与用户 | 个人站 `refreshSession()`；社区 `refreshAccount()`；官网 `refreshSession()` |
| `POST /api/v1/auth/logout` | 鉴权并撤销当前会话，清 Cookie | 各站退出；服务端另有 `logout-all` 撤销所有设备 |
| `POST /api/v1/auth/password/forgot`、`verify-reset`、`reset` | 申请重置验证码、换一次性授权、提交新密码 | 两站 `yukinoAuth.ts` 中对应函数；社区申请时显式设置 `checkAccount: true` |
| `GET /api/v1/me` | 根据 `Authorization: Bearer <accessToken>` 确认用户及会话 | 两个业务 Worker 都调用账号服务的此接口进行服务端身份核验 |
| `PATCH /api/v1/me` | 修改当前用户昵称 | 个人站 `patchNickname()`、官网账号中心 |
| `GET /api/v1/profile/hub` | 汇总账号/伴侣进度、个人博客互动和社区摘要 | 社区 `readSharedProfile()`、官网账号中心；服务端 `profileHub()` |
| `GET /api/v1/public/downloads` | 获取公开下载信息，不需要登录 | 个人站 `fetchPublicDownloads()` |

`/api/site/me` 是**个人站自己的**角色接口；`/api/session` 是**社区自己的**接口，并非同一个 `/api/v1/me`。它们先利用账号 token 识别用户，再应用各站自己的权限。

## 3. 第一次登录时到底发生什么

以个人站为例：

1. 个人站 `src/components/AuthModal.tsx` 调用 `src/context/AuthContext.tsx` 的 `login()`；后者调用 `src/lib/yukinoAuth.ts` 的 `loginWithPassword()`。
2. 此文件的 `BASE = ''`，所以浏览器发送同源 `POST /api/v1/auth/login` 给个人站 Worker，携带 JSON 和 `X-Client: web`；`credentials: 'include'` 允许浏览器处理 Cookie。
3. 个人站 `worker/index.ts` 对 `/api/v1/*` 构造上游地址 `YUKINO_API_BASE + pathname + search`，转发方法、请求体、`Authorization`、`Cookie` 等。它将上游 `Set-Cookie` 逐条传回浏览器。注册验证码路径还有请求体大小、IP 限流和账号存在检查；由此造成的错误不一定来自上游服务。
4. 账号服务 `auth.js` 的 `login()` 完成校验并调用 `createSession()`；`sessionResponse()` 生成 15 分钟 access token 与用户数据。浏览器客户端的 refresh token 不放进 JSON，而由 `setCookieHeaders()` 发 `yk_refresh`。
5. 个人站 `AuthContext` 的 `storeToken()` 把 access token 放在 React 状态和 `sessionToken` ref 中，随后请求本站 `/api/site/me` 同步管理员角色。Cookie 由浏览器管理；前端 JavaScript 不能直接读取 HttpOnly Cookie。

社区登录差别：`src/lib/yukinoAuth.ts` 生产默认 `YUKINO_BASE = https://yukino.fqxxzyw.cn`，`request()` 用 `credentials: 'include'` **跨 origin 直接访问账号服务**。拿到 token 后 `src/context/AuthContext.tsx` 的 `accept()` 调用本站 `/api/session`，待社区 Worker 确认用户和角色，再更新 React 界面。官网自身在 `website/assets/app.mjs` 的 `apiFetch()` 使用相对路径，`acceptSession()` 更新页头。

## 4. 跳到另一个网站，为什么还能显示登录？

这不是把 access token 放在链接里，也不是三个 React 页面共享同一份内存。它是**一个可共享的浏览器 Cookie，加目标页面启动时重新换 token**：

1. 在 `server/src/auth.js` 的 `cookieDomain(request)` 中，如果请求的主机为 `fqxxzyw.cn` 或其子域，`setCookieHeaders()` 为 refresh Cookie 指定 `Domain=.fqxxzyw.cn`。`server/src/session.js` 的 `refreshCookie()` 设置 `Path=/api/v1/auth`、`HttpOnly`、`SameSite=Lax`，HTTPS 下使用 `Secure`；`remember` 决定是否写 `Max-Age`。
2. 例如，从个人站 `src/config/site.ts` 指向社区的普通链接跳转到 `https://loveyukino.fqxxzyw.cn`。**导航本身不会传 access token**；页面重建，原站内存中的 React 状态不能直接带过去。
3. 社区 `AuthProvider` 挂载时调用 `refreshAccessToken()` → `refreshAccount()` → 账号服务 `POST /api/v1/auth/refresh`。虽然这是跨 origin 请求，但这些 HTTPS 子域属于同一个 site；`credentials: 'include'` 和账号服务允许来源/CORS 配置使浏览器可以携带匹配的共享 Cookie。
4. 服务端 `rotateSession()` 校验 Cookie 中 refresh token，原子轮换会话并返回新的 access token、用户和新 Cookie。社区的 `accept()` 再带 Bearer 请求本站 `/api/session`；成功后界面显示该用户。反方向回到个人站时，由个人站的 `AuthProvider` 挂载刷新并取得本站角色。
5. 官网 `website/assets/app.mjs` 也在页面启动或账号页流程中调用 `refreshSession()`；成功时 `acceptSession()` 和 `updateHeaderAccount()` 更新页头。

Cookie 的 `Path` 是 `/api/v1/auth`：浏览器只有向匹配路径请求时才会附带它，不是加载所有页面和所有 `/api` 时都会发送。refresh 和业务身份验证是两步：一般业务请求带内存里的 **Bearer access token**，并不是让社区后端读取浏览器 HttpOnly Cookie。

**跳转位置举例**：个人站 `src/config/site.ts` 定义两个站点 URL；社区 `src/components/common/LiquidNavbar.tsx` 的作者主页和伴侣入口是普通 `<a href>`；官网 `website/assets/app.mjs` 的账户中心也有个人站、社区资料链接。它们是普通导航，无须在 URL 中附带密码、JWT 或 refresh token。社区当前使用 `#/` 路由，URL 中的 fragment 是页面位置，不是登录凭证。

## 5. 两个业务站如何相信这个用户

### 5.1 个人主站

`src/context/AuthContext.tsx` 的 `fetchSiteRole()` 给 `/api/site/me` 带 access token。`worker/index.ts` 的 `verifyBearerUser()`：

1. 读取 Bearer，然后向账号服务发 `GET /api/v1/me`；401 返回无用户，账号服务不可用走错误处理，不能仅相信前端传入的 ID 或角色。
2. 在个人站 `env.DB` 的 `site_admins`、`admin_emails` 查授权；需要时用 `env.ACCOUNT_DB` 按 ID 查询已验证邮箱，再查管理员邮箱表。
3. `GET /api/site/me` 返回站点身份和角色。博客、CMS 等需权限的接口也调用 `verifyBearerUser()`，权限以服务端判断为准。

个人站代理 `POST /api/v1/auth/register/request-code` 时另外直接检查 `ACCOUNT_DB.users` 中邮箱是否已存在；这个路径可能明确告知邮箱存在，不能宣传整个体系对邮箱枚举完全不可区分。

### 5.2 社区站

`src/context/AuthContext.tsx` 的 `readCommunitySession()` 向 `/api/session` 发送 Bearer。社区 `worker/index.ts` 的 `authenticate()`：

1. 检查 Bearer 格式，请求账号服务 `GET /api/v1/me`（8 秒超时）；账号服务不可用时返回 503，不能凭过期的前端显示状态授权。
2. 按上游返回的 user ID 从 `ACCOUNT_DB.users` 读取并确认账号 `active`；从社区 `DB` 的 `community_roles`、`member_grants` 查询管理员、编辑或 coser 权限。
3. `GET /api/session` 对已认证用户记录 `member_login_days` 并返回角色和贡献等；`requireUser()`、`requireAdmin()`、`requirePublisher()` 对不同操作继续检查权限。

### 5.3 三站资料聚合

`server/src/profile.js` 的 `profileHub()` 先 `authenticate()`，再以服务端确认的 user ID 分别查询：账号库的 `readProgress()` / `login_days`；博客库的 `bookmarks`、`post_likes`、`comments`；社区库的帖子、`archive_revisions`、`member_login_days`。其中博客库缺失或查询失败会报错；社区库缺失或查询失败会令 `archive` 为 `null`。这些返回值仍是一次聚合读取，不代表跨三个 D1 的一个事务。

## 6. 并发、失效与安全边界

- **刷新竞争**：账号服务 `session.js` 的 `rotateSession()` 将 refresh token 一次性轮换；旧令牌在满足 `replaced_by` 且 45 秒宽限条件时返回 `409 refresh_in_progress`，其他复用情况可触发整族撤销。宽限期只是按条件判断，不能区分真实并发和盗用。
- **客户端处理并不完全相同**：个人站 `refreshSession()` 同一页面内 single-flight，遇 409 等 1 秒重试一次；社区 `refreshAccount()` 页面内 single-flight、409 最多重试两次，并在可用时使用 `navigator.locks`；官网有自己的 single-flight 和 Web Lock。Web Locks 按 origin 隔离，官网使用 `yukino-web-credentials`，社区使用 `yukino-account-refresh`，不能声称三个不同 origin 通过一个全局锁互斥。并发刷新仍需要真实多标签和跨站验证。
- **退出与同步不是同一件事**：个人站先清自身状态，再 best-effort 请求注销；社区也先清自身状态，远端失败会提示。其他已打开页面的内存 UI 不会因为普通导航自动收到同步消息；服务端会话被撤销后，这些页面在后续需要认证或刷新时才可能感知。
- **可恢复有条件**：Cookie 有效、域名与路径匹配、HTTPS、浏览器允许 Cookie、账号服务可用、CORS/Origin 允许、会话未被吊销且刷新无竞争错误时，目标站才有机会恢复。无痕窗口、不同浏览器配置文件、私有域名、HTTP、清除 Cookie、网络故障和被撤销会话都可能需要重新登录。共享 `Domain` 也意味着需要审慎管理所有受信任子域。
- **CORS 不等于身份权限**：`server/src/app.js` 根据 `ALLOWED_ORIGINS` 与配置添加 `Access-Control-Allow-Origin` 和 credentials；请求有 Origin 且不在允许列表时拒绝。成功的跨域请求仍要经 token、会话和业务权限检查。
- **令牌不要出现在 URL 或日志中**。验收时看 Network 的 URL、状态码和字段名即可；Cookie 值、Authorization、邮箱与密码都不要截图公开或复制到问题报告。浏览器限制 HttpOnly 读取不表示 XSS 无法以当前用户身份发起操作。

## 7. 怎么自己追一遍、怎么验证

### 源码阅读顺序

1. 依次读三个 `wrangler.toml`，画出绑定名到 D1 的对应关系。
2. 读 Personal_web 的 `src/context/AuthContext.tsx` → `src/lib/yukinoAuth.ts` → `worker/index.ts` 中 `/api/v1/*` 代理和 `verifyBearerUser()`。
3. 读社区 `src/context/AuthContext.tsx` → `src/lib/yukinoAuth.ts` → `worker/index.ts` 的 `authenticate()`、`/api/session`。
4. 回到 Companion `server/src/app.js` 的路由 → `auth.js` 的登录/refresh/`setCookieHeaders()` → `session.js` 的轮换/鉴权 → `profile.js` 的跨库聚合。
5. 查官网 `website/assets/app.mjs` 中 `refreshSession()` 与 `updateHeaderAccount()`，最后查三个站的链接来源。

### 本地与线上验收

本地账号服务可在伴侣项目根目录用 `npm run api:dev` 启动；个人站 `README.md` 和社区 `DEVELOPMENT.md` 描述各自的 Worker、数据库和开发代理。社区 `vite.config.ts` 本地把 `/auth-upstream` 代理到 `127.0.0.1:8787` 并重写 Cookie 路径，本地回环行为不能直接当成生产子域 Cookie 的证明。准备隔离测试账号和测试数据库，**不要用生产库做重置实验**。

如果要人工验收生产站，在同一浏览器配置文件中登录一个站，再通过站内链接逐个打开另外两站；记录 Network 的 refresh 和后续站点角色接口的状态码、是否短暂处于加载状态以及失败提示。再分别验证刷新页面、一个站退出后另一个已打开页面下次操作、无痕窗口，以及多个标签同时刷新。不要在文档或截图里记录令牌值。该流程需要真实可用环境；源码阅读和单元测试无法代替它。

可参考测试入口：伴侣项目 `npm run api:test`，社区项目 `npm run test:worker`；它们分别覆盖其测试中的服务端场景，不能自动证明生产 Cookie、浏览器跨站跳转或远程数据库配置已经通过。
