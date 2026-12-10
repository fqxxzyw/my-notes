# frontend/src/router/index.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/router/index.ts`，共 109 行。它创建 Vue Router（history 模式）、声明全部页面路由、配置懒加载和嵌套布局，并用 `beforeEach` 做登录与教师角色守卫。

前置知识：Vue Router 4 的 `createRouter/createWebHistory`、嵌套路由、`meta` 合并、导航守卫 `next()`、动态 `import()`。本文按静态代码推导，未逐路由实际访问。

## 路由表结构（L4–92）

```ts
// L4-12
const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true },
    },
```

**history 模式。** URL 没有 `#`，依赖服务器把未知路径回退到 `index.html`。Vite dev server 自带 SPA fallback；生产部署（Nginx/FastAPI 静态托管）也必须配置 fallback，否则刷新 `/dashboard` 会 404。

**登录页是唯一 `public` 路由。** 它不在布局内，所以登录页没有侧边栏和顶栏。

### 布局与子路由（L14–86）

```ts
// L14-26
{
  path: '/',
  component: () => import('@/components/layout/AppLayout.vue'),
  meta: { requiresAuth: true },
  children: [
    { path: '', redirect: '/dashboard' },
    {
      path: 'dashboard',
      name: 'dashboard',
      component: () => import('@/views/DashboardView.vue'),
    },
```

父路由 `/` 渲染 `AppLayout`，子路由渲染到 `AppLayout` 内部的 `<router-view>`。父级 `meta.requiresAuth` 会合并到所有子路由的 `to.meta` 上，所以子路由不用重复写。子路径不带前导 `/`，最终路径是 `/dashboard`、`/chat` 等。

| 子路径 | name | 页面 | 额外 meta |
|---|---|---|---|
| `dashboard` | dashboard | DashboardView | 继承 requiresAuth |
| `chat` | chat | UnifiedChatView | 继承 |
| `qa` | qa | qa/QAChatView | 继承 |
| `exam` | exam | exam/ExamSubmitView | 继承 |
| `exam/:submissionId` | exam-result | exam/ExamResultView | 继承 |
| `resume` | resume | resume/ResumeUploadView | 继承 |
| `resume/:reviewId` | resume-report | resume/ResumeReportView | 继承 |
| `interview` | interview | interview/InterviewSetupView | 继承 |
| `interview/:sessionId` | interview-chat | interview/InterviewChatView | 继承 |
| `teacher/exam-review` | teacher-exam-review | teacher/ExamReviewView | requiresTeacher |
| `teacher/knowledge-pending` | teacher-knowledge-pending | teacher/KnowledgePendingView | requiresTeacher |

**全部页面懒加载。** `component: () => import(...)` 让每个页面单独打 chunk，首屏只加载布局和当前页。代价是首次进入某页要下载 chunk，网络差时会有白屏间隔；`AppLayout` 里用 `router.beforeEach/afterEach` 驱动顶部进度条缓解“没反应”的观感。

**路径参数没有 props。** `exam/:submissionId`、`resume/:reviewId`、`interview/:sessionId` 都是页面里用 `route.params.xxx` 取，不是 `props: true`。参数都是字符串，页面需要 `as string` 断言或自行校验。

### catch-all（L87–91）

```ts
// L87-91
{
  path: '/:pathMatch(.*)*',
  redirect: '/dashboard',
},
```

**未知路径统一回 dashboard，不是 404 页。** 如果用户未登录，导航会先命中 redirect 到 `/dashboard`，再被守卫改写到 `/login`，所以最终停在登录页。这个设计简单，但用户输错 URL 时看不到“页面不存在”的提示。

## 守卫逻辑（L94–107）

```ts
// L94-107
router.beforeEach((to, _from, next) => {
  const auth = useAuthStore()

  if (to.meta.public) {
    if (auth.isLoggedIn && to.name === 'login') return next('/dashboard')
    return next()
  }

  if (!auth.isLoggedIn) return next('/login')

  if (to.meta.requiresTeacher && !auth.isTeacher) return next('/dashboard')

  next()
})
```

**执行顺序：**

1. 先看 `public`：公开页直接放行；但如果已登录且目标就是登录页，改去 dashboard，避免重复登录。
2. 非公开页：没有 token → `/login`。
3. 需要教师角色但当前不是 teacher/admin → `/dashboard`。
4. 其余放行。

**redirect 在守卫之前解析。** Vue Router 会先把 catch-all 的 `redirect` 解析成目标路由，再对最终目标跑守卫；所以未登录访问 `/abc` 时，守卫实际是带着 `to=/dashboard` 执行的，而不是先为 `/abc` 跑一次。守卫里的 `next('/login')` 又发起一次新导航，这一次才带着 `to=/login` 跑守卫。

**`to.meta` 是合并结果。** 从 `/` 到 `/teacher/exam-review` 的 matched 记录里，`requiresAuth`（父）和 `requiresTeacher`（子）都会出现在 `to.meta` 上。所以父级登录检查和子级角色检查能同时生效。

**为什么先判断 public。** 登录页没有 `requiresAuth`，若先判断 `!isLoggedIn` 也不会误伤；但先处理 public 可以集中处理“已登录访问登录页”的重定向。顺序不影响正确性，影响可读性。

**为什么 401 必须清 Pinia。** 守卫读的是 `auth.isLoggedIn`。`client.ts` 的 401 如果只删 localStorage，store 的 token 还在，`next('/login')` 会被这里第 2 步的 public 分支改回 `/dashboard`。这是两个文件耦合最紧的地方。

**角色守卫只挡页面。** 用户仍可以直接调 `/api/v1/exam/submissions/{id}/review`；后端该接口当前只要求登录，没有校验 teacher/admin（见 `api-exam.ts.md`）。所以前端 `requiresTeacher` 是体验层，不是安全层。

### 守卫的边界情况

| 场景 | 导航过程 | 最终 |
|---|---|---|
| 未登录访问 `/qa` | requiresAuth 命中 | `/login` |
| 已登录访问 `/login` | public + name=login | `/dashboard` |
| 学生访问 `/teacher/exam-review` | requiresTeacher 命中 | `/dashboard` |
| 未登录访问 `/not-exist` | catch-all → `/dashboard` → 守卫 | `/login` |
| 已登录访问 `/not-exist` | catch-all → `/dashboard` | `/dashboard` |
| token 过期但未清 | isLoggedIn 仍 true，放行 | 页面加载后 API 401 才踢出 |

**懒加载 chunk 失败没有兜底。** 如果某个 `import()` 因网络或发版后旧 chunk 不存在而失败，导航会失败，页面不切换。`AppLayout` 的 `onErrorCaptured` 只能捕获已挂载组件的渲染错误，捕获不到路由懒加载失败。要处理需要 `router.onError()` 或 `router.push` 的 catch。

**没有 `scrollBehavior`。** 前进/后退不会恢复滚动位置；对聊天页影响不大，对长报告页可能体验一般。

**没有路由级 loading 状态。** 除了 `AppLayout` 自建的进度条，路由本身不阻塞导航；慢 chunk 下载期间旧页面仍在。

## 执行前 → 命中 → 执行后

| 阶段 | 输入 | 结果 |
|---|---|---|
| `router.push('/qa')` | 已登录 | 匹配 `/` + `qa`，加载 QAChatView chunk |
| 守卫 | `to.meta` 合并 requiresAuth | 通过，`next()` |
| 渲染 | AppLayout 内 router-view | 页面出现 |
| `router.push('/login')` | 已登录 | 改写到 `/dashboard` |
| `router.push('/teacher/...')` | 学生 | 改写到 `/dashboard` |
| `router.push('/xxx')` | 任意 | catch-all 到 `/dashboard` |

## 面试题

### 题 1 · 父路由的 `requiresAuth` 为什么能管到所有子路由？`to.meta` 到底是什么？

**面试官问法。** `requiresAuth` 只写在 `/` 这个父路由上，子路由的 `meta` 里没有。为什么访问 `/qa` 时守卫能读到它？`to.meta` 是当前路由自己的 meta，还是合并后的？

**口述答案。** Vue Router 4 的 `to.meta` 是所有匹配记录（matched records）meta 的合并结果：从根到当前路由，浅合并，子路由的同名 key 覆盖父路由。`/qa` 匹配了父 `/` 和子 `qa`，父的 `requiresAuth` 就被合并进来。所以守卫只写一次就能保护整组页面；`requiresTeacher` 写在具体子路由上，只影响那两个页面。

**展开推导。**

1. `to.matched` 是按层级排列的 RouteRecord 数组。
2. `to.meta` 由这些记录的 `meta` 合并而来。
3. 合并是浅合并，嵌套对象不会深合并。
4. 因此父级放公共标记、子级放差异标记，是常见组织方式。

| 路由 | matched meta 合并结果 |
|---|---|
| `/qa` | `{requiresAuth: true}` |
| `/teacher/exam-review` | `{requiresAuth: true, requiresTeacher: true}` |
| `/login` | `{public: true}` |

**递进追问。**

**追问 1 · 如果子路由也写 `requiresAuth: false` 呢？** 子级会覆盖父级，`to.meta.requiresAuth` 变成 false，守卫就放行。这说明合并是“后者覆盖”，不是“任一为真”。

**追问 2 · 能不能用 `to.matched.some(r => r.meta.requiresAuth)`？** 可以，而且更显式，不受覆盖影响。当前写法依赖合并语义，简单但隐式。

**常见误答。** “`to.meta` 只包含目标路由自己的 meta。” 它是整条匹配链合并后的对象。

### 题 2 · 未登录访问不存在的路径，为什么会跳到登录页而不是 dashboard？会死循环吗？

**面试官问法。** catch-all 把未知路径 redirect 到 `/dashboard`。未登录用户访问 `/abc` 时，最终停在哪？守卫会执行几次？已登录用户访问 `/login` 又为什么去 dashboard？

**口述答案。** 未知路径先命中 catch-all 的 redirect，目标变成 `/dashboard`；`/dashboard` 匹配父 `/`，合并出 `requiresAuth`，守卫发现没有 token，`next('/login')`；`/login` 是 public，放行。所以最终停在登录页。守卫实际跑两次：一次针对 `/dashboard`（被改写到 `/login`），一次针对 `/login`（放行）；`redirect` 本身在守卫前解析，不会为 `/abc` 单独跑一次。每次目标都在收敛，不会循环。已登录访问 `/login` 时，public 分支判断 `isLoggedIn && name === 'login'`，改去 `/dashboard`；dashboard 需要登录且已满足，正常放行，也不会循环。

**展开推导。**

1. redirect 是路由解析阶段的替换，不是组件内跳转。
2. 守卫针对重定向后的最终目标执行一次。
3. `next('/login')` 是一次新导航，会再跑一次守卫。
4. 终止条件是到达一个无需再改写的路由。
5. 已登录 + login 的重定向目标是 dashboard，dashboard 不会再指向 login。

| 起点 | 是否登录 | 路径变化 | 终点 |
|---|---|---|---|
| `/abc` | 否 | `/abc → /dashboard → /login` | 登录页 |
| `/abc` | 是 | `/abc → /dashboard` | dashboard |
| `/login` | 是 | `/login → /dashboard` | dashboard |
| `/login` | 否 | 不变 | 登录页 |

**递进追问。**

**追问 1 · 什么情况下会死循环？** 如果未登录时把 `/login` 也标成 `requiresAuth`，或者登录页守卫又重定向回一个需要登录的页，就会循环。当前 public 标记打断了循环。

**追问 2 · 为什么不在 catch-all 里直接跳 `/login`？** 因为不知道用户是否登录；交给守卫统一判断更简单，也让已登录用户回到 dashboard。

**常见误答。** “redirect 不会触发守卫。” 会，重定向后的目标仍要经过导航守卫。

### 题 3 · 前端路由守卫能替代后端鉴权吗？401 后为什么必须让 store 和路由协同？

**面试官问法。** `requiresTeacher` 挡住了学生进入教师页，这是否意味着学生无法调用教师接口？token 过期后，守卫为什么没有立刻拦截？401 拦截器和守卫之间有什么依赖？

**口述答案。** 不能替代。守卫只控制页面导航，学生仍可以直接用 curl 或 DevTools 调接口；后端必须自己校验角色。token 过期时前端不解码 `exp`，`isLoggedIn` 仍为 true，守卫会放行；直到业务请求 401，`client.ts` 调 `logout()` 清 Pinia，再跳 `/login`，守卫这时才看到未登录。如果只清 localStorage 不清 store，守卫会把 `/login` 改回 `/dashboard`，所以两者必须协同。

**展开推导。**

1. `isLoggedIn` 只判断 token 是否存在，不判断有效期。
2. 守卫不发验证请求，过期无法提前知道。
3. 401 是过期信号，来自 axios 拦截器。
4. 拦截器清 store 后，守卫的 public 分支才不会再改写 `/login`。

| 层次 | 作用 | 绕过方式 |
|---|---|---|
| 路由守卫 | 页面入口控制 | 直接调 API |
| axios 拦截器 | 统一处理 401 | 裸 fetch 的流式请求不受控 |
| 后端依赖 | 验签、角色、租户 | 无（正确实现时） |

**递进追问。**

**追问 1 · 流式请求的 401 为什么守卫也管不到？** `interviewApi.chatStream` 用裸 fetch，不经过 axios 拦截器；它只把 401 变成 onError，不清 store、不跳登录。这条路径需要单独处理。

**追问 2 · 前端能解 JWT 判断过期吗？** 能解 `exp` 做提前跳转，但 JWT 可能被撤销、时钟可能偏差，最终仍要后端校验；前端解码只能改善体验。

**常见误答。** “路由守卫是安全边界。” 它只是 UX 层的导航控制。
