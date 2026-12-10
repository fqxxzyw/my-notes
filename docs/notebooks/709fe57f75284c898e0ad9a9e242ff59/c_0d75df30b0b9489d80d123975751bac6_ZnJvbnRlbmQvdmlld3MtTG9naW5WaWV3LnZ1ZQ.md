# frontend/src/views/LoginView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/LoginView.vue`，共 122 行。路由 `/login`，`meta.public: true`（`router/index.ts` L7–12），是唯一不要求登录的页面；已登录用户访问会被守卫重定向到 `/dashboard`（L97–99）。

依赖链：

- `el-form` + `FormRules` 做非空校验；
- `authApi.login()` 发 `POST /api/v1/auth/login`；
- `useAuthStore().login()` 把 token / 用户信息写入 Pinia 和 `localStorage`；
- `router.push('/dashboard')` 完成跳转。

本文按静态代码推导，未实测后端登录响应。

## 表单与校验（L1–47、L60–67）

```vue
<!-- L9-15 -->
<el-form ref="formRef" :model="form" :rules="rules"
         label-position="top" @submit.prevent="handleLogin">
```

`@submit.prevent` 阻止原生表单提交；但按钮是 `el-button`（默认 `type="button"` 语义），实际靠 L40 的 `@click` 触发，密码框额外绑定 `@keyup.enter`（L32）。

```ts
// L60-67
const formRef = ref<FormInstance>()
const loading = ref(false)
const form = reactive({ username: '', password: '' })

const rules: FormRules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
}
```

校验只要求非空，没有长度、格式限制。`trigger: 'blur'` 表示失焦时校验；点击登录时 `validate()` 会强制校验所有字段。

## handleLogin 的完整状态流转（L69–89）

```ts
// L69-89
async function handleLogin() {
  await formRef.value?.validate()
  loading.value = true
  try {
    const { data } = await authApi.login({
      username: form.username,
      password: form.password,
    })
    auth.login(data.access_token, {
      userId: data.user_id,
      role: data.role as 'student' | 'teacher' | 'admin',
      tenantId: '',
      username: form.username,
    })
    router.push('/dashboard')
  } catch {
    ElMessage.error('用户名或密码错误')
  } finally {
    loading.value = false
  }
}
```

几个关键点：

1. **`validate()` 在 try 之外。** Element Plus 的 `validate()` 校验失败会 reject。按代码推导，此时函数直接中断，`loading` 不会被置真，也不会弹“用户名或密码错误”；控制台可能出现未处理的 Promise rejection。只有校验通过才会进入请求分支。
2. **登录成功。** 后端返回 `{access_token, token_type, expires_in, role, user_id}`（`api/auth.ts` L8–14）。`auth.login` 同时写内存和 `localStorage`（`stores/auth.ts` L26–31）。
3. **`tenantId: ''`。** 登录响应没有租户字段，前端先写空串；后续接口的租户隔离由后端从 JWT 的 `current_user` 取，不依赖这个值。
4. **`role as ...`。** 后端 `role` 是字符串，前端用类型断言收窄；没有运行时白名单校验，非法值会原样进入 store。
5. **错误分支。** `catch` 不区分“401 密码错”“网络断开”“500”，统一提示“用户名或密码错误”。同时 `client.ts` 响应拦截器对 `detail` 也会 `ElMessage.error`，401 还会 `logout()` 并 `router.push('/login')`（L25–31），因此一次失败可能弹两条提示；这是按代码推导的行为。
6. **`finally`。** 无论成功失败都会关闭 loading；成功时组件即将卸载，影响不大。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `form` 为空，`loading=false`，`formRef` 已挂载；用户可能从 `/login` 直接进入，也可能被 401 拦截器踢回。

**条件命中 / 参数来源。**

- 字段为空：`validate()` reject，请求不发出，表单显示“请输入用户名/密码”。
- 字段非空：发 `POST /api/v1/auth/login`，body 为 `{username, password}`；`baseURL` 由 `VITE_API_BASE_URL + '/api/v1'` 拼出。
- 后端 200：`data.access_token` 写入 `edu-agent-token`，`data.user_id/role` 与输入的用户名写入 `edu-agent-user`。
- 后端 401/网络错误/5xx：进入 `catch`，拦截器可能先弹后端 `detail`，本组件再弹固定文案。

**执行后 UI/请求/异常。** 成功时按钮 loading 一闪而过，随后 `router.push('/dashboard')`；守卫看到 `isLoggedIn` 为真放行。失败时停留本页、loading 复位，`localStorage` 仍为空（401 分支的 `logout` 是幂等的）。若 `auth.login` 成功但 `router.push` 因守卫失败（例如 store 与 localStorage 不一致），token 已落盘，属于“半成功”状态。

## 面试题

### 题 1 · `await formRef.value?.validate()` 为什么放在 try 外面？校验失败会发生什么？

**面试官问法。** 登录函数第一行就 `await validate()`，但没有包在 try 里。用户什么都不填点登录，代码会走到哪？`loading` 会变吗？会弹“用户名或密码错误”吗？

**口述答案。** 校验失败时 `validate()` 返回的 Promise reject，函数在第一行就中断，后面的 `loading=true`、请求、catch 都不会执行。表单自身会显示校验错误；不会弹“用户名或密码错误”，也不会发请求。留下的问题是未捕获的 Promise rejection，工程上应 `try/catch` 或改用 `validate((valid) => ...)`。

**展开推导。**

1. Element Plus `FormInstance.validate()` 校验不通过时 reject（回调形式则给 `valid=false`）。
2. L70 没有 try，reject 直接冒泡到调用者（模板事件处理器），Vue 会记一条未处理错误。
3. L71 的 `loading=true` 不会执行，所以按钮不会转圈；L85 的固定错误提示也不会出现。
4. 若希望“校验失败静默、请求失败提示”，应把 `validate` 单独 try/catch，或先 `const ok = await validate().catch(() => false)`。

**递进追问。**

**追问 1 · 为什么密码框同时有 `@keyup.enter` 和表单 `@submit.prevent`？** 当前按钮不是 submit 类型，回车主要靠 `keyup.enter`；`@submit.prevent` 是防御性写法，避免浏览器默认提交刷新页面。两者可能重复触发，但 `loading` 不能阻止第二次调用（没有在函数入口判断 `loading`）。

**追问 2 · 连点登录按钮会发几次请求？** 按钮 `:loading="loading"` 在 Element Plus 中会禁用点击，但 `@keyup.enter` 仍可在请求期间再次触发；代码没有 `if (loading.value) return`，按代码推导可能并发多次登录。

**常见误答。** “校验失败会走 catch 弹密码错误。” 不会，catch 只包住请求及之后的逻辑。

### 题 2 · JWT 为什么同时放 Pinia 和 localStorage？401 时为什么要两边都清？

**面试官问法。** `auth.login()` 既改 `token.value` 又写 `localStorage`，不是重复吗？响应拦截器 401 时为什么要先 `useAuthStore().logout()` 再 `router.push('/login')`？只删 localStorage 行不行？

**口述答案。** Pinia 管响应式状态，localStorage 管刷新后恢复，两者职责不同。401 时如果只删 localStorage，Pinia 里的 `token` 仍非空，`isLoggedIn` 还是 true，跳 `/login` 会被守卫重定向回 `/dashboard`，形成循环；所以必须同时清 store 和存储。

**展开推导。**

1. `stores/auth.ts` L12–19：初始化读 localStorage；L26–31：登录双写；L33–38：登出双清。
2. `router/index.ts` L94–107：守卫只看 `auth.isLoggedIn`（即 `token.value`），不看 localStorage。
3. `client.ts` L25–31：401 → `useAuthStore().logout()` → `router.push('/login')`，注释明确说明这个坑。
4. `UnifiedChatView` / `QAChatView` 的 SSE 是裸 `fetch`，不经过 axios 拦截器，所以它们手写 401 时只删了 localStorage（见对应文档），这是不一致点。

**递进追问。**

**追问 1 · localStorage 存 token 有什么风险？** XSS 可直接读取；更安全的方案是 HttpOnly Cookie + CSRF 防护，但跨域和 SSE 鉴权会更复杂。当前实现依赖前端没有 XSS。

**追问 2 · 为什么不用 `authApi.me()` 校验 token 再跳转？** 当前信任本地 token 存在即登录，减少一次请求；token 过期要等第一个业务请求 401 才被踢出。

**常见误答。** “Pinia 持久化插件会自动同步，所以只清一处即可。” 本项目没有配置持久化插件，双写双清是手写的，漏一处就会状态不一致。
