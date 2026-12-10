# frontend/src/components/chat/ChatBubble.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/chat/ChatBubble.vue`，共 78 行。它是聊天消息的通用外壳：头像、气泡、可选的参考来源折叠面板；正文完全通过默认插槽传入，因此同一组件既能放 Markdown，也能放“引导文案 + 按钮”。

使用方：

- `QAChatView`：`<ChatBubble :role="msg.role" :sources="msg.sources"><MarkdownRenderer ... /></ChatBubble>`；
- `UnifiedChatView`：普通回答放 Markdown，引导消息放文案 + `el-button`；
- `InterviewChatView`：只传 `role`，正文为 Markdown。

前置知识：Vue 3 `defineProps` 类型声明、默认插槽、scoped CSS。本文按静态代码推导，未实测。

## props 与插槽（L24–29）

```ts
defineProps<{
  role: 'user' | 'assistant'
  sources?: string[]
}>()
```

- `role` 必填，只允许两个字面量；运行时不会校验（类型声明在编译期被擦除），传错值只会导致样式类不匹配。
- `sources` 可选，只有 assistant 消息会展示（模板 L11 条件 `role === 'assistant' && sources?.length`）。
- **没有 emits**：气泡是纯展示组件，点击、发送等交互由父级插槽内容自己处理。

模板结构：

```vue
<!-- L1-22 -->
<div class="chat-bubble" :class="role">
  <div class="avatar">
    <span v-if="role === 'assistant'">🤖</span>
    <span v-else>👤</span>
  </div>
  <div class="bubble-body">
    <div class="bubble-content"><slot /></div>
    <div v-if="role === 'assistant' && sources?.length" class="sources">
      <el-collapse>
        <el-collapse-item title="参考来源" name="sources">
          <ul><li v-for="(src, i) in sources" :key="i">{{ src }}</li></ul>
        </el-collapse-item>
      </el-collapse>
    </div>
  </div>
</div>
```

`<slot />` 没有命名/作用域参数，父级传什么就渲染什么；来源列表是组件内唯一的结构化数据。

## 布局与样式（L31–78）

- 根节点 `display:flex`，头像 + 气泡体横向排列。
- `.chat-bubble.user { flex-direction: row-reverse; }`：用户消息头像在右、气泡在左。
- `.bubble-body { max-width: 72%; }`：限制气泡宽度，长文本在 `.bubble-content` 内 `word-break: break-word`。
- 用户气泡蓝底白字、右下角小圆角；助手气泡白底灰边、左下角小圆角，形成对话方向感。
- scoped 样式只作用于本组件；插槽内容的样式由父组件/MarkdownRenderer 自己负责（scoped 不会穿透到插槽内容，除非用 `:deep`）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级传入 `role` 和可选的 `sources`；插槽内容已由父级求值。

**条件命中 / 参数来源。**

- `role === 'assistant'`：显示机器人头像；若 `sources` 非空，额外渲染“参考来源”折叠面板。
- 其他值（含 `user`）：显示人像头像，不渲染来源。
- `sources` 为空数组或 undefined：`sources?.length` 为假，不渲染折叠面板。

**执行后 UI/请求/异常。** 只做渲染，不发请求、不写状态、不产生业务异常。`sources` 里的字符串直接作为文本插值，不会被当作 HTML 执行。

## 面试题

### 题 1 · 为什么正文用插槽而不是 `content` prop？

**面试官问法。** 气泡只需要显示一段文字，为什么不设计 `content: string` 然后内部 `<MarkdownRenderer :content="content" />`？插槽方案有什么代价？

**口述答案。** 插槽让气泡不绑定内容形态：QA 页面放 Markdown，统一入口的引导消息放“文案 + 跳转按钮”，面试页也只放 Markdown。如果写死 `content`，引导按钮、来源、未来富媒体都要加 prop 或改组件，耦合会越来越重。代价是父级模板更啰嗦，且气泡无法统一处理内容的解析/清洗。

**展开推导。**

1. 当前 `ChatBubble` 只负责布局和头像，内容渲染责任交给使用方。
2. `UnifiedChatView` L45–59 在同一个插槽里用 `v-if` 切换“引导按钮”和 `MarkdownRenderer`，不需要气泡知道 `guidance` 结构。
3. 若用 `content` prop，引导消息要么把按钮 HTML 塞进字符串（危险），要么再加 `guidance` prop，气泡逐渐变成“消息协议渲染器”。
4. 插槽的代价：每个使用方都要重复写 `<MarkdownRenderer>`；样式由外部控制，气泡无法保证一致的排版。
5. 折中：提供 `content` 便捷 prop + 默认插槽覆盖，兼顾简单场景和扩展。

**递进追问。**

**追问 1 · 插槽内容会受 scoped 样式影响吗？** 不会。父组件编译的插槽内容带父组件 scope id，子组件的 scoped 选择器匹配不到；需要 `:deep()` 或全局样式。
**追问 2 · `role` 类型能在运行时拦住非法值吗？** 不能，`defineProps` 的类型只用于编译期/IDE；运行时传 `'system'` 会走 `v-else` 的人像分支。

**常见误答。** “插槽比 prop 性能差。” 差异可忽略；这里的选择是解耦，不是性能。

### 题 2 · 参考来源为什么只给 assistant 显示？折叠面板的数据从哪来？

**面试官问法。** 模板里来源面板的条件是 `role === 'assistant' && sources?.length`。用户消息即使带了 sources 也不显示，为什么？这些来源字符串是什么格式？直接渲染安全吗？

**口述答案。** 来源是助手回答的检索依据，用户消息没有“引用来源”的语义，所以只在 assistant 显示。数据由父级从 SSE `meta.sources` 或消息对象传入，通常是文档标题/片段/路径字符串；模板用 `{{ src }}` 文本插值，Vue 会转义，不会执行 HTML。

**展开推导。**

1. 后端 QA 的 `meta.sources` 是 `list[str]`（见 `backend/api/v1-qa.py.md`），前端存进 `Message.sources`。
2. `QAChatView` 在流结束后把 `lastSources` 附到 assistant 消息；`ChatBubble` 只负责展示。
3. 条件包含 `role === 'assistant'`，避免用户消息伪造来源。
4. `v-for` 用索引作 key；来源是静态列表，不涉及重排，索引 key 可接受。
5. 若来源是对象（标题 + URL），当前 `string[]` 类型和文本插值都不够，需要扩展类型和链接渲染（并注意 URL 协议校验）。

**递进追问。**

**追问 1 · 为什么用 `el-collapse` 而不是直接列出？** 来源可能较多，折叠避免撑高气泡；默认收起，用户按需查看。
**追问 2 · `sources` 为空字符串数组会怎样？** `length` 为 0，不渲染；单个空字符串会渲染一个空 `<li>`，父级应过滤。

**常见误答。** “来源是后端返回的 HTML，直接 v-html 展示。” 当前是纯文本插值，不存在 v-html。
