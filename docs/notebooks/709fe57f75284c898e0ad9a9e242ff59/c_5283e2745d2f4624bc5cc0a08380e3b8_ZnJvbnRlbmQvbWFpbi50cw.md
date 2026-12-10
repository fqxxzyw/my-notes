# frontend/src/main.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/main.ts`，共 28 行。它是 Vue 应用的启动入口：创建应用、注册 Element Plus 全部图标、设置全局错误处理、按顺序安装 Pinia / Router / Element Plus，最后挂载到 `#app`。

前置知识：`createApp`、插件安装顺序、Vue 的 `app.config.errorHandler`、`onErrorCaptured`、Element Plus 的全局注册与 locale。

## 创建与图标注册（L11–16）

```ts
// L11-16
const app = createApp(App)

// 注册所有 Element Plus 图标
for (const [key, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, component)
}
```

**全局注册全部图标。** `import * as ElementPlusIconsVue` 把整个图标包引入，再逐个 `app.component` 注册。好处是任何模板都能直接写 `<el-icon><User /></el-icon>`，不用在每个页面 import；`LoginView` 就是这样用 `User`、`Lock`。

**代价是包体积和 tree-shaking。** 命名空间导入加上运行时遍历，打包器无法安全地摇掉未使用的图标，所有图标都会进入首屏 chunk。按代码推导，这是本项目首屏体积的一个固定成本；更省的做法是按需 import 或使用 `unplugin-vue-components` 自动导入。当前项目页面数量不多，影响可接受。

**组件名冲突风险。** `app.component(key, component)` 用图标导出名作为全局组件名；如果业务组件同名，后注册的会覆盖或告警。图标名通常是 `User/ArrowDown` 这类，业务组件一般不会重名。

## 全局错误处理（L18–22）

```ts
// L18-22
// 全局错误兜底：防止 Vue 调度器或组件更新过程中的错误以 unhandled rejection 形式
// 崩溃整个应用。具体恢复逻辑由 AppLayout 的 onErrorCaptured 处理。
app.config.errorHandler = (err, _instance, info) => {
  console.error('[EduAgent] Vue error:', info, err)
}
```

**它能捕获什么。** Vue 组件渲染、生命周期钩子、watcher、事件处理函数中同步抛出的错误，都会进这里；参数 `info` 标明错误来源（如 `render function`、`native event handler`）。

**它不能捕获什么。**

- 普通 Promise 的 unhandled rejection（例如没有 catch 的 `fetch`、`async` 函数返回的 Promise）；
- `setTimeout` 回调里的异步错误；
- 路由懒加载 `import()` 失败（发生在导航阶段，不是组件渲染）；
- 子组件里 `onErrorCaptured` 返回 `false` 后停止冒泡的错误。

所以注释里“防止以 unhandled rejection 形式崩溃”并不准确：这个 handler 不是 `window.onunhandledrejection`。要兜住 Promise，需要额外监听 `window.addEventListener('unhandledrejection', ...)`，当前没有。

**它只记录，不恢复。** `console.error` 之后应用继续运行；如果错误导致组件树状态损坏，页面可能卡住。真正的恢复逻辑在 `AppLayout.vue` 的 `onErrorCaptured`：它在 500ms 冷却后递增 `routerViewKey`，强制 `<router-view>` 重新挂载。因为 `onErrorCaptured` 返回 `false`，该子树里的错误不会再冒泡到 `app.config.errorHandler`，所以全局 handler 主要处理布局之外（例如登录页）的错误。

## 插件安装顺序（L24–28）

```ts
// L24-28
app.use(createPinia())
app.use(router)
app.use(ElementPlus, { locale: undefined })

app.mount('#app')
```

**Pinia 必须在 Router 之前。** `router/index.ts` 的 `beforeEach` 第一行就是 `useAuthStore()`；`app.use(router)` 会触发首次导航，如果此时 Pinia 还没安装，`useAuthStore()` 找不到 active pinia，会抛错或拿到未初始化的 store。当前顺序正确。

**Router 在 Element Plus 之前。** 守卫不依赖 Element Plus，顺序影响不大；但页面懒加载的 chunk 要等导航时才加载，此时 Element Plus 已安装，组件能正常解析。

**`locale: undefined`。** Element Plus 的默认 locale 是英文；项目没有 `import zhCn from 'element-plus/es/locale/lang/zh-cn'`，所以分页、日期选择器、空状态等内置文案可能显示英文。按代码推导，`undefined` 会落回默认值，效果等同于不传。若要全中文，应显式传入 `zhCn`。项目自己的按钮/提示文案是中文，只有组件库内置文案受影响。

**挂载点。** `index.html` 里必须有 `<div id="app"></div>`；`App.vue` 只有 `<router-view />`，挂载后由路由决定渲染登录页还是布局。

## 启动时序

| 顺序 | 动作 | 关键副作用 |
|---|---|---|
| 1 | `createApp(App)` | 创建应用实例 |
| 2 | 注册全部图标 | 全局组件表变大 |
| 3 | 设置 errorHandler | 只记录 Vue 错误 |
| 4 | `app.use(createPinia())` | 激活 Pinia，store 可用 |
| 5 | `app.use(router)` | 触发首次导航，守卫读 auth store |
| 6 | `app.use(ElementPlus)` | 注册组件与指令 |
| 7 | `app.mount('#app')` | 渲染 App.vue → router-view |

**首次导航发生在 mount 之前。** `app.use(router)` 就会开始解析当前 URL；守卫可能在 DOM 挂载前执行。守卫里只读 localStorage 和 store，不操作 DOM，所以安全。

## 面试题

### 题 1 · 为什么 `app.use(createPinia())` 必须放在 `app.use(router)` 前面？

**面试官问法。** 如果调换这两行，应用启动会发生什么？路由守卫里不是已经调用了 `useAuthStore()` 吗？`useAuthStore()` 在什么时候需要 active pinia？

**口述答案。** `app.use(router)` 会立即触发首次导航并执行 `beforeEach`，守卫第一行就是 `useAuthStore()`。Pinia 的 store 必须在 `app.use(pinia)` 之后、或在一个已激活 pinia 的组件 setup 中调用；否则会报“getActivePinia was called with no active Pinia”。调换顺序后，守卫在 pinia 安装前执行，首次导航就失败，页面可能白屏或停在初始路由。所以 Pinia 必须先装。

**展开推导。**

1. `createPinia()` 创建实例，`app.use` 把它设为 active pinia 并注入应用。
2. `useAuthStore()` 内部调用 `getActivePinia()`，找不到就抛错。
3. `app.use(router)` 不只是注册插件，还会启动初始导航。
4. 守卫在导航时同步执行，早于 `mount`。

| 顺序 | 首次导航时 pinia | 结果 |
|---|---|---|
| pinia → router | 已激活 | 守卫正常 |
| router → pinia | 未激活 | 守卫抛错 |

**递进追问。**

**追问 1 · 在组件 setup 里调用 store 为什么不需要手动传 pinia？** 组件实例能通过 `inject` 拿到应用级 pinia；`useAuthStore()` 会优先用当前实例的注入，再退回 active pinia。守卫不在组件上下文里，只能靠 active pinia。

**追问 2 · 测试环境怎么处理？** 用 `setActivePinia(createPinia())` 或在挂载测试应用时先 `app.use(pinia)`；直接调用 store 而不初始化会报同样的错。

**常见误答。** “插件顺序无所谓，反正 mount 时才用。” 路由插件安装时就会导航。

### 题 2 · `app.config.errorHandler` 能兜住哪些错误？它能替代 `onErrorCaptured` 吗？

**面试官问法。** 代码注释说“防止错误以 unhandled rejection 形式崩溃应用”。这个 handler 能捕获未 catch 的 Promise 吗？`AppLayout` 里的 `onErrorCaptured` 和它是什么关系？为什么还要单独写一个？

**口述答案。** 不能捕获未 catch 的 Promise，它只处理 Vue 组件渲染、生命周期、watcher、事件处理里的同步错误。`onErrorCaptured` 是组件级的错误边界，能捕获子树错误并决定是否阻止冒泡；`AppLayout` 返回 `false` 后，错误不会再进全局 handler，同时它通过换 key 强制 router-view 重挂载来恢复。全局 handler 只 `console.error`，负责记录，不负责恢复。未处理的 Promise rejection 需要监听 `window` 的 `unhandledrejection`，当前没有。

**展开推导。**

1. Vue 的错误传播链：子组件错误 → 最近的 `onErrorCaptured` → 上层 → `app.config.errorHandler`。
2. 任一 `onErrorCaptured` 返回 `false` 会停止向上传播。
3. `errorHandler` 的 `info` 参数说明错误来源，但不包含 Promise 拒绝。
4. `async` 事件处理函数里抛出的错误会变成 rejected Promise，Vue 不一定能捕获。

| 错误类型 | errorHandler | onErrorCaptured | unhandledrejection |
|---|---|---|---|
| 渲染同步错误 | 能 | 能 | 否 |
| 生命周期同步错误 | 能 | 能 | 否 |
| 未 catch 的 Promise | 否 | 否 | 能（需监听） |
| 懒加载 import 失败 | 否 | 否 | 可能 |

**递进追问。**

**追问 1 · 为什么 `AppLayout` 返回 `false`？** 它已经处理了错误（换 key 重挂载），不想再让全局 handler 重复记录或触发其他逻辑。返回 `false` 阻止冒泡，是有意的边界收敛。

**追问 2 · 全局 handler 里重新 throw 会怎样？** 会变成未捕获异常，可能触发 window error；一般不建议，记录即可。

**常见误答。** “有了全局 errorHandler 就不会白屏。” 它只记录；状态损坏时仍可能白屏，需要错误边界恢复。

### 题 3 · 全局注册所有 Element Plus 图标有什么代价？`locale: undefined` 有什么影响？

**面试官问法。** `for (const [key, component] of Object.entries(ElementPlusIconsVue))` 把所有图标注册成全局组件，打包时能摇树吗？`app.use(ElementPlus, { locale: undefined })` 会让组件显示中文还是英文？

**口述答案。** 不能有效摇树。命名空间导入把整个模块引入，运行时又遍历注册，打包器无法判断哪些图标没用过，通常会全部打进首屏 chunk，增加体积。按需导入或自动导入插件更省。`locale: undefined` 会使用 Element Plus 的默认 locale（英文），项目没有引入 `zh-cn`，所以分页、日期等内置文案可能是英文；要中文需显式传 `zhCn`。

**展开推导。**

1. `import * as X` 引入模块全部导出。
2. `Object.entries` 在运行时遍历，静态分析无法确定使用集合。
3. 全局注册还增加组件解析表的查找成本（影响较小）。
4. Element Plus 的 locale 通过 ConfigProvider 注入，默认英文。

| 方案 | 包体积 | 使用便利性 |
|---|---|---|
| 全量全局注册 | 大 | 模板直接用 |
| 按需 import | 小 | 每个文件引入 |
| 自动导入插件 | 小 | 模板直接用，需配置 |

**递进追问。**

**追问 1 · 图标注册和组件注册有什么区别？** 图标是普通 Vue 组件，全局注册后模板可直接解析；Element Plus 的 `app.use` 注册的是组件库自己的组件和指令，两者互不替代。

**追问 2 · 为什么 `locale: undefined` 不报错？** 插件把配置合并到默认值，`undefined` 等同于不传；不报错，但也不会变成中文。

**常见误答。** “Vite 生产构建会自动摇掉没用的全局图标。” 运行时遍历的注册方式阻止了这种优化。
