# frontend/src/views/interview/InterviewChatView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/interview/InterviewChatView.vue`，共 304 行。路由 `/interview/:sessionId`（`router/index.ts` L67–71），既是面试进行中的聊天页，也是面试结束后的报告页。

它有三种视觉状态：

1. 面试进行中：顶部阶段进度条 + 聊天气泡 + 输入区；
2. 面试结束且报告已取到：顶部进度条 + 报告卡片；
3. 面试结束但报告未取到：仍显示聊天区，输入被 `isFinished` 禁用（按代码推导，用户会卡住）。

数据通道是 `interviewApi.chatStream()`（`api/interview.ts` L90–165），底层 `fetch` + `ReadableStream`，事件只有 `token/done/error`。本文按静态代码推导，未实测面试流程。

## 模板三块（L1–140）

```vue
<!-- L3-6 -->
<el-card><StageProgressBar :current="currentStage" /></el-card>

<!-- L8-79 报告 -->
<template v-if="isFinished && report">
  ... report.overall_score / strengths / improvements / dimensions ...
</template>

<!-- L81-138 聊天 -->
<template v-else>
  <ChatBubble v-for="(msg, i) in messages" :role="msg.role">
    <MarkdownRenderer :content="msg.content" />
  </ChatBubble>
  <ChatBubble v-if="loading && !streamingReply" role="assistant">
    <span>思考中...</span>
  </ChatBubble>
  <el-input @keydown.ctrl.enter="sendMessage" :disabled="loading || isFinished" />
</template>
```

- 阶段条始终显示；`currentStage` 初值 `warmup`，收到 `done` 后更新。
- “思考中”气泡只在 `loading && !streamingReply` 时显示；第一个 token 到来后 `streamingReply=true`，改为显示正在累加的正式气泡，避免双气泡。
- 输入框用 **Ctrl+Enter** 发送（不是 Enter）；发送、结束按钮都在 `loading || isFinished` 时禁用。
- 结束按钮不是取消请求，而是把输入设为“结束面试”再发一条消息（L240–243）。

## 发送：回调式流 + Promise 包装（L171–238）

```ts
async function sendMessage() {
  const text = inputText.value.trim()
  if (!text || loading.value) return

  messages.value.push({ role: 'user', content: text })
  inputText.value = ''
  loading.value = true
  await scrollToBottom()

  let streamBubbleIndex = -1   // -1 表示尚未插入 assistant 气泡

  return new Promise<void>((resolve) => {
    interviewApi.chatStream(sessionId, text, {
      onToken: async (chunk) => {
        if (streamBubbleIndex === -1) {
          messages.value.push({ role: 'assistant', content: '' })
          streamBubbleIndex = messages.value.length - 1
          streamingReply.value = true
        }
        messages.value[streamBubbleIndex].content += chunk
        await scrollToBottom()
      },
      onDone: async (meta) => { ... resolve() },
      onError: async (_err) => { ... resolve() },
    })
  })
}
```

设计要点：

1. **惰性插入气泡。** 不在发送时预插入 assistant 气泡，等第一个 `token` 或 `done.reply` 到达才插入，避免“思考中”条件气泡与空正式气泡同时出现。
2. **`streamBubbleIndex` 闭包变量。** 一次 `sendMessage` 内共享，`-1` 表示还没插入；插入后记录索引，后续 token 累加到同一条。
3. **Promise 包装。** `chatStream` 本身不返回 Promise，组件用一个 `new Promise` 把回调生命周期挂住，`onDone/onError` 调 `resolve()`；`sendMessage` 的调用方可以 `await`。但 `onToken` 是 async，调用方并未 await，token 顺序由事件循环/流读取顺序保证。
4. **`loading` 与 `streamingReply` 分离。** `loading` 表示整个请求在途，`streamingReply` 表示已开始出字；模板据此在“思考中”和流式气泡之间切换。

### onDone（L196–224）

```ts
onDone: async (meta) => {
  streamingReply.value = false
  currentStage.value = meta.current_stage
  totalTurns.value = meta.total_turns

  if (streamBubbleIndex === -1) {
    if (meta.reply) {
      messages.value.push({ role: 'assistant', content: meta.reply })
      streamBubbleIndex = messages.value.length - 1
    }
  } else if (!messages.value[streamBubbleIndex]?.content && meta.reply) {
    messages.value[streamBubbleIndex].content = meta.reply
  }

  const replyContent = messages.value[streamBubbleIndex]?.content ?? ''

  if (meta.is_finished) {
    isFinished.value = true
    await fetchReport()
  }

  loading.value = false
  await scrollToBottom()
  resolve()
}
```

- `done` 是“最终状态包”：阶段、轮数、是否结束、完整 `reply`。
- 如果没有 token（`generate_response` 按代码注释用 `ainvoke` 不流式，或走了 `generate_report`），用 `meta.reply` 建气泡；`reply` 也为空则不建。
- 若已有气泡但内容为空，用 `reply` 填充。
- `is_finished` 为真时置 `isFinished` 并请求报告；**不检查报告是否真的取到**。
- 注意 `replyContent` 计算后未使用，是遗留变量（L214）。

### onError（L225–235）

```ts
onError: async (_err) => {
  streamingReply.value = false
  if (streamBubbleIndex !== -1 && !messages.value[streamBubbleIndex]?.content) {
    messages.value.splice(streamBubbleIndex, 1)
  }
  ElMessage.error('发送失败，请重试')
  loading.value = false
  await scrollToBottom()
  resolve()
}
```

- 空流式气泡移除，避免残留。
- 错误文案固定；`_err` 未展示给用户。
- `resolve()` 防止外层 Promise 永远挂起。

## 报告获取与初始化（L245–278）

```ts
async function fetchReport() {
  try {
    const res = await client.get(`/interview/sessions/${sessionId}/report`, {
      validateStatus: (s: number) => s < 500,
    })
    if (res.status === 200) report.value = res.data
  } catch { /* ignore */ }
}
```

```ts
onMounted(async () => {
  const openingMessage = (history.state as any)?.openingMessage
  if (openingMessage) {
    messages.value.push({ role: 'assistant', content: openingMessage })
  }

  const res = await client.get(`/interview/sessions/${sessionId}/report`, {
    validateStatus: (s: number) => s < 500,
  })
  if (res.status === 200 && res.data?.overall_score) {
    isFinished.value = true
    report.value = res.data
    currentStage.value = 'finished'
  }
})
```

- `validateStatus: s => s < 500`：把 4xx 当正常响应，不进入 axios 的 reject 分支，也不触发拦截器弹错。后端未结束时返回 **400**“面试尚未结束”，前端只看 `status === 200`，静默忽略。
- 挂载时如果已有报告（`overall_score` 为真），直接进入报告态并把阶段设为 `finished`。
- 开场白来自 `history.state`（见 Setup 篇），刷新时若 state 丢失则只剩空白聊天区。
- `fetchReport` 只在 `done` 里调用一次；如果后端状态尚未落库（仍返回 400），`report` 保持 `null`，没有重试。此时 `isFinished=true`，报告分支不成立，聊天分支被 `isFinished` 禁用输入，用户卡住，只能刷新（按代码推导）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `messages` 可能含 `history.state.openingMessage`；`currentStage='warmup'`、`totalTurns=0`、`isFinished=false`、`report=null`、`loading=false`。`sessionId` 在 setup 时从 `route.params` 取一次。

**条件命中 / 参数来源。**

- 用户在输入框 Ctrl+Enter：`text` 来自输入框；`sessionId` 来自路由；POST `/interview/sessions/{id}/chat/stream`，body `{message}`。
- `token`：插入/累加 assistant 气泡，`streamingReply=true`。
- `done`：更新阶段/轮数；`is_finished` → 置结束并 GET 报告；`reply` 兜底无 token 场景。
- `error`（SSE 或 HTTP）：`onError` 移除空气泡、提示、复位。
- 点“结束面试”：写入“结束面试”并发送，由后端图判断进入 closing/finished。
- 挂载时报告 200：直接展示报告；400/404：忽略，保持聊天态。

**执行后 UI/请求/异常。** 正常一轮：用户气泡 → “思考中” → 流式 Markdown → 轮数更新。结束轮：`isFinished=true`，若报告 200 则切换到报告卡片（总分、优势、待提升、建议方向、维度评分）；若报告失败则卡在禁用输入的聊天态。异常：固定提示“发送失败，请重试”，用户输入已清空，需要重打。

## 面试题

### 题 1 · 为什么用 `new Promise` 包住回调式 SSE？`onToken` 是 async 会不会乱序？

**面试官问法。** `chatStream` 接收三个回调，不返回 Promise；组件却 `return new Promise(...)`。这样做解决了什么？`onToken` 标了 async 但调用方没 await，token 会乱序吗？

**口述答案。** Promise 包一层是为了让 `sendMessage` 有明确的“本轮结束”信号，调用方可以 `await`，也方便未来串联逻辑；`resolve` 放在 `onDone/onError`。`onToken` 的 async 只是因为它内部 `await scrollToBottom()`；token 的到达顺序由流读取循环同步调用决定，`dispatch` 不会并发调用下一个 token，所以内容累加顺序仍是对的。

**展开推导。**

1. `api/interview.ts` 的 `chatStream` 里，`reader.read()` 循环逐帧 `dispatch`；`dispatch` 对 `token` 同步调用 `callbacks.onToken(payload.content)`。
2. `onToken` 返回 Promise，但 `dispatch` 不 await；它继续处理下一行。由于 JS 单线程，`content += chunk` 在每次调用开始就同步执行，滚动是之后 await 的副作用，所以字符串顺序不变。
3. `new Promise` 的 executor 同步执行 `chatStream` 调用；回调稍后异步触发。
4. `onDone/onError` 都 `resolve()`，保证无论成功失败 `sendMessage` 都会结束；若忘记 resolve，`await sendMessage()` 永远不返回。
5. 更现代的写法是让 `chatStream` 自己返回 Promise 或 async generator，组件直接 `for await`。

**递进追问。**

**追问 1 · 为什么不在发送时先 push 一个空 assistant 气泡？** 会和模板里的“思考中”条件气泡同时出现（两个 assistant 气泡）；惰性插入保证任意时刻只有一个正在生成的气泡。
**追问 2 · 如果 `done.reply` 和已收 token 不一致怎么办？** 当前只在已有气泡为空时用 `reply` 填充；若已有内容则忽略 `reply`，以流式 token 为准。后端注释说 `reply` 是“漏 token 的兜底”，但当前逻辑不会覆盖已有内容。

**常见误答。** “async 回调会并发执行导致 token 乱序。” 字符串拼接在同步阶段完成，顺序由事件派发顺序决定，不会乱。

### 题 2 · 面试结束后报告为什么可能显示不出来？`validateStatus` 与 `isFinished` 的配合有什么问题？

**面试官问法。** `done` 里看到 `is_finished` 就置 `isFinished=true` 并请求报告，但报告接口在会话未落库时会返回 400。页面会怎样？`validateStatus: s => s < 500` 在这里起什么作用？怎么修？

**口述答案。** `validateStatus` 让 400 不抛异常，`fetchReport` 只处理 200，其他状态静默忽略；`isFinished` 已经是 true，模板的报告分支要求 `isFinished && report`，报告为 null 就不显示，转而显示聊天区，但输入又被 `isFinished` 禁用，用户卡住。修复是报告失败时重试/轮询，或只在报告成功后再置 `isFinished`，或提供“重新加载报告”按钮。

**展开推导。**

1. 后端 `GET /interview/sessions/{id}/report` 在 `status != finished` 时返回 400（`backend/api/v1/interview.py` L409–412）。
2. `done` 事件的 `is_finished` 来自图状态；数据库 `interview_sessions.status` 的更新可能与 SSE 推送存在先后（按代码推导，取决于保存节点顺序）。
3. 若 GET 赶在落库前，400 → 被 `validateStatus` 放行 → `res.status !== 200` → `report` 不赋值，catch 也不会触发。
4. `isFinished=true` 使聊天输入禁用，报告分支因 `report=null` 不成立 → 第三种“卡住”状态。
5. 修复方案：`fetchReport` 对 400 做有限重试（例如 1s/2s）；或 `isFinished` 只在报告成功后置真；或报告区显示加载中并轮询。

**递进追问。**

**追问 1 · 为什么挂载时判断 `res.data?.overall_score` 而不是只看 200？** 防止报告对象存在但还没分数（0/空）时误判结束；代价是 0 分会被当成未结束（极少见）。
**追问 2 · 刷新后还能继续面试吗？** 能，`sessionId` 在 URL 里，后端 checkpoint 恢复上下文；但开场白依赖 `history.state`，刷新后可能丢失，界面只剩后续消息。
**追问 3 · 路由参数变化会重新初始化吗？** `sessionId` 是 setup 时取的常量，没有 `watch`；如果在同一组件实例内切换到另一个 `/interview/:id`，仍会请求旧 id。当前入口都会重新挂载，所以按代码推导暂不触发。

**常见误答。** “`validateStatus` 会让 400 走 catch。” 不会，它把 400 变成 resolved 响应；只有 >=500 才 reject。
