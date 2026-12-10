# frontend/src/api/client.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/client.ts`，共 47 行。它是整个前端 HTTP 层的唯一 axios 实例：统一 baseURL、超时、JWT 注入和错误提示。`api/auth.ts`、`api/exam.ts`、`api/interview.ts`、`api/qa.ts`、`api/resume.ts` 全部 `import client from './client'`。

前置知识：axios 实例与拦截器、`InternalAxiosRequestConfig`、Pinia 的 active pinia、Vue Router 导航守卫、浏览器 localStorage。本文按静态代码推导，未实际发请求验证。

它不管 SSE。两个流式实现（`composables/useSSEChat.ts` 和 `api/interview.ts` 的 `chatStream`）都绕过 axios 直接用 `fetch`，原因见文末面试题。

## 创建实例：baseURL 与超时（L6–9）

```ts
// L6-9
const client = axios.create({
  baseURL: (import.meta.env.VITE_API_BASE_URL ?? '') + '/api/v1',
  timeout: 30_000,  // 缩短超时时间，避免长时间占用连接
})
```

**baseURL 有两副面孔。** 环境变量在 `frontend/.env.local` 里是 `VITE_API_BASE_URL=http://localhost:8000`，所以开发时最终 baseURL 是 `http://localhost:8000/api/v1`，请求直连 FastAPI，不经过 Vite 代理。若变量为空，则拼成 `/api/v1`，变成相对路径，走 `vite.config.ts` 里 `server.proxy['/api'] -> http://localhost:8000`。

**这会带来两个后果。**

1. 直连模式下，浏览器会发跨域请求；后端 `main.py` 的 CORS 白名单只放行 `http://localhost:3000`，而 Vite dev server 恰好监听 3000。
2. `.env.local` 在所有 Vite 模式下都会被加载，包括生产构建。按代码推导，如果部署时没有覆盖 `VITE_API_BASE_URL`，打包产物仍会请求 `http://localhost:8000`。部署必须用 `.env.production` 或构建环境变量覆盖。

**超时 30 秒。** 只作用于 axios 请求。同步的 `/qa/chat` 要跑完整张 QA 图，若开 Web Search 或模型较慢，可能超过 30 秒被 axios 中止；中止时 `error.response` 为空，拦截器不会弹任何提示，调用方只拿到一个 reject。流式接口不受这个超时约束，因为没走 axios。

## 请求拦截器：token 注入（L12–16）

```ts
// L12-16
client.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = localStorage.getItem('edu-agent-token')
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})
```

**执行前：** 任意 api 模块发起请求，config 已由 axios 合并 baseURL 和默认头。
**条件命中：** localStorage 里有非空 `edu-agent-token` 才加头；没有 token 就不加，后端会按未认证处理并返回 401。
**执行后：** 后端 `get_current_user` 从 `Authorization: Bearer <jwt>` 解出 `user_id/role/tenant_id`。

注释写的是“懒加载 store 避免循环依赖”，但代码根本没调用 `useAuthStore()`，而是直接读 localStorage。两者效果接近，但动机不同：

- 读 localStorage 不依赖 Pinia 是否已安装，也不引入 `client -> store -> ...` 的模块环；
- 多标签页里另一个标签登录后，localStorage 已更新，而本标签的 store 仍是旧值；拦截器读 localStorage 能拿到最新 token；
- 代价是 token 的“唯一事实来源”变成 localStorage，store 只是它的内存镜像。

注意 `config.headers` 在 axios 1.x 里是 `AxiosHeaders` 实例，用属性赋值可以正常工作；这里没有手动设置 `Content-Type`，JSON 请求由 axios 自动推断。

## 响应拦截器：统一错误处理（L19–45）

```ts
// L19-24
client.interceptors.response.use(
  res => res,
  (error: AxiosError<{ detail: string }>) => {
    const status = error.response?.status
    const detail = error.response?.data?.detail
```

**成功分支原样返回 `res`，不是 `res.data`。** 所以所有调用方都要写 `const { data } = await authApi.login(...)`。类型泛型 `client.post<LoginResponse>` 标注的是 `data` 的类型，返回值仍是 `AxiosResponse<LoginResponse>`。

**失败分支先取状态码和 detail。** 类型写成 `detail: string`，但后端并不总是字符串：`backend/api/v1/qa.py` 的 500 用的是 `detail={"code": "AGENT_ERROR", "message": ...}` 字典。按代码推导，这种情况下 `ElMessage.error(detail)` 收到的是对象，提示文案不会是预期文字。这是一个类型声明与后端契约不一致的点。

### 401：清双份状态再跳登录（L25–31）

```ts
// L25-31
if (status === 401) {
  // 同时清除 Pinia store（响应式 token）和 localStorage，
  // 否则 auth.isLoggedIn 仍为 true，router.push('/login') 会被导航守卫重定向回 /dashboard
  useAuthStore().logout()
  router.push('/login').catch(() => {})
  return Promise.reject(error)
}
```

这是全文件最关键的一段。`router/index.ts` 的守卫判断的是 `auth.isLoggedIn`，而它来自 Pinia 的 `token` ref，不是 localStorage。如果只删 localStorage，store 里的 token 还在，`router.push('/login')` 会被守卫当成“已登录用户访问登录页”，又重定向回 `/dashboard`，形成“退不出去”的假象。`logout()` 同时清两处，守卫才会放行。

`router.push` 返回 Promise，连续多个 401 时重复导航会 reject `NavigationDuplicated` 一类错误，所以用 `.catch(() => {})` 吞掉。

**一个副作用（按代码推导）：** 登录接口密码错误时后端也返回 401。这个拦截器会把“登录失败”当成“会话过期”处理：调用 `logout()`、尝试跳 `/login`。因为本来就在登录页，跳转被 catch 掉；随后 `LoginView` 的 catch 再弹“用户名或密码错误”。功能上不坏，但语义上把两种 401 混在了一起。更严谨的做法是按 `error.config.url` 排除 `/auth/login`。

### 403 / 429 / 5xx / 其他 4xx（L33–41）

```ts
// L33-41
if (status === 403) {
  ElMessage.error('权限不足')
} else if (status === 429) {
  ElMessage.warning('请求过于频繁，请稍后再试')
} else if (status && status >= 500) {
  ElMessage.error(detail ?? '服务异常，请稍后重试')
} else if (detail) {
  ElMessage.error(detail)
}

return Promise.reject(error)
```

| 条件 | 提示 | 说明 |
|---|---|---|
| 403 | 权限不足 | 登录时账号被禁用也走这里，文案不够准确 |
| 429 | 请求过于频繁 | 没有读 `Retry-After`，也没有自动退避 |
| >=500 | detail 或“服务异常” | detail 可能是对象，见上 |
| 其他 4xx 且有 detail | 后端的 detail | 400/404/409 等业务错误 |
| 无 response（断网、超时、取消） | 不提示 | `status` 为 undefined，四个分支都不进 |

所以网络断开和 30 秒超时是“静默失败”，只有调用方自己的 catch 能补救。而 `ExamSubmitView` 等页面把 catch 写成空注释“错误已由 client 拦截器处理”，在这类错误下用户看不到任何反馈。这是前后端联调中容易被忽略的空白。

**统一 reject。** 拦截器只负责提示，不吞异常，也不转换成业务错误对象。每个调用点仍要自己写 try/catch，决定是否回滚 UI、是否停止轮询。

## 一次请求的完整状态流转

| 阶段 | 状态/输入 | 结果 |
|---|---|---|
| 调用 api 方法 | 相对路径 + 请求体 | axios 拼成 `baseURL + path` |
| 请求拦截 | localStorage token | 有则加 `Authorization` |
| 网络发送 | 30 秒计时 | 超时则 reject，无 response |
| 响应成功 | 2xx | 返回 `AxiosResponse`，调用方解构 `data` |
| 响应 401 | token 失效 | 清 store + localStorage，跳 `/login`，reject |
| 响应 403/429/5xx/4xx | detail | Element Plus 提示，reject |
| 响应网络错误 | 无 response | 静默 reject |

## 面试题

### 题 1 · 请求拦截器为什么直接读 localStorage，而不从 Pinia 取 token？401 时为什么又必须清 Pinia？

**面试官问法。** 注释说“懒加载 store 避免循环依赖”，但代码里根本没有用 store。为什么注入 token 用 localStorage，而 401 处理却要调用 `useAuthStore().logout()`？如果 401 时只删 localStorage 会怎样？

**口述答案。** 注入 token 读 localStorage，是为了不依赖 Pinia 的初始化时机、避免模块循环，并且能拿到其他标签页刚写入的新 token。401 时必须清 Pinia，因为路由守卫判断的是 store 里的 `isLoggedIn`；只删 localStorage 的话，store 的 token 仍是旧值，守卫会把 `/login` 重定向回 `/dashboard`，用户看起来“退不出去”。`logout()` 把响应式状态和持久化状态一起清掉。

**展开推导。**

1. `stores/auth.ts` 的 `token` 初始值来自 localStorage，但初始化后它是独立 ref；删 localStorage 不会自动改 ref。
2. `isLoggedIn = computed(() => !!token.value)`，所以只删 localStorage 时它仍为 true。
3. `router.beforeEach` 对 `public` 的登录页有“已登录则去 dashboard”的分支。
4. `logout()` 同时置空 ref 并 removeItem，两个判断依据才一致。

| 操作 | store.token | 守卫结果 |
|---|---|---|
| 只删 localStorage | 仍有值 | `/login` 被改写为 `/dashboard` |
| 调 logout() | null | 正常停在 `/login` |

**递进追问。**

**追问 1 · 为什么不在请求拦截器里用 `useAuthStore()`？** 拦截器可能在组件树之外执行，需要 active pinia；虽然本项目在 `app.use(pinia)` 之后才会发请求，但直接读 localStorage 更简单，也不引入 `client -> store` 的依赖。代价是 store 与存储可能短暂不一致。

**追问 2 · 多个请求同时 401 会怎样？** 每个都会 `logout()` 并 `router.push('/login')`；重复导航的 Promise 会 reject，被 `.catch(() => {})` 吞掉。状态清理是幂等的，不会出错，只是有重复调用。

**常见误答。** “删了 localStorage 就等于退出登录。” 在本项目里不等于，守卫看的是 Pinia。

### 题 2 · 登录失败也是 401，这个拦截器会怎么处理？为什么网络超时没有任何提示？

**面试官问法。** 用户在登录页输错密码，后端返回 401。全局拦截器会执行哪些动作？会不会影响登录页？另外，后端 30 秒没响应时，用户为什么看不到错误提示？

**口述答案。** 登录 401 同样会触发 `logout()` 和 `router.push('/login')`。此时用户本来就在登录页，导航被 `.catch` 吞掉，`LoginView` 自己的 catch 再提示“用户名或密码错误”。所以能工作，但把“凭证错误”和“会话过期”混为一谈。超时或断网时 `error.response` 为空，`status` 是 undefined，四个提示分支都不命中，拦截器静默 reject；如果页面 catch 为空，用户就完全看不到反馈。

**展开推导。**

1. L25 只判断 `status === 401`，没有判断请求 URL。
2. `/auth/login` 的 401 与业务接口的 401 无法区分。
3. `LoginView` 的 catch 不区分错误类型，统一提示“用户名或密码错误”。
4. 超时错误是 `ECONNABORTED`，没有 response；断网是 `ERR_NETWORK`，同样没有 response。

| 场景 | response | 拦截器提示 | 调用方 |
|---|---|---|---|
| 密码错误 401 | 有 | 无（只 logout+跳转） | 登录页提示密码错误 |
| 账号禁用 403 | 有 | “权限不足” | 登录页再提示密码错误，出现两条 |
| 30 秒超时 | 无 | 无 | 若 catch 为空则静默 |
| 断网 | 无 | 无 | 同上 |

**递进追问。**

**追问 1 · 怎么区分登录 401？** 在拦截器里判断 `error.config?.url?.includes('/auth/login')`，登录接口的 401 直接 reject，不 logout、不跳转；或者让登录接口换一个不带该拦截器的实例。更干净的是后端用 401 表示凭证错误、用 403 表示禁用，前端按 URL 分流。

**追问 2 · 为什么 403 会弹两条？** 全局拦截器先弹“权限不足”，`LoginView` 的 catch 又弹“用户名或密码错误”。要么让调用方在特定场景不重复提示，要么把错误提示集中到一处。

**常见误答。** “拦截器 reject 了，页面就一定会提示。” 拦截器只对带 response 的 4xx/5xx 提示；超时、断网和主动取消都没有 response。

### 题 3 · 为什么 SSE 不走这个 axios 实例？

**面试官问法。** 项目里所有普通接口都用 `client`，为什么 `useSSEChat` 和 `interviewApi.chatStream` 要用裸 `fetch`？axios 不能流式吗？如果硬用 axios 会怎样？

**口述答案。** 浏览器端 axios 基于 XHR，拿不到增量读取的 `ReadableStream`（axios 1.x 的 fetch adapter 也默认把响应读完再给）。SSE 需要一边收一边渲染，所以用 `fetch` + `response.body.getReader()`。另一个原因是 axios 的 30 秒超时会中途掐断长连接，而流式回答可能持续更久。用 `fetch` 还能自由设置 POST body 和 `Authorization` 头。

**展开推导。**

1. `client` 的 `timeout: 30_000` 对长连接不友好。
2. axios 的响应拦截器只在完整响应或错误时触发，无法逐块回调。
3. `fetch` 返回的 `body` 是 `ReadableStream`，用 `getReader()` 逐块读，配合 `TextDecoder({ stream: true })` 解 UTF-8。
4. 代价是绕过统一错误提示，流式实现必须自己处理 401、非 2xx 和断流。

| 方案 | 增量读取 | 自定义头 | 超时控制 |
|---|---|---|---|
| axios/XHR | 否（浏览器端） | 是 | 全局 30 秒 |
| fetch + ReadableStream | 是 | 是 | 自己用 AbortController |
| EventSource | 是 | 否（不能加 Authorization） | 浏览器管理 |

**递进追问。**

**追问 1 · 为什么不用 EventSource？** EventSource 只支持 GET，不能带请求体和自定义请求头，JWT 只能塞 query，既泄露又受 URL 长度限制。所以即使后端是 SSE，前端也用 `fetch` 模拟。

**追问 2 · 流式请求的 401 谁来处理？** 拦截器管不到。`QAChatView` 自己判断 401 并清 localStorage，但没清 Pinia；`interviewApi.chatStream` 只把 401 变成 `HTTP 401` 的 onError，不做登出。两处行为不一致。

**常见误答。** “SSE 就必须用 EventSource。” 服务端是 SSE 协议，客户端完全可以用 fetch 读流；EventSource 只是其中一种消费方式。
