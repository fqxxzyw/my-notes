# frontend/src/components/layout/AppLayout.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/layout/AppLayout.vue`，共 133 行。它是登录后所有业务页的父布局（`router/index.ts` L14–17）：左侧 `Sidebar`，顶部标题/用户名/退出下拉，中间 `router-view`，顶部还有一条懒加载进度条。

它承担四件事：

1. 布局骨架（`el-container/el-aside/el-header/el-main`）；
2. 路由切换进度条（全局 `beforeEach/afterEach`）；
3. `keep-alive` 缓存 `QAChatView`；
4. `onErrorCaptured` 错误边界 + `routerViewKey` 强制重挂载。

前置知识：Vue Router 全局守卫、`<router-view v-slot>`、`<keep-alive :include>`、`onErrorCaptured`。本文按静态代码推导，未实测错误恢复。

## 布局模板（L1–35）

```vue
<!-- L1-35 -->
<el-container class="app-layout">
  <el-aside width="200px" class="sidebar-aside"><Sidebar /></el-aside>
  <el-container direction="vertical">
    <el-header class="app-header">
      <span class="header-title">EduAgent</span>
      <div class="header-right">
        <span class="username">{{ auth.user?.username ?? auth.user?.userId }}</span>
        <el-dropdown @command="handleCommand">
          <el-button text :icon="ArrowDown" />
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="logout">退出登录</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </el-header>
    <div class="nav-progress-bar" :class="{ active: navigating }" />
    <el-main class="app-main">
      <router-view v-slot="{ Component }" :key="routerViewKey">
        <keep-alive :include="['QAChatView']">
          <component :is="Component" />
        </keep-alive>
      </router-view>
    </el-main>
  </el-container>
</el-container>
```

要点：

- `el-aside width="200px"` 固定宽度；`Sidebar` 自己撑满高度。
- 用户名回退逻辑与 Dashboard 一致，来自 Pinia。
- 下拉只有 `logout` 一个 command；`handleCommand` 只处理这个值，其他值忽略。
- **`:key="routerViewKey"` 放在 `<router-view>` 上**，不是 `<component>` 上；key 变化会让 RouterView 重新挂载。
- `keep-alive :include="['QAChatView']"` 按组件名匹配，`QAChatView.vue` 在 `<script setup>` 下由文件名推断组件名。

## 路由进度条（L47–50、L106–127）

```ts
const navigating = ref(false)
router.beforeEach(() => { navigating.value = true })
router.afterEach(() => { navigating.value = false })
```

```css
.nav-progress-bar { height: 3px; background: transparent; }
.nav-progress-bar.active { background: #e8f0fe; }
.nav-progress-bar.active::after {
  content: ''; width: 40%; background: #1677ff;
  animation: nav-scan 0.9s ease-in-out infinite;
}
```

- 懒加载 chunk 下载期间，`beforeEach` 先置真，顶部出现扫描动画；`afterEach` 置假。
- 守卫注册在组件 `setup` 里，不是模块顶层；每次 `AppLayout` 挂载都会新增一对全局钩子。登录页在布局外，登出再登录会重新挂载，旧钩子仍指向旧组件的 `navigating` ref（已卸载），会形成轻微泄漏/重复执行。
- 没有失败钩子（`router.onError`），chunk 加载失败时 `afterEach` 可能不执行，进度条可能一直 active（按代码推导）。

## keep-alive 与路由缓存（L23–32）

```vue
<keep-alive :include="['QAChatView']">
  <component :is="Component" />
</keep-alive>
```

- 只有 `QAChatView` 被缓存：从 `/qa` 切到别的页面再回来，会话列表和消息保留。
- 其他页面（Dashboard、Exam、Resume、Interview）不缓存，离开即销毁，回来重新挂载、重新请求。
- `include` 匹配组件名；如果构建工具没有推断出 `QAChatView` 这个名字（或以后改成 `defineOptions({name})` 不一致），缓存会失效。
- 注释 L24–26 说 `routerViewKey` 变化时会销毁缓存；严格来说，改变 RouterView 的 key 会强制 RouterView 重挂载，但 `keep-alive` 的缓存是否清空取决于缓存键/实例，代码没有显式清理。此处标注为“按代码推导，未实测”，不要把它当成可靠的清缓存手段。

## 错误边界（L52–65）

```ts
const routerViewKey = ref(0)
let lastRecoveryAt = 0
onErrorCaptured((_err, _instance, _info) => {
  const now = Date.now()
  if (now - lastRecoveryAt > 500) {
    lastRecoveryAt = now
    routerViewKey.value++
  }
  return false
})
```

- `onErrorCaptured` 捕获后代组件渲染/生命周期错误。
- 500ms 冷却防止同一错误循环触发；每次冷却后 `routerViewKey++`，强制 RouterView 重新挂载当前路由。
- `return false` 阻止错误继续向上冒泡到全局 `app.config.errorHandler`（`main.ts` L20–22 仍会记录，但不会继续传播）。
- 它不能恢复业务状态，只是把“白屏/卡死”变成“重新渲染当前页”；如果是数据错误，重挂载后可能再次触发，冷却会限制频率。

## 退出登录（L67–72）

```ts
function handleCommand(cmd: string) {
  if (cmd === 'logout') {
    auth.logout()
    router.push('/login')
  }
}
```

`auth.logout()` 同时清 Pinia 和 localStorage（`stores/auth.ts` L33–38），避免守卫把 `/login` 弹回 `/dashboard`。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 用户已登录；父路由 `/` 加载 `AppLayout`，`navigating=false`、`routerViewKey=0`；子路由组件按需懒加载。

**条件命中 / 参数来源。**

- 点击 `Sidebar` 的 `RouterLink`：路由变化 → `beforeEach` 置 `navigating=true` → 加载 chunk → 渲染子组件 → `afterEach` 置假。
- 进入 `/qa`：`QAChatView` 被 `keep-alive` 缓存；再次进入复用实例。
- 子组件抛错：`onErrorCaptured` 冷却后 `routerViewKey++`，RouterView 重挂载。
- 下拉选“退出登录”：`auth.logout()` + `/login`。

**执行后 UI/请求/异常。** 布局常驻，只有 `el-main` 内容切换；进度条在懒加载期间扫描；错误时短暂重挂载，可能丢失未保存的页面状态（例如表单输入）。布局本身不发业务请求。

## 面试题

### 题 1 · `keep-alive :include="['QAChatView']"` 是怎么匹配到组件的？为什么只有问答页被缓存？

**面试官问法。** `include` 写的是字符串 `QAChatView`，组件文件里没有显式 `name`。Vue 怎么知道匹配哪个组件？如果换成 `UnifiedChatView` 会怎样？

**口述答案。** `<script setup>` 的 SFC 会用文件名推断组件名（Vue 3.2.34+），所以 `QAChatView.vue` 的 `name` 是 `QAChatView`，`include` 能匹配。只有问答页被缓存，是为了保留多会话列表和消息；其他页面希望每次进入都重新拉数据。若把 `UnifiedChatView` 加进去，它的消息也会保留，但当前没有加。

**展开推导。**

1. `keep-alive` 的 `include/exclude` 用组件 `name` 匹配，不是文件路径。
2. `<script setup>` 没有 `name` 选项时，编译器用文件名生成 `__name`；SFC 编译器据此推断。
3. 若用 `defineOptions({ name: 'QA' })` 改了名字，`include` 仍写 `QAChatView` 就会失效。
4. 缓存实例在切走时触发 `deactivated`，回来 `activated`；`onMounted` 不会再次执行，所以 QAChatView 的 `newSession()` 只跑一次。
5. 其他页面不缓存，每次进入都重新 `onMounted` 拉列表/重置状态。

**递进追问。**

**追问 1 · 被缓存页面的定时器会停吗？** 不会自动停；QAChatView 没有定时器。如果有轮询，应在 `deactivated` 里暂停、`activated` 恢复，否则后台继续请求。
**追问 2 · `routerViewKey` 变化会清空 keep-alive 吗？** 它会强制 RouterView 重挂载，但缓存的实例是否被销毁取决于缓存键和 Vue 内部实现；代码没有显式 `clear`，不能保证。按代码推导，不应依赖它清缓存。

**常见误答。** “`include` 写文件路径。” 不是，写组件名。

### 题 2 · `onErrorCaptured` 里为什么要改 key？500ms 冷却解决什么问题？

**面试官问法。** 捕获错误后不直接提示，而是 `routerViewKey++`，为什么？`return false` 有什么作用？如果没有 500ms 冷却会怎样？

**口述答案。** 改 key 让 RouterView 重新挂载当前路由，从“渲染崩溃导致白屏/卡死”中恢复；`return false` 阻止错误继续向上冒泡。没有冷却时，如果错误是确定性的，重挂载会立刻再次抛错，形成无限循环；500ms 限制恢复频率。

**展开推导。**

1. 某些错误来自 DOM 状态异常（注释举例 `el=null`），重挂载能拿到干净 DOM。
2. `routerViewKey` 作为 RouterView 的 key，变化 → 卸载旧 RouterView → 挂载新实例 → 重新渲染当前路由。
3. `onErrorCaptured` 返回 `false` 表示已处理，停止传播；全局 `errorHandler` 仍可能记录（取决于版本/链路）。
4. 冷却用时间戳判断，500ms 内再次错误只记录不重挂载，避免抖动。
5. 恢复是“尽力而为”：业务数据错误会重复出现；用户可能丢失未提交表单。

**递进追问。**

**追问 1 · 为什么不用 `location.reload()`？** 整页刷新会丢失 SPA 状态、重新下载资源；改 key 只重挂当前视图。
**追问 2 · 这个错误边界能捕获异步 Promise 错误吗？** 不能，`onErrorCaptured` 只捕获组件渲染/生命周期/事件同步错误；未处理的 Promise rejection 需要 `window.onunhandledrejection` 或 `app.config.errorHandler`。

**常见误答。** “`onErrorCaptured` 能捕获所有 JS 错误。” 它只覆盖组件树内的同步错误。
