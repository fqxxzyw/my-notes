# frontend/src/stores/auth.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/stores/auth.ts`，共 41 行。它是 Pinia 的认证 store：持有 token 和用户信息，派生出 `isLoggedIn/isTeacher`，提供 `login/logout`，并把状态同步到 localStorage。

前置知识：Pinia setup store 写法、`ref/computed`、localStorage、Vue Router 守卫。它被三处依赖：

- `router/index.ts` 的 `beforeEach` 判断登录和教师权限；
- `client.ts` 的 401 拦截器调用 `logout()`；
- `LoginView.vue` 登录成功后调用 `login()`。

## 状态初始化（L11–19）

```ts
// L4-19
interface UserInfo {
  userId: string
  role: 'student' | 'teacher' | 'admin'
  tenantId: string
  username?: string
}

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(localStorage.getItem('edu-agent-token'))
  const user = ref<UserInfo | null>((() => {
    try {
      return JSON.parse(localStorage.getItem('edu-agent-user') ?? 'null')
    } catch {
      return null
    }
  })())
```

**setup store 写法。** `defineStore('auth', () => {...})` 返回的 ref 和函数就是 store 的 state 和 actions；`computed` 自动成为 getters。

**token 同步读取 localStorage。** 页面刷新后 store 重新创建，token 从持久化恢复，不需要再调接口。读取发生在模块执行/`useAuthStore()` 首次调用时；`localStorage.getItem` 对不存在的 key 返回 `null`，正好符合类型。

**user 用 IIFE 包 try/catch。** `JSON.parse` 遇到损坏的 JSON 会抛 `SyntaxError`；如果不在初始化时捕获，整个 store 创建失败，应用白屏。这里降级为 `null`，但**没有顺手清掉损坏的 localStorage**：下次刷新还会再解析失败一次，直到 `login()` 覆盖。按代码推导，这是可改进点。

**没有做 schema 校验。** `JSON.parse` 出来的可能是任意形状（例如旧版本存的 `{role: 'x'}`），`UserInfo` 只是编译期断言。`user.value?.role` 用的是可选链，字段缺失不会立刻崩，但 `isTeacher` 会判 false。

## 派生状态（L21–24）

```ts
// L21-24
const isLoggedIn = computed(() => !!token.value)
const isTeacher = computed(() =>
  user.value?.role === 'teacher' || user.value?.role === 'admin'
)
```

**`isLoggedIn` 只看 token 是否存在，不看是否过期。** JWT 的 `exp` 在前端不解码、不校验。token 过期后，页面仍认为已登录，路由守卫放行；直到某个 API 返回 401，`client.ts` 才调用 `logout()` 并跳登录。这是“被动过期”，不是“主动过期”。

**`isTeacher` 把 admin 也算进去。** 路由的 `requiresTeacher` 和侧边栏的教师菜单都用它，所以管理员也能进教师页。如果后端对 admin 有不同权限，前端没有区分。

**token 为 null 但 user 不为 null 时**（例如手工删了 token key），`isLoggedIn` 为 false，守卫会拦截；`user` 残留不影响判断，但侧边栏可能短暂显示用户名。`logout()` 会一起清掉。

## `login` / `logout`（L26–38）

```ts
// L26-38
function login(accessToken: string, userInfo: UserInfo) {
  token.value = accessToken
  user.value = userInfo
  localStorage.setItem('edu-agent-token', accessToken)
  localStorage.setItem('edu-agent-user', JSON.stringify(userInfo))
}

function logout() {
  token.value = null
  user.value = null
  localStorage.removeItem('edu-agent-token')
  localStorage.removeItem('edu-agent-user')
}
```

**双写。** 先改响应式 ref（页面立即更新），再写 localStorage（刷新后恢复）。两者没有原子性：如果 `setItem` 抛异常（隐私模式、配额满），内存已登录、持久化没成功；刷新后回到未登录。按代码推导，`localStorage.setItem` 在 Safari 隐私模式可能抛 `QuotaExceededError`，当前没有 try/catch。

**`logout` 双清。** 这是 `client.ts` 401 处理的关键：只清 localStorage 不会改变 `isLoggedIn`，守卫会把 `/login` 重定向回 `/dashboard`。两处一起清，状态才一致。

**没有调用后端登出接口。** JWT 是无状态的，后端没有黑名单；`logout` 只是前端丢弃 token。已经签发的 token 在过期前仍然有效，若被复制走，后端无法撤销。要支持主动失效，需要服务端维护黑名单或短过期 + refresh token。

**没有跨标签页同步。** 一个标签登出，另一个标签的 store 仍是旧值，直到下一次 API 401。可以监听 `window.storage` 事件来同步，当前没有。

## 与登录页、守卫、拦截器的联动

| 调用方 | 动作 | store 变化 |
|---|---|---|
| `LoginView.handleLogin` | `auth.login(token, {...})` | token/user 写入，localStorage 双写 |
| `router.beforeEach` | 读 `isLoggedIn/isTeacher` | 只读 |
| `client.ts` 401 | `useAuthStore().logout()` | 清空双份状态 |
| `AppLayout` 退出菜单 | `auth.logout()` + `router.push('/login')` | 清空 |

**登录页传给 store 的数据不完整。** `LoginView` L77–82 写的是：

```ts
auth.login(data.access_token, {
  userId: data.user_id,
  role: data.role as 'student' | 'teacher' | 'admin',
  tenantId: '',
  username: form.username,
})
```

`tenantId` 硬编码空串（登录响应没有这个字段），`username` 用输入框的值（可能是邮箱）。这些都只影响展示和未来按租户过滤的逻辑，当前路由/菜单只依赖 `role`。

**store 必须在 active pinia 之后使用。** `router` 守卫和 `client` 拦截器都可能在组件外调用 `useAuthStore()`；`main.ts` 先 `app.use(createPinia())` 再 `app.use(router)`，所以首次导航时 pinia 已激活。如果顺序反过来，守卫里会抛“getActivePinia was called with no active Pinia”。

## 执行前 → 命中 → 执行后

| 场景 | 执行前 | 命中条件 | 执行后 |
|---|---|---|---|
| 首次打开 | localStorage 可能有值 | 有 token | `isLoggedIn=true`，守卫放行 |
| 刷新页面 | store 重建 | token/user 从 localStorage 恢复 | 登录态保持 |
| 登录成功 | 无 token | `login()` | 双写，跳 dashboard |
| token 过期 | store 有 token | API 返回 401 | `logout()`，跳登录 |
| 用户点退出 | 已登录 | `logout()` | 双清，跳登录 |
| localStorage 损坏 | user JSON 非法 | `JSON.parse` 抛错 | user=null，不崩 |

## 面试题

### 题 1 · 为什么 token 和 user 要同时存 Pinia 和 localStorage？401 时为什么必须清 Pinia？

**面试官问法。** `login()` 既改 `ref` 又写 localStorage，`logout()` 两边都清。只存一份不行吗？如果 401 时只 `localStorage.removeItem`，会发生什么？

**口述答案。** Pinia 负责响应式：模板、computed、路由守卫要立刻看到变化；localStorage 负责持久化：刷新后 store 重建，需要恢复登录态。只存 Pinia，刷新就丢登录；只存 localStorage，模板不会自动更新。401 时必须清 Pinia，因为守卫判断的是 `isLoggedIn`，它来自 `token` ref；只删 localStorage，ref 仍有值，`/login` 会被重定向回 `/dashboard`，用户退不出去。

**展开推导。**

1. `token = ref(localStorage.getItem(...))` 只在 store 创建时读一次。
2. 之后 localStorage 的变化不会反向同步到 ref。
3. `isLoggedIn = !!token.value`，所以 ref 是守卫的唯一依据。
4. `logout()` 同时置空 ref 和 removeItem，两份状态一致。

| 清理方式 | ref | localStorage | 守卫行为 |
|---|---|---|---|
| 只清 localStorage | 有值 | 空 | `/login` 被改写到 dashboard |
| 只清 ref | 空 | 有值 | 本次登出，刷新后复活 |
| 两者都清 | 空 | 空 | 正常停留登录页 |

**递进追问。**

**追问 1 · 为什么初始化时不直接用 store 的 `$persist` 插件？** 项目没有引入持久化插件，手写两行更可控；插件会带来序列化、版本迁移等额外配置。当前实现简单，但需要自己保证两处一致。

**追问 2 · 多标签页怎么同步？** 监听 `window.addEventListener('storage', ...)`，在另一个标签登出时清本标签的 store；当前没有，靠下一次 401 兜底。

**常见误答。** “localStorage 是响应式的。” 它不是，Vue 不会追踪它的读写。

### 题 2 · `isLoggedIn` 只判断 token 存在，会有什么问题？角色判断可靠吗？

**面试官问法。** `isLoggedIn = computed(() => !!token.value)`，没有检查 JWT 是否过期。token 过期后用户会看到什么？`isTeacher` 只看 `user.role`，这个判断能当权限控制吗？

**口述答案。** 过期 token 仍让 `isLoggedIn` 为 true，守卫放行，用户能进页面；直到某个请求返回 401，拦截器才登出跳登录。所以表现为“先看到页面，再突然被踢出”。`isTeacher` 只能控制 UI（菜单、路由），不能当安全边界；用户可以改 localStorage 里的 role，或者直接调接口，真正的权限必须后端校验。

**展开推导。**

1. JWT 的 `exp` 在 payload 里，前端没有解码，也没有定时器。
2. 守卫只做布尔判断，不发请求验证 token。
3. 401 是唯一的过期信号，来自业务请求。
4. `user` 来自 localStorage，可被用户篡改；`role` 只是展示层依据。

| 层 | 能做什么 | 不能做什么 |
|---|---|---|
| `isLoggedIn` | 控制页面入口 | 证明 token 有效 |
| `isTeacher` | 控制菜单/路由 | 阻止直接调接口 |
| 后端 `get_current_user` | 验签、验过期、取角色 | 依赖前端不篡改 |

**递进追问。**

**追问 1 · 怎么主动判断过期？** 解码 JWT payload 的 `exp`（base64url），在守卫或定时器里比较当前时间；但时钟偏差和撤销问题仍在，最终仍要后端校验。更稳的是短过期 + refresh token。

**追问 2 · 用户改 localStorage 的 role 会怎样？** 前端会显示教师菜单，路由也放行；但后端教师接口如果没做角色校验，就能读到数据——这是后端缺口；如果做了校验，会返回 403。前端 role 永远不能作为授权依据。

**常见误答。** “前端路由守卫能防止越权。” 它只防导航，不防直接请求。
