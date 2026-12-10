# frontend/src/views/qa/QAChatView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/qa/QAChatView.vue`，共 440 行。路由 `/qa`（`router/index.ts` L34–38），是独立的 RAG 问答页：左侧本地会话列表，右侧聊天区，支持多轮、Web Search 开关、流式输出和回答模式标签。

它和 `UnifiedChatView` 的区别：

- 只对接 QA Agent，事件只有 `progress/token/meta/error`；
- 请求体带 `enable_web_search`；
- 会话列表只存在前端内存，不调用 `/qa/sessions/{id}/history`；
- 仍然用裸 `fetch` 直连后端，绕过 Vite proxy 和 axios 拦截器。

前置知识：Vue 3 响应式引用、`uuid`、SSE、Element Plus。本文按静态代码推导，未实测。

## 会话模型（L113–189）

```ts
// L113-123
interface Message { role: 'user' | 'assistant'; content: string; sources?: string[] }
interface Session { id: string; name: string; messages: Message[] }
```

```ts
// L166-189
function newSession() {
  const id = `student_session_${uuidv4()}`
  const session: Session = { id, name: `会话 ${sessions.value.length + 1}`, messages: [] }
  sessions.value.unshift(session)
  switchSession(id)
}

function switchSession(id: string) {
  if (isStreaming.value) return
  currentSessionId.value = id
  const s = sessions.value.find(s => s.id === id)
  messages.value = s ? s.messages : []
  scrollToBottom()
}

function deleteSession(id: string) {
  const idx = sessions.value.findIndex(s => s.id === id)
  if (idx === -1) return
  sessions.value.splice(idx, 1)
  if (currentSessionId.value === id) {
    sessions.value.length > 0 ? switchSession(sessions.value[0].id) : newSession()
  }
}
```

关键设计：`messages.value` 直接引用 `session.messages`（L177–178 注释也说明），后续只操作 `messages.value`，不重复 push 到 session。`switchSession` 在流式期间直接 return，防止切换后 token 写进别的会话。

**删除没有流式保护。** `deleteSession` 不判断 `isStreaming`；按代码推导，流式期间删除当前会话会先把 session 从数组移除，再调 `switchSession`，而它因流式直接 return，`currentSessionId` 仍指向已删除的 id，后续 token 继续写入已经脱离列表的数组。这是一个状态一致性缺陷。

会话名在首条用户消息后改成前 20 字（L218–220）：

```ts
messages.value.push(userMsg)
if (session && session.messages.filter(m => m.role === 'user').length === 1) {
  session.name = text.slice(0, 20) + (text.length > 20 ? '…' : '')
}
```

因为 `messages.value` 与 `session.messages` 是同一数组，push 后条件才成立，所以只在第一轮改名。

## 发送与 SSE 处理（L204–312）

### 1. 请求前（L204–243）

```ts
const text = inputText.value.trim()
if (!text || isStreaming.value) return
if (!currentSessionId.value) newSession()

inputText.value = ''
const session = sessions.value.find(s => s.id === currentSessionId.value)
messages.value.push({ role: 'user', content: text })
...
isStreaming.value = true
...
const resp = await fetch(`${API_BASE}/api/v1/qa/chat/stream`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json',
             'Authorization': `Bearer ${auth.token}` },
  body: JSON.stringify({
    session_id: currentSessionId.value,
    message: text,
    enable_web_search: webSearchEnabled.value,
  }),
})
```

`API_BASE` 在 L104 定义：`import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000'`，同样手拼 `/api/v1`。

### 2. 401 与 HTTP 错误（L246–254）

```ts
if (resp.status === 401) {
  localStorage.removeItem('edu-agent-token')
  localStorage.removeItem('edu-agent-user')
  router.push('/login')
  return
}
if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`)
```

和统一入口相同的问题：只清 localStorage，不清 Pinia，守卫可能把 `/login` 重定向回 `/dashboard`。并且 `return` 发生在 `finally` 之前？不会——`return` 在 `try` 内，`finally` 仍会执行，`isStreaming` 会复位。

### 3. 事件分支（L268–290）

```ts
if (evt.type === 'progress' && evt.stage) {
  progressStage.value = evt.stage
} else if (evt.type === 'token' && evt.content) {
  progressStage.value = ''
  streamingText.value += evt.content
  await scrollToBottom()
} else if (evt.type === 'meta') {
  lastAnswerMode.value = evt.answer_mode ?? ''
  lastConfidence.value = Math.round((evt.confidence ?? 0) * 100)
  lastSources.value = evt.sources ?? []
} else if (evt.type === 'error') {
  throw new Error(evt.message ?? 'SSE error')
}
```

- `progress` 来自后端节点开始（分类、HyDE、检索等），显示在三点动画旁。
- 第一个 `token` 到达即清空进度文字，之后只渲染 Markdown。
- `meta` 是流结束前的一次性汇总：回答模式、置信度、来源。
- `error` 分支同样被 L287 的空 `catch` 吞掉（它原本只该忽略非 JSON 行），所以后端错误事件不会弹提示。

### 4. 流结束固化（L293–301）

```ts
if (streamingText.value) {
  messages.value.push({
    role: 'assistant',
    content: streamingText.value,
    sources: lastSources.value,
  })
}
```

只有有文本才入列。若后端只推 `progress/meta` 没有 token（异常、空回答），用户消息留下、没有回答，也没有错误提示。`done` 事件没有显式处理，连接关闭即结束。

### 5. 收尾（L303–311）

```ts
} catch (err) {
  ElMessage.error('请求失败，请重试')
  console.error('[QA SSE]', err)
} finally {
  isStreaming.value = false
  streamingText.value = ''
  progressStage.value = ''
  await scrollToBottom()
}
```

HTTP/网络异常走这里；SSE `error` 不走这里。`lastAnswerMode/lastSources` 不清理，下一轮开始才清（L228–229）。

## 回答模式标签（L146–162）

```ts
const answerModeTagType = computed(() => {
  switch (lastAnswerMode.value) {
    case 'rag':           return 'success'
    case 'web_augmented': return 'primary'
    case 'general':       return 'warning'
    default:              return 'info'
  }
})
const answerModeLabel = computed(() => {
  switch (lastAnswerMode.value) {
    case 'rag':           return `RAG ${lastConfidence.value}%`
    case 'web_augmented': return `🌐 Web增强`
    case 'general':       return '通用回答'
    default:              return 'LLM直答'
  }
})
```

标签显示在输入框上方，是“上一轮”的元信息，不是本轮实时状态。`webSearchEnabled` 默认 `true`（L143），开关只影响下一次请求；流式期间被禁用。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `onMounted` 调 `newSession()`（L321–323），生成 `student_session_<uuid>` 并设为当前会话；`messages` 为空数组的引用；`webSearchEnabled=true`。

**条件命中 / 参数来源。**

- 点“+”：`newSession`，会话名 `会话 N`，`N` 取当前数组长度 + 1（删除后会重名，按代码推导）。
- 点会话项：`switchSession(s.id)`；流式期间被忽略。
- 点删除：`@click.stop` 阻止冒泡到会话项，删除后若删的是当前项则切到第一个或新建。
- 发送：`session_id` 取 `currentSessionId`，`message` 取输入框 trim，`enable_web_search` 取开关。
- 后端 `meta`：`answer_mode` 决定标签文案/颜色，`confidence` 乘 100 取整，`sources` 附到回答气泡。

**执行后 UI/请求/异常。** 正常：用户气泡 → 三点/进度 → 逐字 Markdown → 标签和“参考来源”折叠。异常：HTTP 错误弹“请求失败，请重试”；SSE 错误静默；401 尝试跳登录但可能被守卫弹回。会话和消息不会持久化，刷新即丢。

## 面试题

### 题 1 · 会话列表为什么只放前端内存？和 `/qa/sessions/{id}/history` 是什么关系？

**面试官问法。** 页面左侧有多个会话，但刷新就没了，后端明明有历史接口。为什么不用？`messages.value = s.messages` 这种引用赋值有什么好处和风险？

**口述答案。** 当前实现是纯前端会话：数组只在内存，刷新即丢；后端历史接口 `GET /qa/sessions/{id}/history` 存在，但本页没有调用。引用赋值让 `messages` 和 `session.messages` 指向同一数组，push 一次两边都可见，避免双写；风险是删除会话或替换引用时容易产生孤儿数组，尤其流式期间删除。

**展开推导。**

1. `newSession` 把 `{id, name, messages: []}` unshift 进 `sessions`，再切过去；没有请求后端建会话。
2. `switchSession` 把 `messages.value` 指向目标 session 的数组；模板遍历 `messages`。
3. 发送时 `messages.value.push(userMsg)` 等价于改 `session.messages`，所以改名条件用 `session.messages` 能立刻看到新消息。
4. 后端 `/qa/sessions/{id}/history` 能按 `thread_id` 还原 checkpoint 消息和摘要（见 `backend/api/v1-qa.py.md`），但前端没用；若接入，应在 `switchSession` 时拉历史并填充 `session.messages`。
5. 删除无流式保护：删当前会话 → `switchSession` 因 `isStreaming` 提前 return → 当前 id 指向已删除项，token 继续写入孤儿数组。

**递进追问。**

**追问 1 · 为什么 `switchSession` 在流式期间直接 return？** 防止用户切走后，正在返回的 token 写进新会话的 `messages`。但仅拦截切换不够，删除路径绕过了它。

**追问 2 · 刷新后后端还记得这轮对话吗？** 会。`session_id` 是 `student_session_<uuid>`，刷新后前端生成新 uuid，旧 thread 仍留在 checkpointer；前端看不到，模型也不会再被这个新会话带上旧上下文。要连续对话需把 session id 持久化（路由 query 或 localStorage）。

**常见误答。** “会话列表是后端返回的。” 不是，当前完全由前端 `sessions` 数组维护。

### 题 2 · SSE 的 `progress/token/meta/error` 分别怎么驱动 UI？`error` 为什么不弹提示？

**面试官问法。** 后端会推四类事件，前端分别做了什么？为什么 `error` 分支写了 `throw`，页面却可能没有任何错误提示？如果第一个 token 一直不来，界面显示什么？

**口述答案。** `progress` 写进度文字，`token` 清进度并累加 Markdown，`meta` 更新回答模式/置信度/来源，`error` 本应抛错。但 `throw` 位于解析用的 `try` 内，紧跟的空 `catch` 把它吞了，外层 catch 收不到，所以不弹提示。首个 token 前显示三点动画；有 `progress` 时显示三点加阶段文字。

**展开推导。**

1. 模板流式气泡：`streamingText` 有值 → Markdown；否则 `progressStage` 有值 → 进度；否则纯三点（L42–53）。
2. `progress` 的 `stage` 来自后端 `_PROGRESS_LABELS`，例如“理解问题中”“召回相关文档”。
3. `token` 一到就 `progressStage=''`，避免进度文字和正文并存。
4. `meta` 在生成节点结束后一次性推送，更新底部标签和来源；此时正文可能已结束。
5. `error` 抛出的 Error 被 L287 `catch (parseErr) {}` 捕获，循环继续；流关闭后 `streamingText` 可能为空，不 push 回答，用户只看到自己的问题。
6. 正确做法：`catch (e) { if (!(e instanceof SyntaxError)) throw e }`，或把业务错误标记到独立变量，在循环外处理。

**递进追问。**

**追问 1 · 为什么 `meta` 里的 confidence 要乘 100？** 后端给 0–1 的小数，标签显示百分比；`Math.round` 取整，`0.856` 显示 86%。

**追问 2 · 流式期间用户能切会话吗？** 不能，`switchSession` 有 `isStreaming` 拦截；但删除按钮没有拦截，存在孤儿数组问题。

**常见误答。** “`error` 事件会被 axios 拦截器统一处理。” 本页用裸 `fetch`，不经过 axios；拦截器完全不会参与。
