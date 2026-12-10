# frontend/src/composables/useSSEChat.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/composables/useSSEChat.ts`，共 100 行。它是一个 Vue composable：把 QA 的 SSE 流式问答包装成四个响应式状态（`streamingContent/isStreaming/lastMeta/error`）和一个 `sendStream` 方法，供页面直接绑定。

**当前仓库里没有被使用。** 全局搜索 `useSSEChat` 只有定义处；真正的 QA 页面 `QAChatView.vue` 自己用 `fetch` 写了一套解析逻辑。所以本文既讲设计，也讲它和可用实现之间的差距。

前置知识：Vue 3 `ref`、composable 模式、Pinia store、SSE、`fetch` 流、`TextDecoder`。未实际运行验证。

## 状态定义（L14–18）

```ts
// L4-18
export interface SSEToken {
  type: 'token' | 'meta' | 'done' | 'error'
  content?: string
  answer_mode?: string
  confidence?: number
  sources?: string[]
  fallback_used?: boolean
  message?: string
}

export function useSSEChat() {
  const streamingContent = ref('')
  const isStreaming = ref(false)
  const lastMeta = ref<Omit<SSEToken, 'type' | 'content'> | null>(null)
  const error = ref<string | null>(null)
```

**类型漏了 `progress`。** 后端 `/qa/chat/stream` 会先推 `{"type":"progress","stage":"..."}`，`QAChatView` 用它显示“理解问题中/检索中”。这里的联合类型没有 `progress`，解析时也不处理，属于功能缺口。

**`lastMeta` 用 `Omit` 去掉 `type/content`，但保留了 `message`。** 实际赋值只填 `answer_mode/confidence/sources/fallback_used`。后端 QA 的 `meta` 里没有 `fallback_used`（只有 `session_id/answer_mode/confidence/sources`），所以这个字段恒为 `undefined`；同步接口 `ChatResponse` 里才有。

**返回值是 ref 本身。** 页面在 `<script setup>` 中取出后，模板会自动解包；在 JS 里要写 `.value`。

## `sendStream`：请求前重置（L20–32）

```ts
// L20-32
async function sendStream(
  sessionId: string,
  message: string,
  courseId?: string | null,
  onToken?: (token: string) => void,
) {
  isStreaming.value = true
  streamingContent.value = ''
  lastMeta.value = null
  error.value = null

  const auth = useAuthStore()
  const baseUrl = import.meta.env.VITE_API_BASE_URL ?? '/api/v1'
```

**执行前：** 调用方传入会话 id、消息、可选课程 id 和 token 回调；上一次的流式文本、meta、错误全部清空。
**条件命中：** 每次调用都重置，不支持并发两条流；如果上一条还没结束就再次调用，两个循环会同时往同一个 `streamingContent` 追加，内容会串。没有 `isStreaming` 的防重入判断。

**`baseUrl` 的默认值埋了一个路径 bug（按代码推导，未实测）。**

- 环境变量存在时（本仓库 `.env.local` 是 `http://localhost:8000`），`baseUrl` 就是 `http://localhost:8000`；
- L35 拼的是 `${baseUrl}/qa/chat/stream`，得到 `http://localhost:8000/qa/chat/stream`；
- 后端真实路径是 `/api/v1/qa/chat/stream`，少了 `/api/v1`，会 404。

只有在环境变量为空、`baseUrl` 回退成 `/api/v1` 时，拼出来才是正确的 `/api/v1/qa/chat/stream`（并走 Vite 代理）。对比 `QAChatView` 的写法是 `API_BASE = env ?? 'http://localhost:8000'`，再拼 `/api/v1/qa/chat/stream`；`interview.ts` 也是先取 base 再拼 `/api/v1/...`。这个 composable 少了固定前缀，是它不能直接替换页面实现的直接原因之一。正确写法应是 `baseUrl = env ?? ''`，再拼 `/api/v1/qa/chat/stream`。

## 请求与读流（L34–91）

### 1. fetch（L35–50）

```ts
// L35-50
const response = await fetch(`${baseUrl}/qa/chat/stream`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${auth.token}`,
  },
  body: JSON.stringify({
    session_id: sessionId,
    message,
    course_id: courseId ?? null,
  }),
})

if (!response.ok) {
  throw new Error(`HTTP ${response.status}`)
}
```

**为什么用 POST + fetch：** 与 `interview.ts` 相同，`EventSource` 不支持 POST body 和 `Authorization` 头；axios 在浏览器端拿不到增量流，且有 30 秒超时。

**401 没有特殊处理。** 这里只把状态码变成 `Error('HTTP 401')` 写进 `error`，不会调用 `auth.logout()`、不会跳登录。页面若只渲染 `error`，用户会停在原地。普通接口的 401 由 axios 拦截器处理，两条路径行为不一致。

**`auth.token` 为 null 时** 会拼出 `Bearer null`，后端返回 401，然后同上。

### 2. 解码与按行缓冲（L52–67）

```ts
// L52-67
const reader = response.body!.getReader()
const decoder = new TextDecoder()
let buffer = ''

while (true) {
  const { done, value } = await reader.read()
  if (done) break

  buffer += decoder.decode(value, { stream: true })
  const lines = buffer.split('\n')
  buffer = lines.pop() ?? ''

  for (const line of lines) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw) continue
```

**按单行 `\n` 缓冲，而不是按 `\n\n` 分事件。** 这是本实现比 `interview.ts` 更稳的地方：每个完整的 `data:` 行立刻处理，不依赖服务端用 LF 还是 CRLF。CRLF 行尾的 `\r` 会被 `trim()` 去掉。

**`slice(5)` 而不是 `slice(6)`。** 因为判断的是 `startsWith('data:')`，冒号后可能有一个空格也可能没有；`trim()` 统一去掉。`QAChatView` 的写法相同。

**只保留最后一个不完整行。** 如果网络 chunk 在一行中间断开，`lines.pop()` 把它留在 buffer，等下一块补全。这是正确的半行处理。

**这里不会丢最后一帧吗？** 会有一个边界：流结束时 buffer 里若还剩一行没有换行符，循环退出后没有补处理（对比 `interview.ts` 的 L151–155）。SSE 服务端通常会在每帧后发空行，最后一行也会以 `\n` 结束，所以概率低；但严格来说，最后一行可能被丢掉。若丢的是 `done`，`finally` 只把 `isStreaming` 置 false，不会触发 `error`，页面可能以为正常结束。

### 3. 事件分支（L69–89）

```ts
// L69-89
try {
  const evt: SSEToken = JSON.parse(raw)
  if (evt.type === 'token' && evt.content) {
    streamingContent.value += evt.content
    onToken?.(evt.content)
  } else if (evt.type === 'meta') {
    lastMeta.value = {
      answer_mode: evt.answer_mode,
      confidence: evt.confidence,
      sources: evt.sources,
      fallback_used: evt.fallback_used,
    }
  } else if (evt.type === 'done') {
    isStreaming.value = false
  } else if (evt.type === 'error') {
    error.value = evt.message ?? '流式响应出错'
    isStreaming.value = false
  }
} catch {
  // 忽略非 JSON 行
}
```

| 事件 | 状态变化 | 备注 |
|---|---|---|
| progress | 无 | 类型和分支都没有，被忽略 |
| token | `streamingContent += content`，调用 `onToken` | `content` 为空则跳过 |
| meta | 覆盖 `lastMeta` | 清除顺序：先 token，最后 meta |
| done | `isStreaming=false` | 不关闭 reader，循环继续 |
| error | 写 `error`，`isStreaming=false` | 不抛出，后续帧仍可能被处理 |

**`done` 只改状态，不 break。** 服务端在 `done` 之后会关闭连接，reader 下一次 `read()` 返回 `done:true`，循环自然结束。如果服务端在 `done` 后还推了数据，这里仍会处理。把 `isStreaming` 提前置 false 的副作用是：页面可能立刻允许用户再次发送，而上一条流的 reader 还在收尾。

**`error` 不抛出。** 服务端推 `error` 后通常直接 return 并关闭连接；这里记下错误，循环结束，`finally` 再置一次 false。页面需要自己 watch `error` 或检查返回值。

**JSON.parse 的 catch 吞掉所有异常。** 心跳、空行没问题；非法 JSON 的 token 会被静默丢弃。`SSEToken` 只是类型断言，没有运行时校验，`payload` 甚至可能是 `null`，此时 `evt.type` 会抛 TypeError，被同一个 catch 吞掉。

### 4. 异常与收尾（L92–99）

```ts
// L92-99
} catch (e: unknown) {
  error.value = e instanceof Error ? e.message : '连接失败'
} finally {
  isStreaming.value = false
}

return { streamingContent, isStreaming, lastMeta, error, sendStream }
```

**catch 覆盖：** fetch 网络错误、非 2xx 抛出的 `HTTP xxx`、reader 读取异常。非 Error 的抛出统一写成“连接失败”。
**finally 一定执行：** 无论正常结束还是异常，`isStreaming` 都会复位。
**不清理 `streamingContent`：** 保留已收到的部分文本，页面可以选择展示“部分回答”。
**没有 AbortController：** 组件卸载时无法取消；`sendStream` 也没有暴露取消方法。

## 执行前 → 命中 → 执行后

| 阶段 | 状态 | 结果 |
|---|---|---|
| 调用 sendStream | 旧文本/meta/error 被清空 | `isStreaming=true` |
| 构造 URL | env 有值 | 缺少 `/api/v1`，404（按代码推导） |
| 非 2xx | 401/404/500 | `error='HTTP xxx'`，不登出 |
| 收到 token | 每帧 | 追加文本，触发 `onToken` |
| 收到 meta | 生成结束 | 写入模式/置信度/来源 |
| 收到 done | 正常结束 | `isStreaming=false` |
| 收到 error | 服务端异常 | `error=message` |
| 流中断 | reader 抛错 | catch 写 error，finally 复位 |
| 最后一行无换行 | 循环退出 | 该行可能丢失（按代码推导） |

## 面试题

### 题 1 · 这个 composable 为什么没有被页面使用？它的 URL 拼接出了什么问题？

**面试官问法。** 仓库里有 `useSSEChat`，但 `QAChatView` 却自己写了一套 fetch。这个 composable 的 `baseUrl` 是 `import.meta.env.VITE_API_BASE_URL ?? '/api/v1'`，然后拼 `/qa/chat/stream`。在 `.env.local` 已设置 `http://localhost:8000` 的情况下，最终 URL 是什么？能请求到后端吗？

**口述答案。** 最终是 `http://localhost:8000/qa/chat/stream`，少了 `/api/v1`。后端路由挂在 `/api/v1/qa` 下，所以会 404。只有环境变量为空、baseUrl 回退成 `/api/v1` 时，拼出来才是 `/api/v1/qa/chat/stream`，并且走 Vite 代理。对比 `QAChatView` 和 `interview.ts`，它们都是先取 `http://localhost:8000` 再拼 `/api/v1/...`。这个前缀错误加上缺少 `progress` 处理，应该是它没被采用的原因之一。

**展开推导。**

1. `client.ts` 的规则是 `baseURL = env + '/api/v1'`，把版本前缀放在 base 里。
2. `interview.ts` 的规则是 `apiBase = env ?? 'http://localhost:8000'`，再拼 `/api/v1/...`。
3. `useSSEChat` 把两种规则混了：base 有时含前缀、有时不含，拼法却固定。
4. `.env.local` 存在时 base 不含 `/api/v1`，路径缺失。

| 环境变量 | baseUrl | 最终 URL | 结果 |
|---|---|---|---|
| 未设置 | `/api/v1` | `/api/v1/qa/chat/stream` | 正确（代理） |
| `http://localhost:8000` | `http://localhost:8000` | `http://localhost:8000/qa/chat/stream` | 404 |

**递进追问。**

**追问 1 · 怎么改最稳？** 统一约定：baseUrl 只放 origin（`env ?? ''`），路径统一写 `/api/v1/...`；或者 baseUrl 含 `/api/v1`，路径只写 `/qa/...`。不要两种混用。还要处理 env 末尾斜杠。

**追问 2 · 为什么 404 没被尽早发现？** 这个 composable 没有调用方，页面用的是另一套实现；如果直接替换，第一次请求就会暴露。

**常见误答。** “`??` 会在空字符串时回退。” `??` 只对 `null/undefined` 回退；如果 env 是空字符串，baseUrl 会是 `''`，拼出 `/qa/chat/stream`，同样错。

### 题 2 · 为什么按单行 `\n` 缓冲，而不是按 `\n\n` 分事件？最后一行会丢吗？

**面试官问法。** `interview.ts` 按 `\n\n` 分帧，这个 composable 按 `\n` 分帧。哪种更稳？`buffer = lines.pop()` 的作用是什么？流结束时 buffer 里还有内容会怎样？

**口述答案。** SSE 的每个字段本来就是一行，按单行处理不依赖事件分隔符是 LF 还是 CRLF，兼容性更好；`\n\n` 方案在 CRLF 下会匹配不到。`lines.pop()` 把最后一个可能不完整的行留在 buffer，等下一个 chunk 补全，前面的完整行立即解析。流结束时如果 buffer 还有一行没有换行符，这个实现没有补处理，理论上会丢掉最后一帧；`interview.ts` 有 flush，所以更完整。修法是在循环结束后再解析一次 buffer。

**展开推导。**

1. SSE 字段格式是 `field: value`，以换行结束；空行表示事件结束。
2. 网络 chunk 可能在一行中间切断，必须保留半行。
3. 按 `\n` 切分后，最后一段可能没有换行，`pop()` 留回 buffer。
4. 如果流在最后一行后没有 `\n`，循环退出后不会处理它。
5. 丢 `done` 的后果是 `isStreaming` 只在 finally 复位，`error` 仍为 null，页面误以为成功。

| 方案 | CRLF 兼容 | 半帧处理 | 最后一帧 |
|---|---|---|---|
| 按 `\n\n` | 差（需正则） | 有 | interview 有 flush |
| 按 `\n` | 好（trim） | 有 | useSSEChat 无 flush |

**递进追问。**

**追问 1 · 为什么 `slice(5).trim()`？** `startsWith('data:')` 只保证前 5 个字符，冒号后的空格可有可无；`slice(5)` 去掉 `data:`，`trim()` 去掉空格和 `\r`。

**追问 2 · `JSON.parse` 失败为什么静默？** 为了忽略心跳和空行。代价是服务端非法 JSON 也会被吞；开发环境可以加 `console.warn` 区分。

**常见误答。** “按行解析会破坏多行 data。” 当前后端每个事件一行；若支持多行 data，需要把同一事件的多行拼接后再 parse，单行方案会拆错。

### 题 3 · 这个 composable 的流式状态管理有哪些边界问题？

**面试官问法。** `sendStream` 一开始就把 `isStreaming` 置 true，收到 `done` 就置 false。如果用户连续点两次发送会怎样？`error` 事件为什么不抛异常？组件卸载后流还在读吗？

**口述答案。** 没有防重入，第二次调用会清空第一次的文本，两个 reader 同时往同一个 ref 追加，内容会串。`error` 事件只写状态不抛，是为了让页面自己决定 UI；但调用方如果只看 Promise 是否 resolve，会以为成功，必须检查 `error`。没有 AbortController，组件卸载后 reader 仍会读，回调仍会执行，只是不会渲染；会浪费连接和流量。

**展开推导。**

1. `isStreaming` 只是状态，不是锁；`sendStream` 入口没有 `if (isStreaming.value) return`。
2. 第二次调用会重置 `streamingContent`，第一条流的后续 token 继续追加，造成混合。
3. `error` 是 ref，不是 reject；`sendStream` 永远正常 resolve（除非 catch 之外的同步错误）。
4. 没有暴露 abort；`fetch` 的 signal 未使用。

| 场景 | 当前行为 | 期望 |
|---|---|---|
| 连续发送 | 两条流混合 | 拒绝或取消上一条 |
| 服务端 error | error ref 有值，Promise resolve | 调用方需检查 |
| 组件卸载 | 继续读取 | abort 取消 |
| 网络中断 | catch 写 error | 可重试 |

**递进追问。**

**追问 1 · 怎么加防重入？** 入口判断 `isStreaming` 直接 return，或内部先 abort 上一条再发新的；配合 `AbortController` 最稳。

**追问 2 · 为什么 `finally` 还要再置一次 false？** `done/error` 分支只覆盖业务终态；网络异常、reader 抛错时不会经过那些分支，`finally` 保证任何路径都复位。

**常见误答。** “`await sendStream()` 成功就代表回答成功。” 服务端 `error` 事件不会让 Promise reject。
