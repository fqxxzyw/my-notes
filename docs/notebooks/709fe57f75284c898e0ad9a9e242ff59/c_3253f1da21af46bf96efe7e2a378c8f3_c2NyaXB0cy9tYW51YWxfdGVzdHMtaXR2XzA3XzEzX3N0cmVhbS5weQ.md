# scripts/manual_tests/itv_07_13_stream.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_13_stream.py`，共 57 行。它单独验证面试的 SSE 流式接口 `POST /api/v1/interview/sessions/{id}/chat/stream`：创建会话后，用流式 POST 发第一条消息，逐行解析 `data:` 事件，实时打印 `token`，最后读 `done` 的最终状态。

前置条件：后端已启动、已 seed、API key 配好。运行：`python scripts/manual_tests/itv_07_13_stream.py`。

前置知识：

- SSE 报文是 `data: <json>\n\n`，一个事件一个 `data:` 行；
- 服务端只转发 `generate_response` 节点的 `on_chat_model_stream` token；
- 流结束后服务端用 `aget_state` 读最终 State，另推一条 `done`。

## 登录与建会话（L13–34）

```python
def login(username, password):
    resp = httpx.post(f"{BASE_URL}/auth/login",
                      json={"username": username, "password": password},
                      trust_env=False)
    resp.raise_for_status()
    return resp.json()["access_token"]

token = login("student01", "Student@123456")
headers = {"Authorization": f"Bearer {token}",
           "Content-Type": "application/json"}

resp = httpx.post(
    f"{BASE_URL}/interview/sessions", headers=headers,
    json={"target_position": "AI大模型开发工程师"},
    timeout=30.0, trust_env=False)
session_id = resp.json()["session_id"]
```

建会话是普通同步 POST，返回开场白；这里**没有 `raise_for_status`**，如果登录/建会话失败，`resp.json()` 可能没有 `session_id`，直接 `KeyError`。

`headers` 里的 `Content-Type: application/json` 是冗余的：`json=` 参数会自动设置；显式写一遍不影响结果。

## 流式请求（L37–44）

```python
with httpx.stream(
    "POST",
    f"{BASE_URL}/interview/sessions/{session_id}/chat/stream",
    headers=headers,
    json={"message": "你好，我是李明，Python/PyTorch/LangChain 方向，"
                     "做过 RAG 问答和 LoRA 微调项目。"},
    timeout=30.0,
) as resp:
    for line in resp.iter_lines():
```

`httpx.stream` 是上下文管理器，保持连接打开、边收边读；`iter_lines()` 按行产出。`timeout=30` 同时限制连接/读取；如果 LLM 首个 token 超过 30 秒，会抛 `ReadTimeout`。

这条消息是自我介绍。创建会话时图已跑一轮（开场白，`total_turn_count=1`），所以本轮会推进到 `tech_base` 并出第一题，token 来自技术题的面试官回复。

## 解析 SSE（L45–57）

```python
for line in resp.iter_lines():
    if not line.startswith("data:"):
        continue
    data_str = line[len("data:"):].strip()
    if not data_str:
        continue
    event = json.loads(data_str)
    if event["type"] == "token":
        print(event["content"], end="", flush=True)
    elif event["type"] == "done":
        print(f"\n\n[done] 阶段={event['current_stage']} "
              f"总轮数={event['total_turns']}")
    elif event["type"] == "error":
        print(f"\n[error] {event['message']}")
```

逐行处理规则：

- 非 `data:` 行（`event:`、`id:`、空行）跳过；
- 去掉前缀后为空则跳过（事件分隔空行）；
- `json.loads` 后按 `type` 分派；
- `token` 用 `end=""` 实时拼接，`flush=True` 立即输出；
- `done` 打印阶段和总轮数；
- `error` 打印服务端错误文案。

服务端事件（`backend/api/v1/interview.py` L595–699）：

| 事件 | 何时 | 字段 |
|---|---|---|
| `token` | `generate_response` 的 LLM 流式片段 | `type, content` |
| `done` | 流正常结束 | `type, reply, current_stage, total_turns, is_finished`，结束时可能带 `report_summary` |
| `error` | 任意异常 | `type, message` |

`done` 不是从 token 拼出来的，而是流结束后 `aget_state(config)` 读最终 State 组装；所以即使前端漏了 token，也能用 `done.reply` 兜底。`token` 只来自 `generate_response` 节点，`load_context` 的 LLM 出题、`evaluate_answer` 的评估 token 都不会推给前端。

## 执行前 → 条件 → 执行后

| 阶段 | 条件 | 结果 |
|---|---|---|
| 登录 | 200 | token |
| 建会话 | 200 | session_id + 开场白 |
| 流式 POST | 连接成功 | `text/event-stream` |
| 逐行 | 行以 `data:` 开头 | JSON 事件 |
| token | `type=="token"` | 实时打印片段 |
| done | `type=="done"` | 打印阶段/轮数 |
| error | `type=="error"` | 打印错误，流结束 |
| HTTP 4xx/5xx | 无 `raise_for_status` | 可能没有 `data:` 行，循环空转 |

## 与 07-12 的差异

| 维度 | 07-12 `/chat` | 07-13 `/stream` |
|---|---|---|
| 响应 | 一次性 JSON | `text/event-stream` |
| 反馈 | 全部生成完才返回 | 逐 token |
| 最终状态 | 响应体直接有 | `done` 事件里 |
| 错误 | HTTP 状态码 | `error` 事件（流内） |
| 客户端 | `httpx.post` | `httpx.stream` + `iter_lines` |

## 面试题

### 题 1 · 为什么只推 `generate_response` 的 token？`done` 为什么不能由 token 拼出来？

**面试官问法。** 图里 `load_context` 会调 LLM 出题，`evaluate_answer` 会调两次 LLM，为什么这些 token 不推？`done` 事件里的 `current_stage/total_turns` 是从哪来的？如果前端只收 token、不处理 `done`，会缺什么？

**口述答案。** 只有面试官最终回复值得给用户看；出题/评估是内部步骤，推出去会泄露评分依据和内部推理，也会让前端打字机效果混入非答案文本。`done` 是流结束后服务端用 `aget_state` 读最终 State 组装的，包含阶段、总轮数、是否结束和完整回复；token 流本身不带这些元数据。前端不处理 `done` 就不知道本轮是否结束、是否该显示报告摘要。

**展开推导。**

1. `astream_events(version="v2")` 会在所有 LLM 调用上触发 `on_chat_model_stream`。
2. 服务端用 `node == "generate_response"` 过滤。
3. token 只含 `content`，没有阶段/轮数。
4. 流结束后 `final = await _graph.aget_state(config)`，从 `final.values` 取 `current_stage/total_turn_count/report`。
5. `done_payload` 还带完整 `reply` 作为兜底。

| 数据 | token 事件 | done 事件 |
|---|---|---|
| 文本片段 | 有 | 完整版 |
| 阶段 | 无 | 有 |
| 总轮数 | 无 | 有 |
| 是否结束 | 无 | 有 |
| 报告摘要 | 无 | 结束时才有 |

**递进追问。**

**追问 1 · 为什么用 POST 而不是 `EventSource`？** 浏览器原生 `EventSource` 只支持 GET，不能带请求体；这里要发 `message`，所以用 `fetch`/`httpx` 读流式 POST。后端的 `EventSourceResponse` 仍按 SSE 格式输出。

**追问 2 · 客户端断开后 `done` 还会生成吗？** 生成器被取消，`yield` 不再执行，`done` 不会到达客户端；但图可能已经写库，重连要先查会话状态。

**常见误答。** “SSE 会把所有节点的 token 都推给前端。” 服务端显式只转发 `generate_response`。

### 题 2 · 这个流式测试脚本的健壮性如何？哪些失败它发现不了？

**面试官问法。** 脚本没有对建会话/流式响应调用 `raise_for_status()`，SSE 解析也只认 `data:` 行。如果后端返回 401/404，脚本会怎样？如果服务端只发 `error` 事件，脚本能正确报错吗？`timeout=30` 够不够？

**口述答案。** 401/404 时响应体通常不是 SSE，没有 `data:` 行，`iter_lines` 循环空转，脚本“正常结束”但不打印任何 token/done，属于静默失败。服务端 `error` 事件会被解析并打印 `[error] ...`，这部分能发现。30 秒对首轮 LLM 偏紧，慢模型会 `ReadTimeout` 直接抛异常。

**展开推导。**

1. 建会话没有 `raise_for_status`，4xx 时 `resp.json()` 可能是 `{"detail": ...}`，取 `session_id` 抛 `KeyError`。
2. 流式请求 4xx 时 `httpx.stream` 不自动抛，`iter_lines` 读到的是 JSON 错误体，没有 `data:` 前缀 → 全部 `continue`。
3. 服务端异常在流已建立后，会推 `{"type":"error","message":"流式输出异常，请重试"}`，脚本打印。
4. `json.loads` 失败（非 JSON 的 data 行）会抛 `JSONDecodeError`，脚本未捕获。
5. 没有检查 `event["type"]` 是否存在，缺字段会 `KeyError`。

| 失败 | 脚本表现 |
|---|---|
| 登录 401 | `raise_for_status` 抛异常 |
| 建会话 4xx | `KeyError: session_id` |
| 流式 4xx | 空转，静默“成功” |
| 流内 error | 打印 `[error]` |
| 超时 | `ReadTimeout` |
| 非 JSON data | `JSONDecodeError` |

**递进追问。**

**追问 1 · 怎么改更稳？** 建会话加 `raise_for_status()`；流式前检查 `resp.status_code` 和 `content-type`；解析 `data:` 时 `try/except JSONDecodeError`；超时按首 token/总时长分开设置。

**追问 2 · 为什么 `iter_lines()` 可能把一条 JSON 拆成多行？** SSE 规范里一个 `data:` 可以多次出现、由客户端拼接；服务端 `json.dumps` 默认不换行，所以当前实现是单行。如果以后 JSON 带缩进，解析逻辑要按 SSE 规范拼接多行 `data:`。

**常见误答。** “`httpx.stream` 会自动抛 4xx。” 不会，和普通请求一样要显式 `raise_for_status()`。
