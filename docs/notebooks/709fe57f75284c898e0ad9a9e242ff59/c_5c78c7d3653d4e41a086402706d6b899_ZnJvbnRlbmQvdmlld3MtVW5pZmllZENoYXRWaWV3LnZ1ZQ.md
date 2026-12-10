# frontend/src/views/UnifiedChatView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/UnifiedChatView.vue`，共 452 行。路由 `/chat`（`router/index.ts` L28–32），是“统一 AI 助手”入口：用户直接描述需求，后端先做规则拦截和 LLM 路由，再决定走 QA、引导跳转、多 Agent 计划或澄清。

它不经过 `api/qa.ts` 或 `useSSEChat.ts`，而是直接用 `fetch` + `ReadableStream` 消费 SSE，原因写在注释里：绕开 Vite proxy 对 SSE 帧的缓冲。它也不使用 axios，因此**不享受 `client.ts` 的统一 401/错误提示**。

前置知识：Vue 3 `<script setup>`、`fetch` 流式读取、SSE 的 `data:` 行格式、Element Plus 组件。本文按静态代码推导，未在浏览器中实测。

## 模板：三类消息与流式气泡（L1–115）

消息列表有三种渲染形态，优先级由 `v-if` 决定：

```vue
<!-- L25-59 -->
<template v-for="(msg, i) in messages" :key="i">
  <RoutingDecisionCard v-if="msg.routingDecision" ... />
  <PipelinePlanCard v-if="msg.pipelinePlan" ... />
  <ChatBubble v-if="!msg.pipelinePlan" :role="msg.role" :sources="msg.sources">
    <template v-if="msg.guidance">
      <p>{{ msg.guidance.message }}</p>
      <el-button v-if="msg.guidance.action_label"
                 @click="router.push(msg.guidance.action_url)">
        {{ msg.guidance.action_label }} →
      </el-button>
    </template>
    <MarkdownRenderer v-else :content="msg.content" />
  </ChatBubble>
</template>
```

- **路由决策卡片**：只要消息带 `routingDecision` 就显示，位于气泡上方。
- **管道计划卡片**：带 `pipelinePlan` 时只显示卡片，不再显示气泡（`v-if="!msg.pipelinePlan"`）。
- **引导消息**：`guidance` 存在时渲染文案 + 可选跳转按钮，不再走 Markdown。
- 普通回答走 `MarkdownRenderer`。

流式期间单独一段（L63–84）：先按需显示 `streamingRouting`，再显示一个 assistant 气泡；有 token 显示 Markdown，有进度显示“三点 + 阶段文字”，否则只显示三点动画。

输入区（L88–112）在 `isStreaming` 时禁用 textarea 和发送按钮；回车发送、Shift+Enter 换行由 `handleKeydown` 处理（L212–218），并跳过输入法合成态 `e.isComposing`。

## 状态与类型（L131–205）

```ts
// L170-190
const messages = ref<Message[]>([])
const inputText = ref('')
const messagesEl = ref<HTMLElement>()
const sessionId = ref(`unified_${auth.user?.userId ?? 'guest'}`)

const isStreaming = ref(false)
const streamingText = ref('')
const streamingRouting = ref<RoutingDecision | null>(null)
const progressStage = ref('')
const lastAnswerMode = ref('')
const lastConfidence = ref(0)
const lastSources = ref<string[]>([])
```

`Message` 在普通 `role/content/sources` 之外，额外挂 `routingDecision`、`guidance`、`pipelinePlan` 三个可选字段（L161–168）。这样一条消息可以携带“怎么路由来的、要跳去哪、计划是什么”，而不需要另建数组。

**固定 session。** `sessionId` 只由用户 ID 拼成，整个登录期复用同一会话（注释 L173 说“避免 MemorySaver 无限累积”，但复用同一 thread 实际上会让该 thread 的消息持续增长；按代码推导，它避免的是每次刷新生成新 thread，而不是控制单 thread 长度）。刷新页面后前端 `messages` 清空，但后端 checkpoint 仍在，形成“前端无历史、后端有上下文”的不对称。

`lastAnswerMode` 用于底部标签：`rag` → 绿色 `RAG xx%`，`general` → 橙色“通用回答”，`llm_direct` → 灰色“LLM直答”（L192–205）。`lastSources` 只在最终提交消息时附到 `sources`。

## sendMessage：一次完整 SSE 生命周期（L220–364）

### 1. 本地先行状态（L220–237）

```ts
const text = inputText.value.trim()
if (!text || isStreaming.value) return

inputText.value = ''
messages.value.push({ role: 'user', content: text })
await scrollToBottom()

isStreaming.value = true
streamingText.value = ''
streamingRouting.value = null
progressStage.value = ''
lastAnswerMode.value = ''
lastSources.value = []
```

用户消息立刻入列，输入框立刻清空，防止重复发送；随后进入流式态。三个 `pending*` 变量（L235–237）用于暂存“流结束后才固化的消息”。

### 2. 直接请求后端（L240–259）

```ts
const apiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)
  ?? 'http://localhost:8000'
const resp = await fetch(`${apiBase}/api/v1/chat/stream`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${auth.token}`,
  },
  body: JSON.stringify({ session_id: sessionId.value, message: text }),
})
```

- 默认地址是 `http://localhost:8000`，**不带 `/api/v1` 的 baseURL 拼接**，所以路径里手写了 `/api/v1`。
- 请求体只有 `session_id` 和 `message`，没有 `course_id`、`enable_web_search`。
- `401` 分支（L253–258）清 `localStorage` 并跳 `/login`。注意它没有调用 `auth.logout()`：Pinia 里的 `token` 仍非空，路由守卫的 `isLoggedIn` 仍为真，可能把 `/login` 再重定向回 `/dashboard`（按代码推导，与 `client.ts` 的处理不一致）。

### 3. 按行解析 SSE（L261–328）

```ts
buf += decoder.decode(value, { stream: true })
const lines = buf.split('\n')
buf = lines.pop() ?? ''

for (const line of lines) {
  if (!line.startsWith('data:')) continue
  const raw = line.slice(5).trim()
  if (!raw) continue
  try {
    const evt = JSON.parse(raw)
    ...
  } catch {
    // 忽略非 JSON 行
  }
}
```

用 `TextDecoder(..., { stream: true })` 处理跨 chunk 的多字节字符；用 `split('\n')` + 保留最后一行处理半帧。SSE 的帧以空行结束，空行不匹配 `data:` 会被跳过，因此按行解析在这个后端（`sse_starlette` 每条 `data: {...}\n\n`）下可行。

### 4. 六类事件的副作用（L281–323）

| 事件 | 处理 | 是否立即显示 |
|---|---|---|
| `routing_decision` | 组装 `pendingRouting`，同时赋给 `streamingRouting` | 是，流式气泡上方 |
| `progress` | 写 `progressStage` | 是，三点旁文字 |
| `token` | 清空 `progressStage`，累加 `streamingText` | 是，Markdown |
| `guidance` | 暂存 `pendingGuidance` | 否，流结束才入列 |
| `pipeline_plan` | 暂存 `pendingPipelinePlan` | 否，流结束才入列 |
| `meta` | 写 `lastAnswerMode/lastConfidence/lastSources` | 底部标签 |
| `error` | `throw new Error(...)` | 见下方缺陷 |

**错误事件被吞掉。** L321–323 在 `try` 里 `throw`，而 L324 的 `catch {}` 原本是给 `JSON.parse` 用的，会把刚抛出的 `Error` 一并捕获。按代码推导，后端推 `error` 时页面不会弹错、不会走外层 catch，只是流继续/结束，最后没有回答文本，用户看到“什么都没发生”。这是本文件最值得指出的实现缺陷。

### 5. 流结束后的固化（L330–352）

```ts
if (pendingPipelinePlan) {
  messages.value.push({ role: 'assistant', content: '',
    routingDecision: pendingRouting ?? undefined,
    pipelinePlan: pendingPipelinePlan })
} else if (pendingGuidance) {
  messages.value.push({ role: 'assistant',
    content: pendingGuidance.message,
    routingDecision: pendingRouting ?? undefined,
    guidance: pendingGuidance })
} else if (streamingText.value) {
  messages.value.push({ role: 'assistant',
    content: streamingText.value,
    sources: lastSources.value,
    routingDecision: pendingRouting ?? undefined })
}
```

优先级是“计划 > 引导 > 普通文本”。如果后端只推了 `routing_decision` 就结束（例如异常且 error 被吞），这里不会 push 任何 assistant 消息，只留下用户消息。

### 6. 异常与收尾（L354–363）

```ts
} catch (err) {
  ElMessage.error('请求失败，请重试')
  console.error('[UnifiedChat SSE]', err)
} finally {
  isStreaming.value = false
  streamingText.value = ''
  streamingRouting.value = null
  progressStage.value = ''
  await scrollToBottom()
}
```

HTTP 非 2xx、无 body、网络异常会走这里；但 `error` 事件不会（被内层 catch 吞）。`finally` 清空流式临时态，但 `lastAnswerMode/lastConfidence` 保留，用于下一轮前仍显示上一次标签（下一轮开始时才清）。

没有 `AbortController`，组件卸载时请求/读流不会取消；按代码推导，切走页面后仍可能继续写已卸载组件的 ref（Vue 不会报错，但浪费连接）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `messages=[]`、`isStreaming=false`、`sessionId="unified_<userId>"`；未登录到不了本页。

**条件命中 / 参数来源。**

- 点击示例标签：`sendExample(q)` 把 `q` 写进输入框后调 `sendMessage()`，参数来源是 L184–190 的 `exampleQueries`。
- 手动输入回车：`text = inputText.trim()`，空串或正在流式则直接 return。
- 后端返回 `routing_decision`：`agent_type/agent_display/confidence/reason/execution_mode` 来自 SSE 字段，直接喂给 `RoutingDecisionCard` 的同名 props。
- 后端返回 `pipeline_plan`：`title/intro/steps` 来自 SSE，`steps` 每项含 `step/agent_type/label/desc/action_label/action_url/tip`。
- 后端返回 `guidance`：`action_url` 直接交给 `router.push`，是后端可控的跳转路径。

**执行后 UI/请求/异常。** QA 路由下：`progress` 文字 → `token` 逐步渲染 → `meta` 更新底部标签 → 流关闭后整段文本成为一条持久消息。exam/resume/interview 路由下：流结束出现带按钮的引导气泡。multi_agent 下：流结束出现计划卡片，按钮跳 `/resume`、`/interview`。异常：外层 catch 弹“请求失败，请重试”；`error` 事件则静默。

## 面试题

### 题 1 · 为什么用 `fetch` 手写 SSE，而不是 `EventSource`？按行解析可靠吗？

**面试官问法。** 浏览器有 `EventSource`，为什么这里用 `fetch` + `getReader()`？代码按 `\n` 切行，而不是按 SSE 的 `\n\n` 切帧，为什么也能工作？如果 token 里本身带换行会怎样？

**口述答案。** `EventSource` 只支持 GET、不能自定义 `Authorization` 头，而这里需要 POST body 和 Bearer token，所以用 `fetch` 读流。后端每条事件是 `data: <JSON>\n\n`，JSON 本身被序列化成单行，按 `\n` 切行后每个 `data:` 行都能独立解析，空行被跳过，所以可行。token 里的换行在 JSON 字符串里是 `\n` 转义，不会产生真实换行；但如果后端把 JSON 美化输出成多行，这种解析就会碎。

**展开推导。**

1. `EventSource` 的限制：GET-only、不能带自定义 header、自动重连语义不适合一次性对话。
2. `fetch` 可以 POST + `Authorization`，但需要自己处理 `TextDecoder`、缓冲区、半帧。
3. 解析步骤：chunk → 解码 → 拼 buffer → 按 `\n` 切 → 最后一段留到下次 → 对每行判 `data:` → `JSON.parse`。
4. 可靠性依赖“一个事件一行 JSON”。`sse_starlette` 的 `data` 是 `json.dumps(..., ensure_ascii=False)`，中文不会转义成换行，但内容里的 `\n` 会变成 `\\n`，仍是单行。
5. Vite dev proxy 可能缓冲响应，代码因此直连后端默认 `http://localhost:8000`；生产环境要靠 `VITE_API_BASE_URL` 指向可流式的地址。

**递进追问。**

**追问 1 · 为什么不用 `useSSEChat.ts`？** 那个 composable 只覆盖 QA 的 `progress/token/meta/error/done`，没有 `routing_decision/guidance/pipeline_plan`，且同样直连后端；统一入口的事件集不同，所以单独实现。

**追问 2 · 流结束时没有收到 `done` 会怎样？** 本组件根本不处理 `done`，`while` 在连接关闭时自然结束，随后照常固化 `streamingText`。这意味着“连接提前断开但已收到半段 token”也会被当成完整回答提交，没有完整性校验。

**常见误答。** “`EventSource` 也能加 Authorization header。” 标准 `EventSource` 不支持自定义请求头；只能把 token 放 query（有泄露风险）或改用 fetch/第三方库。

### 题 2 · 为什么回答要等流结束才 push 到 `messages`？`error` 事件为什么没提示？

**面试官问法。** 流式期间 `streamingText` 一直累加，但 `messages` 里没有 assistant 消息。为什么不每个 token 都 push？后端推 `{type:"error"}` 时，页面会弹“请求失败”吗？为什么？

**口述答案。** 流式文本放在临时 ref，模板单独渲染流式气泡；结束后一次性固化成一条消息，避免每个 token 触发数组增删和历史消息重复。`error` 事件不会弹提示：代码在 `try` 里 `throw`，但同一个 `try` 的 `catch` 是给 `JSON.parse` 兜底的，把抛出的错误又吞了，外层 catch 收不到。

**展开推导。**

1. 流式气泡是 `v-if="isStreaming"` 的独立节点，数据源 `streamingText`，不进入 `messages`。
2. 固化时按 `pipelinePlan > guidance > streamingText` 三选一，保证一次请求最多产生一条 assistant 消息。
3. `error` 分支 L321–323 抛错；L324 `catch {}` 捕获一切，包括这个错；外层 L354 的 catch 因此不会执行。
4. 结果是：无文本、无提示、`finally` 复位，用户可重发；但如果是长回答中途出错，已收到的半段文本会被正常提交（因为没有错误标记）。
5. 修复方向：在 `catch (e)` 中区分 `SyntaxError` 与业务错误，或把 `error` 分支改成设置一个 `streamError` 标志，循环结束后统一处理。

**递进追问。**

**追问 1 · 固定 `sessionId` 有什么后果？** 同一用户所有对话共享一个后端 thread，上下文会持续累积；前端刷新后不显示历史，但模型仍记得旧内容，可能出现“答非所问”的上下文污染。要分会话应把 session 存进路由或本地列表。

**追问 2 · 401 分支为什么可能跳不回登录页？** 它只删 `localStorage`，没清 Pinia 的 `token`；守卫看 `isLoggedIn` 仍为真，会把 `/login` 重定向到 `/dashboard`。应调用 `auth.logout()`，与 `client.ts` 保持一致。

**常见误答。** “`error` 事件会走外层 catch 弹提示。” 不会，内层空 catch 先截住了。
