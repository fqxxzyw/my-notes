# frontend/src/api/auth.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/auth.ts`，共 22 行。它是认证接口的薄封装：两个类型、两个方法（登录、查当前用户），所有网络细节交给 `client.ts`。调用方是 `views/LoginView.vue`；`authApi.me()` 在当前仓库里没有被调用。

前置知识：axios 返回 `AxiosResponse`、JWT、`client.ts` 的 baseURL 与 401 拦截器、Pinia 的 auth store。

后端对应 `backend/api/v1/auth.py`：`POST /api/v1/auth/login` 返回 `access_token/token_type/expires_in/role/user_id`；`GET /api/v1/auth/me` 返回 `{user_id, role, tenant_id}`。

## 请求/响应类型（L3–14）

```ts
// L3-14
export interface LoginRequest {
  username: string
  password: string
}

export interface LoginResponse {
  access_token: string
  token_type: string
  expires_in: number
  role: string
  user_id: string
}
```

**字段和后端一一对应。** `username` 后端同时匹配 `username` 或 `email`（`auth.py` 的 SQL 用 `:val` 匹配两列），前端不需要区分。`LoginResponse` 里没有 `tenant_id`、`username`、`refresh_token`：

- `tenant_id` 不在登录响应里，但 JWT payload 里有；后续请求由后端从 token 解出，前端不需要保存。
- 没有 refresh token，token 过期只能重新登录。
- `expires_in` 是秒，后端由 `jwt_access_token_expire_minutes * 60` 得到。前端当前没有用它做定时续期或提前登出。

## 两个方法（L16–22）

```ts
// L16-22
export const authApi = {
  login: (data: LoginRequest) =>
    client.post<LoginResponse>('/auth/login', data),

  me: () =>
    client.get('/auth/me'),
}
```

**执行前：** 调用方传入 `{username, password}`；`client` 已配置 baseURL。
**条件命中：** `client` 的请求拦截器读 localStorage，若已有旧 token 会照样带上 `Authorization`。登录接口不要求 token，后端也不读它，所以无影响。
**执行后：** 返回 `AxiosResponse<LoginResponse>`，调用方必须解构 `data`。

`me()` 没有泛型，返回 `AxiosResponse<any>`，类型信息完全丢失。后端 `/auth/me` 返回的是 snake_case 的 `{user_id, role, tenant_id}`，与 store 里的 `UserInfo`（camelCase 的 `userId/tenantId`）不一致；真要用它，需要一层显式映射。当前没有调用方，所以这个不一致没有暴露。

## 与登录页的衔接（跨文件推导）

`views/LoginView.vue` L73–83：

```ts
const { data } = await authApi.login({ username: form.username, password: form.password })
auth.login(data.access_token, {
  userId: data.user_id,
  role: data.role as 'student' | 'teacher' | 'admin',
  tenantId: '',
  username: form.username,
})
router.push('/dashboard')
```

**类型断言不是运行时校验。** `data.role` 只是 `string`，`as` 不会检查后端是否真的返回三个角色之一；若后端新增角色，store 的 `isTeacher` 会判 false，教师菜单消失。

**`tenantId` 被硬编码为空串。** 登录响应没有这个字段，JWT 里才有。当前前端没有任何逻辑依赖 `user.tenantId`，所以不影响路由和菜单；以后若按租户过滤，需要补接口或解 JWT。

**登录失败的提示有两层。** 密码错误的 401 先被 `client.ts` 的响应拦截器当成会话过期处理（`logout()` + `router.push('/login')`），再被 `LoginView` 的 catch 提示“用户名或密码错误”。账号被禁用的 403 则先弹“权限不足”，再弹“用户名或密码错误”，用户会看到两条语义冲突的提示。按代码推导，这是全局拦截器没有排除 `/auth/login` 导致的。

## 执行前 → 命中 → 执行后

| 阶段 | 输入/状态 | 结果 |
|---|---|---|
| 调用 login | username/password | POST `/api/v1/auth/login` |
| 请求拦截 | localStorage 有无 token | 有旧 token 也照带，后端忽略 |
| 后端校验 | 用户存在、密码正确、is_active | 失败返回 401/403 |
| 成功 | 返回 TokenResponse | 前端拿到 `AxiosResponse` |
| 前端落库 | `auth.login()` | token/user 写入 Pinia + localStorage |
| 失败 | 401/403/网络错误 | 全局提示 + 页面 catch 提示，可能重复 |

## 面试题

### 题 1 · 登录接口返回 401 时，全局拦截器应不应该按“会话过期”处理？

**面试官问法。** `client.ts` 的响应拦截器看到 401 就 `logout()` 并跳 `/login`。但用户输错密码时 `/auth/login` 也返回 401。这会出什么问题？你会怎么改？

**口述答案。** 会执行一次没有意义的登出和重复导航。用户本来在登录页，`router.push('/login')` 被 `.catch` 吞掉，随后 `LoginView` 再提示“用户名或密码错误”，所以表面能工作。但语义上把“凭证错误”和“token 失效”混在一起。更合理的做法是在拦截器里按请求 URL 排除 `/auth/login`，登录接口的 401 直接 reject，由登录页负责提示；其他接口的 401 才清状态跳登录。

**展开推导。**

1. 401 的业务含义有两种：未认证/凭证错误、token 过期或无效。
2. 全局拦截器无法从状态码区分，只能看请求上下文。
3. `error.config.url` 能拿到相对路径 `/auth/login`，可以作为分流依据。
4. 登录页自己的 catch 已经负责提示，不需要全局再管。

| 请求 | 401 含义 | 期望动作 |
|---|---|---|
| `/auth/login` | 用户名或密码错误 | 页面提示，不登出 |
| `/qa/chat` | token 失效 | 清状态，跳登录 |
| `/auth/me` | token 失效 | 清状态，跳登录 |

**递进追问。**

**追问 1 · 如果后端把禁用账号也返回 401 呢？** 前端就无法区分“密码错”和“被禁用”。应让后端用 403 表示禁用（本项目已经是这样），前端 403 分支再给出准确文案，而不是统一“权限不足”。

**追问 2 · 并发登录请求会怎样？** 每次失败都触发 `logout()`，是幂等的；重复 `router.push('/login')` 的 rejection 被吞掉。不会坏，但日志和调用次数会变多。

**常见误答。** “401 一定是 token 过期。” 登录失败、未带 token、token 签名错误都可能是 401。

### 题 2 · 为什么 `me()` 没有类型，登录响应的 `role` 又为什么要断言？这样安全吗？

**面试官问法。** `authApi.me()` 写成 `client.get('/auth/me')`，没有泛型；`LoginView` 里把 `data.role as 'student' | 'teacher' | 'admin'`。这两处的类型是否真的保证了运行时正确？`tenantId: ''` 会有什么影响？

**口述答案。** 都不会。`me()` 的返回是 `any`，TypeScript 帮不上忙；`as` 只是编译期断言，后端返回别的字符串时运行时照样通过。`tenantId: ''` 是因为登录响应没有租户字段，当前没有代码依赖它，所以暂时无害；但一旦按租户做数据过滤，前端会拿到空串。正确做法是给 `me()` 补接口类型并做 snake_case 到 camelCase 的映射，角色用运行时校验或枚举兜底。

**展开推导。**

1. 泛型只影响 `AxiosResponse<T>` 的 `data` 类型，不做运行时校验。
2. 后端 `TokenResponse.role` 是 `str`，不是枚举；数据库里的角色值才决定实际内容。
3. `UserInfo.tenantId` 是必填 `string`，登录页用空串满足类型。
4. `isTeacher` 判断 `role === 'teacher' || role === 'admin'`，未知角色会被当成学生。

| 字段 | 登录响应 | JWT payload | 前端 store |
|---|---|---|---|
| userId | 有 | 有（sub） | 有 |
| role | 有 | 有 | 有（断言） |
| tenantId | 无 | 有 | 空串 |

**递进追问。**

**追问 1 · 为什么不直接解 JWT 拿 tenant_id？** 可以，但需要 base64url 解码并处理 Unicode，且前端解出的内容不可信（只用于展示，鉴权仍靠后端）。更稳妥的是让 `/auth/me` 返回 camelCase 的完整用户信息，登录后调用一次。

**追问 2 · 没有 refresh token 怎么办？** token 过期后任意请求 401，拦截器登出并跳登录。用户体验是“突然被踢出”，但实现简单。要做无感刷新，需要后端提供 refresh 接口并处理并发刷新。

**常见误答。** “用了 TypeScript 的 as，运行时就会校验角色。” 类型断言在编译后完全消失。
