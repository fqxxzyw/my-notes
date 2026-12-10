# frontend/src/views/teacher/KnowledgePendingView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/teacher/KnowledgePendingView.vue`，共 11 行，是全项目最短的页面组件。路由 `/teacher/knowledge-pending`，`meta.requiresTeacher: true`（`router/index.ts` L79–84）。

```vue
<!-- L1-11 -->
<template>
  <div class="knowledge-pending">
    <el-card>
      <template #header><span>📚 知识库待补充</span></template>
      <el-empty description="功能开发中，敬请期待" />
    </el-card>
  </div>
</template>

<script setup lang="ts">
</script>
```

它没有 script 逻辑、没有 props/emits、没有 API 调用，只是一个占位页：告诉教师“这个入口存在，但功能未实现”。样式也全部来自 Element Plus，自身没有 `<style>`。

本文按静态代码推导，未实测。

## 它在路由与布局中的位置

1. `router/index.ts` 把组件写成动态 import：`component: () => import('@/views/teacher/KnowledgePendingView.vue')`，构建时单独切 chunk，只有教师点进来才下载。
2. 父路由 `/` 是 `AppLayout`，所以本页嵌在侧边栏 + 顶栏的 `el-main` 里，背景、内边距由 `AppLayout` 提供。
3. 侧边栏的教师菜单用 `v-if="auth.isTeacher"` 控制可见性（`Sidebar.vue` L33–43）；路由守卫再用 `meta.requiresTeacher` 拦一次。
4. 守卫的 `requiresTeacher` 判断在客户端，依据 Pinia 里的 `user.role`；它只防误点，不是安全边界。页面本身没有敏感数据，所以当前风险低。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 用户必须是 `teacher` 或 `admin`，否则 `beforeEach` 会 `next('/dashboard')`；组件被懒加载后挂载。

**条件命中 / 参数来源。** 没有条件分支、没有参数、没有请求。`el-empty` 的文案是硬编码。

**执行后 UI/请求/异常。** 渲染一张带标题的卡片和空状态；不产生网络请求，不会抛业务异常。唯一可能的失败是懒加载 chunk 下载失败，由 `AppLayout` 顶部的导航进度条和全局错误处理兜底（按代码推导）。

## 面试题

### 题 1 · 一个 11 行的占位页，为什么还要单独建路由和组件？

**面试官问法。** 这个页面什么都不做，为什么不直接删掉入口？保留它有什么工程意义？动态 import 在这里有什么用？

**口述答案。** 它是产品路线图的可视化占位：入口、权限、导航结构先固定，后续填功能时不用改路由和菜单。动态 import 让这个“暂时无用”的组件不进入首屏包，只有教师访问时才下载，成本和风险都最低。

**展开推导。**

1. 路由、菜单、权限是稳定接口；功能实现是可变部分。先占位可以避免“菜单项突然出现”造成的导航变化。
2. `component: () => import(...)` 返回 Promise，Vue Router 在首次进入时解析；Webpack/Vite 会拆成独立 chunk。
3. 占位页没有依赖，chunk 很小；相比把实现塞进主包，懒加载更合适。
4. 若未来删除功能，只需删路由和菜单项，不会影响其他页面。
5. 代价是用户看到“开发中”会有落差；产品上应确认这个入口是否应该提前暴露。

**递进追问。**

**追问 1 · 前端路由守卫能保护这个页面吗？** 能防普通学生误入，但不能防直接调接口；本页没有接口，所以只是导航层保护。
**追问 2 · 如果懒加载失败会怎样？** 路由导航报错，页面不切换；`AppLayout` 的进度条会结束，控制台有错误。可加 `router.onError` 做提示。

**常见误答。** “占位页没有价值，应该删掉。” 它固定了导航/权限契约，价值在工程结构而不在功能。

### 题 2 · 教师端入口的可见性与权限分别在哪实现？只靠前端够吗？

**面试官问法。** 侧边栏用 `auth.isTeacher` 隐藏菜单，路由用 `meta.requiresTeacher` 拦截。这两层有什么区别？如果学生伪造 Pinia 里的 role 会怎样？

**口述答案。** 侧边栏控制“看不看得见”，路由守卫控制“能不能导航”，两者都是前端体验层；伪造 role 可以骗过这两层，但真正的数据接口必须由后端按 JWT 校验角色，否则就是越权漏洞。

**展开推导。**

1. `Sidebar.vue` L33：`<template v-if="auth.isTeacher">` 决定菜单是否渲染。
2. `router/index.ts` L104：`if (to.meta.requiresTeacher && !auth.isTeacher) return next('/dashboard')`。
3. `stores/auth.ts` L22–24：`isTeacher` 只看 `user.role`，而 `user` 来自 `localStorage`，可被用户修改。
4. 后端接口通过 `Depends(get_current_user)` 解析 JWT 得到真实角色；教师接口应再校验角色（本页没有接口）。
5. 结论：前端两层是为了减少误操作和无效请求，后端授权才是边界。

**递进追问。**

**追问 1 · 为什么不用路由 `meta.roles: ['teacher','admin']` 而用布尔 `requiresTeacher`？** 当前只有教师/管理员能进，布尔够用；多角色细分时数组更清晰。
**追问 2 · 如果 token 过期但 localStorage 仍有 user，会怎样？** 能进页面；第一个接口 401 后由拦截器登出。纯前端占位页不会触发 401，可能一直显示。

**常见误答。** “前端守卫能防止越权。” 不能，前端代码和存储都在用户控制下。
