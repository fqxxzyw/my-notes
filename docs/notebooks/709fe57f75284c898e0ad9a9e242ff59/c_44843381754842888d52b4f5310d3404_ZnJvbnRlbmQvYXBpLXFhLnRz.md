# frontend/src/api/qa.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/qa.ts`，共 31 行。它只封装两个同步接口：

- `POST /api/v1/qa/chat`：跑完整张 QA 图后一次性返回；
- `GET /api/v1/qa/sessions/{sessionId}/history`：读摘要和 checkpoint 历史。

对话真正的流式接口 `POST /qa/chat/stream` 不在这个文件里，而是由 `views/qa/QAChatView.vue` 用裸 `fetch` 手写；`composables/useSSEChat.ts` 也实现了一份，但当前没有被任何页面引用。

前置知识：axios 泛型、SSE、LangGraph checkpointer。后端对应 `backend/api/v1/qa.py`。

## 请求/响应类型（L3–23）

```ts
// L3-16
export interface ChatRequest {
  session_id: string
  course_id?: string | null
  message: string
}

export interface ChatResponse {
  session_id: string
  answer: string
  answer_mode: 'rag' | 'llm_direct'
  confidence: number
  sources: string[]
  fallback_used: boolean
}
```

**`session_id` 由前端生成。** 后端没有“创建 QA 会话”的接口，会话 id 只是 checkpointer 的 thread 维度；`QAChatView` 用 `student_session_<uuid>` 拼出来。传空串或重复 id 会导致不同用户/不同页面共享同一段历史，所以调用方必须保证唯一。

**`answer_mode` 的类型比后端窄。** 前端写死 `'rag' | 'llm_direct'`，但后端 `qa.py` 的同步响应可以返回 `rag/web_augmented/llm_direct/general`，SSE 的 `meta` 也可能给 `general`。按代码推导，TypeScript 不会报错（后端数据运行时进来），但前端的 `switch`/映射如果只覆盖两种，遇到另外两种会走到默认分支。类型应放宽为四个字面量或 `string`。

**`sources` 是字符串数组。** 后端从 Milvus 召回后组装；直答时一般为空数组。`confidence` 在生成节点没产出 `structured_output` 时是 0.0，不代表请求失败。

```ts
// L18-23
export interface HistoryResponse {
  session_id: string
  messages: Array<{ role: string; content: string; created_at: string }>
  summary: string | null
  total_turns: number
}
```

`created_at` 在后端当前实现里固定为空字符串（`v1-qa.py.md` 已说明），前端不能拿它排序或显示时间。`role` 用 `string` 而不是联合类型，渲染时要自己兜底未知角色。

## 两个方法（L25–31）

```ts
// L25-31
export const qaApi = {
  chat: (data: ChatRequest) =>
    client.post<ChatResponse>('/qa/chat', data),

  getHistory: (sessionId: string) =>
    client.get<HistoryResponse>(`/qa/sessions/${sessionId}/history`),
}
```

**执行前：** `client` 会拼上 `http://localhost:8000/api/v1`（有环境变量时）或相对 `/api/v1`（走 Vite 代理）；请求拦截器注入 JWT。
**条件命中：** `chat` 一定走 POST JSON；`getHistory` 是 GET，`sessionId` 直接拼进路径，没有 `encodeURIComponent`。UUID 只含安全字符，目前没问题；若 id 来自用户输入，需要编码。
**执行后：** 返回 `AxiosResponse<T>`，调用方解构 `data`。401 由全局拦截器清状态并跳登录；4xx/5xx 由全局拦截器弹提示后 reject。

### 同步 chat 的超时风险

`client.ts` 统一 30 秒超时。同步 `/qa/chat` 要完整跑 `classify_query → 检索/联网 → 生成`，开启 Web Search 或模型较慢时可能超过 30 秒。按代码推导，超时后 axios reject，`error.response` 为空，全局拦截器不提示；调用方只看到失败。真正需要长等待的场景应使用 SSE 接口，它不受 axios 超时约束。

### 历史接口的容错

后端对摘要查询和 checkpoint 读取都做了 try/except：失败时返回 200 + 空数据，而不是 5xx。所以前端拿到 `messages: []`、`summary: null` 时，既可能是“新会话”，也可能是“读取失败”；仅凭响应无法区分。前端文案应写成“暂无历史”，不要断言“从未聊过”。

## 和流式实现的关系

`QAChatView` 没有调用 `qaApi.chat`，而是直接：

```ts
const resp = await fetch(`${API_BASE}/api/v1/qa/chat/stream`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
  body: JSON.stringify({ session_id, message, enable_web_search }),
})
```

它解析 `progress/token/meta/error` 四类事件，`meta` 里更新回答模式、置信度和来源。也就是说：`qa.ts` 只覆盖“非流式 + 历史”，流式契约没有集中到这个 API 层，类型和错误处理都散落在页面里。`useSSEChat.ts` 是另一种抽象尝试，但类型里没有 `progress`，且未被使用。

## 执行前 → 命中 → 执行后

| 调用 | 请求 | 成功结果 | 失败 |
|---|---|---|---|
| `chat` | POST `/qa/chat` | 完整 `ChatResponse` | 500 `{code,message}` 字典；30 秒超时静默 |
| `getHistory` | GET `/qa/sessions/{id}/history` | 消息 + 摘要 + 轮数 | 后端多数异常被吞，返回空历史 |

## 面试题

### 题 1 · 为什么 QA 有两个聊天接口，`qa.ts` 只封装了同步的那个？

**面试官问法。** 后端有 `/qa/chat` 和 `/qa/chat/stream`，为什么 `qa.ts` 只有 `chat` 和 `getHistory`？流式请求为什么在页面里用 fetch 手写？这样分层有什么问题？

**口述答案。** 同步接口是普通 JSON，适合 axios 封装；流式接口要逐块读 `ReadableStream`，axios 在浏览器端拿不到增量数据，而且 30 秒超时会掐断长连接，所以页面直接用 fetch。问题是流式契约没有集中在 API 层：事件类型、解析、401 处理、错误提示都散在 `QAChatView` 和 `useSSEChat` 两处，行为还不一致。更好的做法是把流式客户端也收进 `api/qa.ts`（或独立 `sse.ts`），页面只消费回调。

**展开推导。**

1. `client.ts` 的实例带 `timeout: 30_000`，不适合长连接。
2. axios 的响应拦截器只在完整响应时触发，无法逐 token 回调。
3. `fetch` 的 `response.body.getReader()` 可以边读边解析。
4. 目前 `qa.ts` 的 `ChatResponse` 与 SSE 的 `meta` 是两套类型，容易漂移。

| 能力 | axios 封装 | fetch 手写 |
|---|---|---|
| 统一 baseURL/token | 有 | 自己拼 |
| 统一错误提示 | 有 | 自己写 |
| 增量读取 | 否 | 是 |
| 可测试性 | 集中 | 分散 |

**递进追问。**

**追问 1 · 同步接口为什么还要保留？** 语音、脚本、非实时场景不需要打字机效果；同步接口一次返回完整结果，调用简单。SSE 更适合聊天 UI。

**追问 2 · 历史接口为什么不走 SSE？** 历史是一次性读取，没有增量语义；用普通 GET 更合适。

**常见误答。** “axios 完全不能流式。” Node 端 axios 可以拿 stream；浏览器 XHR 拿不到增量 `ReadableStream`，本项目因此用 fetch。

### 题 2 · `answer_mode` 只声明了两种，后端却可能返回四种，会出什么问题？

**面试官问法。** `ChatResponse.answer_mode` 的类型是 `'rag' | 'llm_direct'`，但后端文档里还有 `web_augmented` 和 `general`。TypeScript 为什么不报错？前端如果按这个类型写分支，会遇到什么？`confidence` 为 0 是否代表失败？

**口述答案。** TypeScript 只在编译期检查代码里的赋值，不会校验网络返回的 JSON，所以后端多出来的字面量会原样进入前端，类型声明是“谎报”。如果前端用 `answer_mode === 'rag' ? ... : ...` 二元分支，`web_augmented` 和 `general` 会被归到 else，标签可能显示错误。`confidence` 为 0 只表示生成节点没给出结构化置信度，可能是直答路径本来就没有，不代表请求失败。

**展开推导。**

1. `client.post<ChatResponse>` 的泛型只影响 `data` 的静态类型。
2. 运行时 JSON 不做 schema 校验，多余/缺失字段都照收。
3. 后端 `ChatResponse` 的 `answer_mode` 是 `str`，不是枚举。
4. 前端要稳妥，应把类型放宽或在渲染层做白名单映射，未知值显示原文。

| 值 | 含义 | 前端标签 |
|---|---|---|
| rag | 知识库检索后生成 | 知识库 |
| web_augmented | 联网增强 | 联网 |
| llm_direct | 低置信度/无需检索直答 | 直答 |
| general | 通用问答 | 通用 |

**递进追问。**

**追问 1 · 为什么后端不把类型收窄成枚举？** 后端 Pydantic 模型里就是 `str`，图的不同分支会写不同值；收窄需要统一枚举并同步前端。

**追问 2 · 如何避免这类漂移？** 可以用 OpenAPI 生成前端类型，或在 API 层做运行时校验（zod 等）。当前项目是手写类型，靠人工同步。

**常见误答。** “TypeScript 会在运行时拦住非法值。” 不会，类型在编译后消失。
