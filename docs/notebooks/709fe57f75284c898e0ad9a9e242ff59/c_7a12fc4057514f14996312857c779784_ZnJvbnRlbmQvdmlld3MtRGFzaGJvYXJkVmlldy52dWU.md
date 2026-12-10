# frontend/src/views/DashboardView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/DashboardView.vue`，共 157 行。它是登录后的默认落地页，路由为 `/dashboard`（`router/index.ts` L22–26），挂在 `AppLayout` 的 `children` 下，继承父路由的 `requiresAuth`。

这个页面没有 props、没有 emits、不发任何 HTTP 请求，只依赖两样东西：

- `useRouter()`：点击卡片后做 SPA 跳转；
- `useAuthStore()`：从 Pinia 读当前用户的 `username` / `userId`。

因此它适合用来理解 Vue 3 `<script setup>` 的最小形态，以及“配置驱动 UI”的写法。本文按静态代码推导，未在浏览器中实测。

## 模板结构（L1–48）

模板分三块：

1. 欢迎语（L3–6）：`auth.user?.username ?? auth.user?.userId`，用户名缺失时退回用户 ID。
2. AI 助手大卡片（L9–28）：整张 `el-card` 绑定 `@click="router.push('/chat')"`，右侧按钮本身没有单独事件，点击按钮会冒泡到卡片，同样触发跳转。
3. 四个功能卡片（L31–46）：`v-for="card in featureCards"`，`el-col :span="6"` 固定四列；点击卡片或按钮都走 `router.push(card.route)`。

```vue
<!-- L31-45 -->
<el-col :span="6" v-for="card in featureCards" :key="card.route">
  <el-card class="feature-card" shadow="hover" @click="router.push(card.route)">
    <div class="card-icon">{{ card.icon }}</div>
    <div class="card-title">{{ card.title }}</div>
    <div class="card-desc">{{ card.desc }}</div>
    <el-button type="primary" plain size="small">{{ card.action }}</el-button>
  </el-card>
</el-col>
```

`el-col :span="6"` 是 Element Plus 的 24 栅格，四张卡各占 6 格；屏幕变窄时不会自动换行（没有配 `:xs` / `:sm`），这是按代码推导的布局限制。

## 脚本与配置（L50–87）

```ts
// L54-86
const router = useRouter()
const auth = useAuthStore()

const featureCards = [
  { icon: '🤖', title: '智能问答', action: '开始问答', route: '/qa' },
  { icon: '📝', title: '试卷批改', action: '提交试卷', route: '/exam' },
  { icon: '📄', title: '简历审查', action: '上传简历', route: '/resume' },
  { icon: '🎤', title: '模拟面试', action: '开始面试', route: '/interview' },
]
```

`featureCards` 是普通常量，不是 `ref` / `reactive`：它不会变，也不需要响应式代理。四个 `route` 与 `router/index.ts` 中的路径一一对应；`/chat` 没有放进数组，而是单独做成上方的大卡片，强调“统一入口”。

`auth.user` 来自 `stores/auth.ts`：登录时把 `edu-agent-user` 写进 `localStorage`，刷新后由 store 初始化时 `JSON.parse` 恢复。若存储损坏，store 的 try/catch 会返回 `null`，模板显示空字符串（`undefined ?? undefined`）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 路由守卫确认 `auth.isLoggedIn` 为真后进入本页；`auth.user` 可能来自内存，也可能来自 `localStorage` 恢复；页面本身没有加载态。

**条件命中 / 参数来源。**

- 用户点击 AI 大卡片：命中 `router.push('/chat')`，进入统一助手 `UnifiedChatView`。
- 用户点击某个功能卡片：命中 `router.push(card.route)`，`card.route` 来自 L57–86 的硬编码数组。
- 用户未登录：根本到不了本页，`beforeEach` 会重定向 `/login`（`router/index.ts` L102）。

**执行后 UI/请求/异常。** 只发生一次前端路由跳转，不发请求、不写 store、不产生异常分支。目标组件懒加载的 JS chunk 由 `AppLayout` 顶部的进度条兜底展示（见 `components-layout-AppLayout.vue.md`）。

需要注意：这里没有任何角色判断。学生和教师看到相同的四张功能卡；教师专属入口只在 `Sidebar` 里按 `auth.isTeacher` 显示。页面可见性不等于权限，真正的权限仍由后端接口和路由 `meta.requiresTeacher` 控制。

## 面试题

### 题 1 · 为什么用配置数组渲染卡片，而不是写四个组件？

**面试官问法。** `featureCards` 只是一个常量数组，模板里 `v-for` 渲染。这样写比直接写四段 `el-card` 好在哪里？如果以后要按角色隐藏“试卷批改”，你会怎么改？

**口述答案。** 配置数组把“数据”和“结构”分开：模板只写一次卡片结构，新增/删除入口只改数组，减少重复模板和漏改。按角色隐藏时，可以给每项加 `roles` 字段，再用 `computed` 过滤；但前端隐藏只是体验优化，后端仍必须鉴权。

**展开推导。**

1. 当前 `featureCards` 是普通数组，模板直接遍历；四项结构完全一致，适合配置化。
2. 若加 `roles: ['student']`，应改成 `computed(() => featureCards.filter(...))`，依赖 `auth.user.role` 才会随登录态变化重算。
3. 隐藏卡片不能替代路由守卫：用户仍可直接输入 `/exam`；`/teacher/*` 已有 `meta.requiresTeacher`，普通功能页目前只要求登录。
4. 更彻底的做法是把入口配置抽到独立模块，由路由表和权限共同生成，避免“路由有、菜单没有”或反之。

**递进追问。**

**追问 1 · 点击卡片内的 `el-button`，为什么也会跳转？** 按钮没有自己的 click 处理，浏览器事件冒泡到 `el-card` 根节点，触发卡片的 `@click`；如果按钮以后要加“查看说明”等独立行为，需要 `@click.stop`。

**追问 2 · 把 `featureCards` 改成 `ref` 会怎样？** 功能上仍能渲染，但多一层响应式代理，且没有修改需求；常量不需要 `ref`。

**常见误答。** “配置数组能自动做权限控制。” 不能，数组只是数据；权限要靠过滤逻辑、路由守卫和后端校验。

### 题 2 · 这个页面为什么没有任何 API 调用？用户信息从哪来？

**面试官问法。** Dashboard 一进来就显示用户名，但代码里没有请求 `/auth/me`。用户名是从哪来的？刷新页面后还在吗？如果 `localStorage` 里的用户信息被篡改会怎样？

**口述答案。** 用户名来自 Pinia 的 `auth.user`，登录时由 `LoginView` 写入并持久化到 `localStorage`，store 初始化时读回。刷新后仍在，但它是客户端缓存，不可信；真正的身份以 JWT 和后端校验为准，篡改只能骗过前端显示。

**展开推导。**

1. `stores/auth.ts` L12–19：`token` 和 `user` 初始化时直接读 `localStorage`。
2. `LoginView` L77–82：登录成功后 `auth.login(token, {userId, role, tenantId: '', username})`。
3. Dashboard L4 只读 `username`，没有调用 `authApi.me()`；`api/auth.ts` 虽提供 `me()`，本页未使用。
4. 篡改 `edu-agent-user` 可改变页面显示和 `isTeacher` 计算值，从而显示教师菜单；但请求头里的 JWT 未变，后端仍按真实角色拒绝。

**递进追问。**

**追问 1 · 为什么不每次进 Dashboard 都调 `/auth/me` 刷新用户信息？** 会增加首屏请求和闪烁；当前用本地缓存换速度。更稳妥的是应用启动时异步校验一次 token，失败则由响应拦截器统一登出。

**追问 2 · `tenantId` 登录时写空字符串有影响吗？** 本页不用；其他请求的租户来自后端 JWT 解析出的 `current_user`，不依赖前端这个字段。

**常见误答。** “前端存了 role，所以前端就是可信的。” 前端存储只影响展示，授权必须以后端为准。
