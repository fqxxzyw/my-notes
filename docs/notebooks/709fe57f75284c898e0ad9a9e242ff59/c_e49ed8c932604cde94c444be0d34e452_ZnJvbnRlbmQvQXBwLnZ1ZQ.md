# frontend/src/App.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/App.vue`，共 3 行。它是 Vue 应用的根组件，只做一件事：渲染顶层 `<router-view />`。没有 `<script>`，没有 `<style>`，没有全局初始化逻辑。

前置知识：Vue 3 SFC、`app.mount('#app')`、Vue Router 的 `<router-view>`、嵌套路由。本文按静态代码推导。

## 全部代码（L1–3）

```vue
<!-- L1-3 -->
<template>
  <router-view />
</template>
```

**执行前：** `main.ts` 已 `createApp(App)`、安装 Pinia/Router/Element Plus，并 `mount('#app')`。
**条件命中：** `<router-view>` 是 Router 插件注册的全局组件；它根据当前 URL 的匹配结果渲染对应路由组件。
**执行后：** 若访问 `/login`，直接渲染 `LoginView`；若访问 `/qa`，先渲染父路由 `AppLayout`，再由 `AppLayout` 内部的 `<router-view>` 渲染 `QAChatView`。

## 为什么根组件这么薄

**布局不在 App.vue。** 侧边栏、顶栏、`<el-main>` 都在 `components/layout/AppLayout.vue`，而 `AppLayout` 是 `router/index.ts` 里 `/` 路由的组件：

```ts
// router/index.ts L14-17
{
  path: '/',
  component: () => import('@/components/layout/AppLayout.vue'),
  meta: { requiresAuth: true },
  children: [ ... ],
}
```

这样登录页 `/login` 走顶层 router-view，不套布局；业务页走 `/` 的嵌套路由，自动带布局。如果把布局写进 `App.vue`，登录页也会出现侧边栏和退出按钮，还得用 `v-if` 按路由隐藏，反而更绕。

**keep-alive 也不在 App.vue。** `AppLayout.vue` 的 router-view 用了 `<keep-alive :include="['QAChatView']">`，只缓存 QA 页面。根 router-view 没有缓存，所以切换顶层路由（例如登录页和布局之间）时不会保留布局状态。这是有意的：登录/登出应该重建布局。

**错误边界不在 App.vue。** 全局兜底是 `main.ts` 的 `app.config.errorHandler`；子树恢复是 `AppLayout` 的 `onErrorCaptured`。App.vue 没有包裹 `<ErrorBoundary>` 之类的组件，登录页的错误只能进全局 handler（记录，不恢复）。

**没有过渡、Suspense、全局 loading。** `<router-view />` 默认同步渲染；懒加载 chunk 下载期间，Vue Router 会等待组件解析完成再切换，期间旧页面保持。AppLayout 另外做了顶部进度条，App.vue 不参与。

## 组件层级

```
#app
└─ App.vue
   └─ <router-view>
      ├─ /login        → LoginView
      └─ /             → AppLayout
                         ├─ Sidebar / Header
                         └─ <router-view> (keep-alive include QAChatView)
                            ├─ DashboardView
                            ├─ QAChatView
                            ├─ ExamSubmitView / ExamResultView
                            ├─ ResumeUploadView / ResumeReportView
                            ├─ InterviewSetupView / InterviewChatView
                            └─ 教师端页面
```

**根 router-view 只解析顶层匹配。** Vue Router 4 里，`<router-view>` 渲染 `matched[depth]`；App.vue 的 depth 是 0，所以只渲染 `/login` 或 `/`（AppLayout）。AppLayout 内部的 router-view depth 是 1，渲染子路由。这是嵌套路由的标准分工。

## 执行前 → 命中 → 执行后

| 当前 URL | 根 router-view 渲染 | 内部 router-view |
|---|---|---|
| `/login` | LoginView | 无 |
| `/qa` | AppLayout | QAChatView |
| `/dashboard` | AppLayout | DashboardView |
| `/teacher/exam-review` | AppLayout | ExamReviewView（守卫先校验角色） |
| 未知路径 | 先 redirect 到 `/dashboard` | DashboardView 或登录页 |

## 面试题

### 题 1 · 为什么 App.vue 只有一个 router-view？布局和 keep-alive 放在哪里，为什么？

**面试官问法。** App.vue 只有三行，侧边栏、顶栏、keep-alive 都不在根组件里。布局放在 `AppLayout` 而不是 App.vue 有什么好处？如果放在 App.vue 会怎样？keep-alive 为什么只包 QAChatView？

**口述答案。** 布局是 `/` 路由的组件，只有业务页走嵌套路由时才渲染；登录页在顶层，不套布局，所以不需要在 App.vue 里用 `v-if` 判断当前路由。keep-alive 放在 AppLayout 的 router-view 上，因为它只缓存业务子页面，而且登录/登出时整个布局销毁重建，缓存自然清空。如果把布局放 App.vue，登录页也会出现侧边栏，还得按路由隐藏，耦合更重。

**展开推导。**

1. `router/index.ts` 把 `/` 映射到 AppLayout，`/login` 是独立顶层路由。
2. App.vue 的 router-view 只负责 depth 0。
3. AppLayout 的 router-view 负责 depth 1，keep-alive 在这里生效。
4. `include: ['QAChatView']` 需要组件有对应 name，只冻结 QA 页状态，其他页面切换即销毁。

| 放置位置 | 登录页是否带布局 | 缓存范围 |
|---|---|---|
| App.vue | 会带，需要 v-if | 所有顶层路由 |
| AppLayout | 不带 | 仅业务子页面 |

**递进追问。**

**追问 1 · keep-alive 的 include 匹配什么？** 匹配组件的 `name` 选项；`<script setup>` 组件默认按文件名推断，必要时用 `defineOptions({name:'QAChatView'})` 显式声明。名字对不上就不会缓存。

**追问 2 · 为什么只缓存 QA 页？** QA 页有本地会话列表和消息，切走再回来希望保留；其他页面每次重新拉数据更简单，避免缓存陈旧状态。这是产品取舍。

**常见误答。** “App.vue 是所有页面的父组件，所以布局自然放这里。” 布局是路由组件，不是根组件的必然职责。

### 题 2 · 根 router-view 和 AppLayout 里的 router-view 有什么区别？为什么不会渲染两次同一个页面？

**面试官问法。** App.vue 有一个 `<router-view />`，AppLayout 里也有一个。访问 `/qa` 时，两个分别渲染什么？Vue Router 怎么知道哪个渲染父、哪个渲染子？如果 App.vue 里写两个 router-view 会怎样？

**口述答案。** Vue Router 给每个 router-view 分配一个深度：App.vue 的是 depth 0，渲染 matched[0]，即 AppLayout；AppLayout 里的是 depth 1，渲染 matched[1]，即 QAChatView。所以不会重复。如果 App.vue 里并排放两个 router-view，它们默认都是 depth 0，会渲染同一个组件两次，并且可能因为同样的渲染上下文产生重复实例。

**展开推导。**

1. 路由匹配结果 `matched` 是从根到叶子的数组。
2. `<router-view>` 通过注入的 depth 取对应层。
3. 嵌套的 router-view 在父组件渲染后，depth 自动加一。
4. 同一层级放多个 router-view 需要命名视图（`name` 属性）区分，否则语义重复。

| 位置 | depth | `/qa` 时渲染 |
|---|---|---|
| App.vue | 0 | AppLayout |
| AppLayout 内 | 1 | QAChatView |
| 再嵌套 | 2 | 无（当前没有三级路由） |

**递进追问。**

**追问 1 · 命名视图怎么用？** `<router-view name="sidebar" />` 对应路由的 `components: { default: ..., sidebar: ... }`；当前项目没有使用。

**追问 2 · 路由切换时 App.vue 会重新渲染吗？** App.vue 实例保持，只有 router-view 的内容替换；所以根组件里的状态（如果有）不会因路由切换丢失。当前 App.vue 没有状态。

**常见误答。** “每个 router-view 都会渲染完整路由链。” 它只渲染自己 depth 对应的那一层。
