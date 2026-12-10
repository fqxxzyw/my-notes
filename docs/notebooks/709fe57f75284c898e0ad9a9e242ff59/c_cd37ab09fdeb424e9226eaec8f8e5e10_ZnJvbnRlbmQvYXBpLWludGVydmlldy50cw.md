# frontend/src/api/interview.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/interview.ts`，共 172 行。它封装模拟面试的五个接口：创建会话、同步对话、流式对话、报告、历史列表。其中 `chatStream` 是本文件的核心：它不用 axios，而是用 `fetch` + `ReadableStream` 手工解析 SSE。

前置知识：SSE 协议、`fetch` 流式响应、`TextDecoder({stream:true})`、Promise 回调封装、HTTP POST 与 `EventSource` 的限制。后端对应 `backend/api/v1/interview.py`。

当前调用方是 `views/interview/InterviewSetupView.vue`（创建会话）和 `InterviewChatView.vue`（`chatStream`、`getReport`）。

## 类型层（L3–76）

```ts
// L3-13
export interface StartSessionRequest {
  target_position: string
  resume_review_id?: string | null
}

export interface StartSessionResponse {
  session_id: string
  target_position: string
  status: string
  message: string
}
```

创建会话是同步的：后端要等 LLM 生成开场白才返回 201，所以 `message` 就是开场白。`resume_review_id` 可选，有值时面试官会从简历里提取项目/技能；没有时让学员自述。

```ts
// L19-30
export interface ChatResponse {
  session_id: string
  reply: string
  current_stage: string
  total_turns: number
  is_finished: boolean
  report_summary?: {
    overall_score: number
    strengths: string[]
    improvements: string[]
  }
}
```

同步 `/chat` 和流式 `/chat/stream` 的最终信息一致，只是流式把 `reply` 拆成多个 `token`，最后再用 `done` 给一次完整状态。`is_finished` 为 true 时，前端再调 `getReport` 拉完整报告（维度、建议等），`report_summary` 只是摘要，字段更少。

```ts
// L32-49
export interface ChatDonePayload {
  type: 'done'
  reply: string          // AI 本轮回复全文（generate_response_node 用 ainvoke，token 不流式）
  current_stage: string
  total_turns: number
  is_finished: boolean
  report_summary?: { ... }
}

export interface ChatStreamCallbacks {
  onToken: (chunk: string) => void
  onDone: (payload: ChatDonePayload) => void
  onError: (err: Error) => void
}
```

**注释和实现对不上。** `ChatDonePayload.reply` 的注释写“generate_response_node 用 ainvoke，token 不流式”，但后端 `chat_stream` L595–610 明确在 `on_chat_model_stream` 且 `node === "generate_response"` 时推 `token`。所以实际是流式的；`done.reply` 是完整兜底文本。`InterviewChatView` 的注释也重复了“无 token 事件”的旧说法，但它的 `onToken` 分支实际上会插入气泡。按代码推导，注释是历史遗留，应以服务端事件为准。

`ChatStreamCallbacks` 的三个回调都是同步签名，但 `InterviewChatView` 传的是 `async` 函数；TypeScript 允许返回 Promise 的函数赋给返回 void 的类型，调用方不 `await`，所以回调里的异步错误不会传回 `chatStream`。`chatStream` 返回 `void`，页面为了等待结束，自己包了一层 `new Promise`，在 `onDone/onError` 里 `resolve()`。

## 普通 axios 方法（L78–83、L167–171）

```ts
// L78-83
export const interviewApi = {
  startSession: (data: StartSessionRequest) =>
    client.post<StartSessionResponse>('/interview/sessions', data),

  chat: (sessionId: string, data: ChatRequest) =>
    client.post<ChatResponse>(`/interview/sessions/${sessionId}/chat`, data),
```

这两个走统一 `client`：自动 baseURL、token、30 秒超时、错误提示。`getReport`/`listSessions` 同理：

```ts
// L167-171
getReport: (sessionId: string) =>
  client.get<InterviewReport>(`/interview/sessions/${sessionId}/report`),

listSessions: () =>
  client.get<{ items: SessionListItem[]; total: number }>('/interview/sessions'),
```

`InterviewReport`（L57–67）比 `report_summary` 多了 `dimensions`（每个维度的分数和评语）、`overall_comment`、`recommended_topics`、`next_step_advice`。

## `chatStream`：POST + fetch 读流（L90–165）

### 1. 入口与 baseURL（L90–96）

```ts
// L90-96
chatStream(sessionId: string, message: string, callbacks: ChatStreamCallbacks): void {
  const token = localStorage.getItem('edu-agent-token') || ''
  // 直接请求后端，不经过 Vite proxy（避免 proxy 缓冲 SSE 帧，同 QAChatView）
  const apiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:8000'
  // 标记 done/error 事件是否已分发，用于流结束时的兜底处理
  let doneCalled = false
```

**token 直接读 localStorage。** 不经过 Pinia，也不经过 axios 拦截器；token 不存在时拼成 `Bearer `（空字符串），后端返回 401。

**baseURL 的默认值和 `client.ts` 不同。** `client.ts` 默认是空串 + `/api/v1`（走 Vite 代理）；这里默认 `http://localhost:8000`，再拼 `/api/v1/...`。有 `.env.local` 时两者都指向 `http://localhost:8000`。如果环境变量末尾带 `/`，这里会拼出 `//api/v1`，FastAPI 可能 404；按代码推导，当前 `.env.local` 没有尾斜杠，所以没问题。

**为什么绕过 Vite 代理：** 注释说避免代理缓冲 SSE 帧。开发代理确实可能把小块响应合并或延迟转发，直连后端更稳。代价是必须依赖后端 CORS 放行前端源。

### 2. 事件分发（L97–113）

```ts
// L97-113
const dispatch = (line: string) => {
  if (!line.startsWith('data: ')) return
  try {
    const payload = JSON.parse(line.slice(6))
    if (payload.type === 'token') {
      callbacks.onToken(payload.content)
    } else if (payload.type === 'done') {
      doneCalled = true
      callbacks.onDone(payload as ChatDonePayload)
    } else if (payload.type === 'error') {
      doneCalled = true
      callbacks.onError(new Error(payload.message ?? '流式输出异常'))
    }
  } catch {
    // 忽略心跳、空行等非 JSON 内容
  }
}
```

**只认 `data: `（冒号后一个空格）。** sse-starlette 编码格式是 `data: <json>`，匹配。SSE 的其他字段（`event:`、`id:`、`retry:`）和以 `:` 开头的注释/心跳都被忽略。

**`slice(6)` 去掉 `"data: "` 六个字符。** 如果服务端发的是 `data:{...}`（无空格），这里不会进入函数；如果发的是 `data:  {...}`（两个空格），JSON.parse 仍能容忍前导空格。

**三类事件：**

| 事件 | 负载 | 回调 | 说明 |
|---|---|---|---|
| token | `content` | onToken | 逐字追加 |
| done | 最终状态 + 完整 reply | onDone | 流正常结束 |
| error | `message` | onError | 服务端异常 |

后端没有 `progress/meta`，只有这三种；所以这个文件不需要处理阶段提示。

**`doneCalled` 的作用：** 记录是否已经交付过终态。流关闭后如果它仍为 false，说明既没收到 `done` 也没收到 `error`，属于异常断流，需要补一个 `onError` 让页面解除 loading。这个标记同时防止 `catch` 在已经 `onDone` 之后重复报错。

`JSON.parse` 的 catch 会吞掉所有解析错误，包括“服务端发了非法 JSON”的情况。按代码推导，这类帧会被静默丢弃；如果丢的是 `done`，最后会走兜底 `onError`。

### 3. 发起 fetch 与 HTTP 错误（L115–131）

```ts
// L115-131
fetch(`${apiBase}/api/v1/interview/sessions/${sessionId}/chat/stream`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ message }),
})
  .then(async (resp) => {
    if (!resp.ok || !resp.body) {
      callbacks.onError(new Error(`HTTP ${resp.status}`))
      return
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
```

**POST 而不是 EventSource。** EventSource 只支持 GET，不能带 body 和 `Authorization` 头；面试消息必须放在 body 里，token 必须放头里，所以只能用 fetch 读 SSE。

**非 2xx 一律变成 `onError('HTTP xxx')`。** 401 不会触发全局 axios 拦截器，因此不会清 Pinia、不会跳登录；页面只显示“发送失败”。这是和普通接口不一致的地方。`QAChatView` 在流式请求里单独处理了 401，这里没有。

**`resp.body` 可能为 null。** 某些环境或 204 响应没有 body；`!resp.body` 一起判断，避免 `getReader()` 抛错。

### 4. 读流与分帧（L133–147）

```ts
// L133-147
while (true) {
  const { done, value } = await reader.read()
  if (done) break

  buffer += decoder.decode(value, { stream: true })
  // SSE 每条消息以 "\n\n" 结尾，逐段解析
  const parts = buffer.split('\n\n')
  buffer = parts.pop() ?? ''   // 末尾不完整的部分留到下次

  for (const part of parts) {
    for (const line of part.split('\n')) {
      dispatch(line)
    }
  }
}
```

**`TextDecoder({stream:true})` 解决跨块多字节字符。** UTF-8 的一个汉字可能被拆在两个网络 chunk 里；`stream:true` 会把不完整序列留在 decoder 内部，不产出乱码。

**按 `\n\n` 分事件，末尾不完整的留在 buffer。** 这是 SSE 的标准边界：一个事件以空行结束。`parts.pop()` 取出最后一段（可能还没收完），前面的都完整。

**按 `\n` 再拆行。** 一个事件可能包含多行 `data:`，逐行交给 `dispatch`；当前后端每个事件只有一行数据。

**一个需要实测确认的边界（按代码推导）：** sse-starlette 2.x 的事件分隔符默认是 CRLF（`\r\n`），即线上字节是 `data: {...}\r\n\r\n`。如果确实如此，`split('\n\n')` 找不到连续两个 `\n`，会一直不分割，所有帧都堆在 buffer 里，直到流结束才在 L151–155 一次性 dispatch——功能上不丢数据，但失去逐 token 渲染。若要兼容 CRLF，应改成按 `/\r?\n\r?\n/` 分段。这一点未实际抓包验证；若后端显式把 `sep` 设为 `\n`，则当前写法正确。

### 5. 收尾与兜底（L149–164）

```ts
// L149-164
// 流关闭后处理 buffer 中可能残留的最后一帧
if (buffer.trim()) {
  for (const line of buffer.split('\n')) {
    dispatch(line)
  }
}

// 兜底：若连接关闭时 done/error 均未触发，主动通知前端解除等待
if (!doneCalled) {
  callbacks.onError(new Error('连接已断开，未收到完整响应'))
}
})
.catch((err) => {
  if (!doneCalled) callbacks.onError(err)
})
```

**最后残留帧会补处理。** 如果最后一个 chunk 没有以完整空行结尾，buffer 里还有数据，这里逐行 dispatch。结合上面的 CRLF 问题，这段实际上会成为“全部事件一次性分发”的兜底路径。

**`!doneCalled` 兜底。** 连接正常关闭但没收到终态，或者 fetch 直接 reject（断网、CORS 失败），都会走 `onError`。如果已经 `onDone`，后续 catch 不再重复报错。

**没有 AbortController。** 用户离开页面、切换会话时无法取消请求；reader 会继续读，回调可能写入已卸载组件的状态（Vue 不会崩，但会浪费流量）。页面也没有在 `onUnmounted` 里中断。

**回调不 `await`。** `dispatch` 调用 `callbacks.onToken` 后立即继续读下一块；如果 `onToken` 里有异步渲染（如 `scrollToBottom`），它和读取是并行的，顺序由微任务调度保证，但背压不存在——服务端推得快时，UI 可能落后。

## 执行前 → 命中 → 执行后

| 阶段 | 状态 | 结果 |
|---|---|---|
| 调用 chatStream | sessionId、message、token | 立即返回 void，请求在后台跑 |
| fetch 发送 | POST JSON + Bearer | 401/404/500 → onError('HTTP xxx') |
| 读到 token | `data: {"type":"token"}` | onToken 追加文本 |
| 读到 done | 最终状态 | onDone，doneCalled=true |
| 读到 error | 服务端异常文案 | onError，doneCalled=true |
| 流关闭无终态 | doneCalled=false | onError('连接已断开...') |
| fetch reject | 网络/CORS | 若未终态则 onError |

## 面试题

### 题 1 · 为什么用 POST + fetch 读流，而不是 EventSource？

**面试官问法。** SSE 的标准客户端是 `EventSource`，为什么 `chatStream` 要用 `fetch`？EventSource 有什么限制？如果坚持用 EventSource，token 和消息体怎么传？

**口述答案。** EventSource 只支持 GET，不能发请求体，也不能设置 `Authorization` 请求头。面试消息要放 body，JWT 要放头，所以它不适用。用 query 传 token 会泄露到日志/历史记录，消息放 URL 也受长度限制。`fetch` 可以 POST、带自定义头，并从 `response.body.getReader()` 增量读取，再手工解析 `data:` 行。代价是要自己处理分帧、UTF-8 解码、断流和取消。

**展开推导。**

1. `EventSource(url)` 只接受 URL，method 固定 GET。
2. 它没有 headers 参数；`withCredentials` 只能带 Cookie，带不了 Bearer。
3. 浏览器对 URL 长度有限制，长消息不适合放 query。
4. fetch 的 body 是 `ReadableStream`，配合 `TextDecoder` 可以逐块处理。

| 能力 | EventSource | fetch 读流 |
|---|---|---|
| 方法 | GET | 任意 |
| 请求体 | 无 | 有 |
| Authorization 头 | 不支持 | 支持 |
| 自动重连 | 有 | 自己实现 |
| 分帧解析 | 浏览器代劳 | 手写 |

**递进追问。**

**追问 1 · 自动重连怎么办？** EventSource 内置重连；fetch 方案没有。当前实现断流就 `onError`，由用户重发。若要自动重连，需要记录最后事件 id 并从断点续传，服务端也要支持。

**追问 2 · 为什么不用 axios？** 浏览器 XHR 拿不到增量 `ReadableStream`，且 `client` 的 30 秒超时会掐断长连接。

**常见误答。** “SSE 只能用 EventSource。” 服务端是 SSE 协议，客户端可以用任何能读流的 API。

### 题 2 · 分帧为什么按 `\n\n`？buffer 里残留的半帧怎么处理？

**面试官问法。** `chatStream` 每次读到 chunk 就 `buffer.split('\n\n')`，为什么？`parts.pop()` 为什么把最后一段放回 buffer？流结束时 buffer 还有内容怎么办？如果服务端用 CRLF 会怎样？

**口述答案。** SSE 以空行分隔事件，所以完整事件之间是 `\n\n`。网络 chunk 的边界和事件边界不一定一致，一个事件可能被拆成两次到达，所以最后一段可能不完整，必须留在 buffer 等下一块；前面的段才是完整事件。流结束时如果 buffer 还有内容，说明最后一帧没有以空行结尾，要补一次 dispatch。若服务端用 CRLF（`\r\n\r\n`），`split('\n\n')` 匹配不到，会一直不分割，最后在收尾时一次性处理——数据不丢，但实时性没了；正确写法是按 `/\r?\n\r?\n/` 分。

**展开推导。**

1. 一个 SSE 事件形如 `data: {...}\n\n`。
2. TCP/HTTP 分块不保证按事件边界到达，可能半帧、可能多帧。
3. `split` 后 `pop()` 取出最后一段（可能不完整），剩余部分逐个事件处理。
4. 流结束或 reader done 后，buffer 里若仍有非空内容，需要兜底 dispatch。
5. CRLF 情况下 `\n\n` 不出现，只能等收尾；这是一个按代码推导的潜在实时性缺陷。

| 到达情况 | buffer 处理 | 分发 |
|---|---|---|
| 一个完整帧 | split 后 parts 有一段，pop 回空 | 立即 dispatch |
| 半帧 | parts 只有一段，pop 回 buffer | 不 dispatch |
| 多帧 + 半帧 | 前面的 parts 完整 | 前面的 dispatch，半帧留 buffer |
| 流结束有残留 | 收尾逐行 dispatch | 最后一次 |

**递进追问。**

**追问 1 · 为什么 `dispatch` 只认 `data: `？** 当前后端只用 data 字段；`event:` 和心跳注释不需要交给业务。如果要支持命名事件，需要先读 `event:` 行再分派。

**追问 2 · `JSON.parse` 失败会怎样？** 被 catch 静默忽略。心跳、空行没问题；但如果服务端发了非法 JSON 的 `token`，这段文本会丢失，且不会报错。可以记录日志或在开发环境提示。

**常见误答。** “按 chunk 直接 JSON.parse 就行。” 一个 chunk 可能包含多个事件或半个事件，必须先按 SSE 边界缓冲。

### 题 3 · 流正常关闭但没收到 done，为什么要主动 onError？

**面试官问法。** `doneCalled` 是做什么的？如果服务端进程被杀、连接被中断，但 HTTP 层看起来是正常结束，`chatStream` 怎么让页面知道？为什么 catch 里还要判断 `!doneCalled`？

**口述答案。** `doneCalled` 标记是否已经交付过 `done` 或 `error`。流关闭后如果它还是 false，说明既没收到终态也没收到错误，属于“不完整响应”，要主动 `onError('连接已断开...')`，否则页面会一直停在 loading。catch 里再判断一次，是为了避免 `onDone` 之后又因为回调抛错或收尾异常重复报错。

**展开推导。**

1. 服务端异常时后端会推 `error` 事件，正常情况下 `doneCalled=true`。
2. 进程崩溃/网络断开时可能连 error 帧都发不出，reader 只是 `done`。
3. 没有终态，页面无法区分“还在生成”和“已经断了”。
4. 兜底 `onError` 给页面一个明确的失败信号。

| 结束方式 | doneCalled | 前端收到 |
|---|---|---|
| 正常 done | true | onDone |
| 服务端 error 帧 | true | onError |
| 连接静默断开 | false | 兜底 onError |
| fetch reject | false | catch 的 onError |

**递进追问。**

**追问 1 · 如果 `onDone` 回调本身抛错呢？** 当前 `dispatch` 没有 try/catch 包住回调，异常会冒泡到 `fetch().then` 的 Promise，进入 catch；此时 `doneCalled` 已是 true，catch 不再报错。结果是错误被吞掉，页面可能卡在 onDone 未完成的状态。

**追问 2 · 如何支持取消？** 加 `AbortController`，把 `signal` 传给 fetch；页面卸载时 `abort()`，catch 里识别 `AbortError` 并忽略。当前没有。

**常见误答。** “流关闭就代表成功。” 关闭只代表连接结束，业务终态要靠 `done` 事件确认。
