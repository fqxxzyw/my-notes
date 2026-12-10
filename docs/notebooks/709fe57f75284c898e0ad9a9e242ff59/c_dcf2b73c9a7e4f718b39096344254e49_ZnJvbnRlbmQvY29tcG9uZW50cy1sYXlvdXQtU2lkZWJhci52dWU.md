# frontend/src/components/layout/Sidebar.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/layout/Sidebar.vue`，共 125 行。它是 `AppLayout` 左侧固定侧边栏（200px），提供登录后的主导航：首页、智能问答、试卷批改、简历审查、模拟面试，以及教师专属的“批改确认”“知识库待补充”。

前置知识：Vue Router 的 `<RouterLink>`、`useRoute()`、Pinia 计算属性、Element Plus 图标。本文按静态代码推导，未实测。

## 导航结构（L1–46）

```vue
<!-- L7-30（节选） -->
<RouterLink to="/dashboard" class="nav-item"
            :class="{ 'nav-item--active': isActive('/dashboard') }">
  <el-icon><House /></el-icon><span>首页</span>
</RouterLink>

<RouterLink to="/qa" class="nav-item"
            :class="{ 'nav-item--active': isActive('/qa') }">
  <el-icon><ChatDotRound /></el-icon><span>智能问答</span>
</RouterLink>
...
```

五个学生入口 + 教师分组：

```vue
<!-- L32-43 -->
<template v-if="auth.isTeacher">
  <div class="nav-divider" />
  <RouterLink to="/teacher/exam-review" ...>批改确认</RouterLink>
  <RouterLink to="/teacher/knowledge-pending" ...>知识库待补充</RouterLink>
</template>
```

- `auth.isTeacher` 来自 `stores/auth.ts`：`role === 'teacher' || role === 'admin'`。
- 教师菜单只在计算值为真时渲染；普通学生看不到，但直接输入 URL 仍会被路由守卫拦截（`meta.requiresTeacher`）。
- 图标全部通过 `@element-plus/icons-vue` 局部 import；`main.ts` 也全局注册了所有图标，这里是显式使用。
- **没有 `/chat`（统一 AI 助手）入口**。统一入口只能从 Dashboard 的大卡片进入；进入 `/chat` 后侧边栏没有任何项高亮。

## 高亮逻辑（L48–63）

```ts
const auth = useAuthStore()
const route = useRoute()

function isActive(prefix: string) {
  return route.path === prefix || route.path.startsWith(prefix + '/')
}
```

为什么不直接用 `RouterLink` 的 `active-class`？注释 L59–60 给了原因：`RouterLink` 的 active 匹配基于路由记录层级，不覆盖“平级子路由”（例如 `/resume/:id` 不在 `/resume` 的 children 里），导致进入报告页时“简历审查”不亮。手写前缀匹配解决这个问题：

| 当前路径 | `isActive('/resume')` | 结果 |
|---|---|---|
| `/resume` | 相等 | true |
| `/resume/abc` | 前缀匹配 | true |
| `/resume-other` | 不匹配 `'/resume/'` | false（避免误匹配） |
| `/qa` | 对应项 | true |

`prefix + '/'` 的写法避免了 `/exam` 误匹配 `/examXXX`。

## 样式（L66–125）

- 侧边栏深蓝底 `#001529`，`height:100%`，纵向 flex。
- Logo 高 56px，与 `AppLayout` 顶栏同高，视觉对齐。
- 导航项 `padding:13px 20px`，默认半透明白字，hover 提亮。
- 选中项蓝底 `#1677ff` 白字，是整个侧边栏唯一的高饱和色块。
- 教师分组前有 1px 分隔线。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `auth.user` 已从登录响应或 localStorage 恢复；`route.path` 是当前地址；侧边栏随 `AppLayout` 常驻。

**条件命中 / 参数来源。**

- `auth.isTeacher` 为真 → 渲染分隔线和两个教师入口；否则整段不渲染。
- 对每个入口，`isActive(prefix)` 比较当前 `route.path`，命中则加 `nav-item--active`。
- 点击 `RouterLink` → 触发路由跳转；`AppLayout` 的全局守卫显示进度条，目标组件懒加载。
- 当前路径为 `/chat` → 五个 `isActive` 全为假，没有高亮项。

**执行后 UI/请求/异常。** 纯导航，不发请求；`useRoute()` 是响应式的，路由变化时 `isActive` 重新求值，高亮自动更新。目标页面加载失败由路由/全局错误处理兜底。

## 面试题

### 题 1 · 为什么不用 `RouterLink` 自带的 active class，而是手写 `isActive`？

**面试官问法。** `RouterLink` 有 `active-class` / `exact-active-class`，为什么还要写 `route.path.startsWith`？`/resume/abc` 这种详情页在 `active-class` 下会怎样？

**口述答案。** 详情页 `/resume/:reviewId` 和列表页 `/resume` 是两条平级路由，不是父子记录；`RouterLink` 默认的 active 匹配按路由记录层级，进入详情页时列表链接不会自动加 active。手写前缀匹配把 `/resume/*` 都算作“简历审查”分组，视觉上更符合用户预期。

**展开推导。**

1. `RouterLink` 的 `active-class` 在“当前路由是链接目标的后代”时生效；平级路由不满足。
2. `exact-active-class` 只匹配完全相等，更不行。
3. `isActive('/resume')` 同时覆盖 `/resume` 和 `/resume/<id>`。
4. 用 `prefix + '/'` 防止 `/exam` 匹配 `/exam-foo`。
5. 代价：手写逻辑需要覆盖所有前缀；新增详情页时不用改，只要路径以列表前缀开头即可。

**递进追问。**

**追问 1 · `/qa` 和 `/chat` 是两个页面，为什么 `/qa` 高亮不覆盖 `/chat`？** 它们是不同功能，统一助手有自己的入口；当前侧边栏没有 `/chat`，所以进入统一助手时无高亮。
**追问 2 · 教师访问 `/teacher/exam-review` 时，学生会看到高亮吗？** 不会，学生根本看不到教师链接；路由守卫也会把学生重定向走。

**常见误答。** “`active-class` 会自动处理所有子路径。” 只处理路由记录层级的后代，不处理平级动态路由。

### 题 2 · 教师菜单只靠 `v-if` 隐藏够不够？如果学生伪造角色会怎样？

**面试官问法。** 教师入口用 `auth.isTeacher` 控制渲染。学生改 localStorage 里的 role 后，菜单会显示吗？能看到教师页面吗？后端会拦吗？

**口述答案。** 会显示，也能导航进教师页面，因为 `isTeacher` 只看本地存储；但教师页面的数据接口应由后端按 JWT 角色校验，前端隐藏只是体验优化。当前教师页的列表/确认接口如果只校验登录不校验角色，就是越权风险。

**展开推导。**

1. `stores/auth.ts` 的 `user` 初始化读 `localStorage`，可被用户修改。
2. `isTeacher` 是纯前端计算，没有签名校验。
3. 路由守卫 `meta.requiresTeacher` 也读同一个值，伪造后能过。
4. 真正的边界在后端：`get_current_user` 解析 JWT 得到真实角色，教师接口应再判断 `role in ('teacher','admin')`。
5. 前端能做的是减少误入和无效请求；不能把隐藏当授权。

**递进追问。**

**追问 1 · 为什么不把角色写进 JWT 后只信 JWT？** 后端就是这么做的；前端展示层仍需要缓存角色，但必须知道它不可信。
**追问 2 · 退出登录会清掉伪造的角色吗？** `auth.logout()` 清 localStorage 和 Pinia；下次登录重新写入真实角色。

**常见误答。** “`v-if` 隐藏了菜单，学生就无法访问教师功能。” 直接输入 URL 或调接口都能绕过。
