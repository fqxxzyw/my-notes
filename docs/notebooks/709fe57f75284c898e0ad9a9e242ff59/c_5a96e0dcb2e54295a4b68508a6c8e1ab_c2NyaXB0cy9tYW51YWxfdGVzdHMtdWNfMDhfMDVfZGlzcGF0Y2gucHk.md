# scripts/manual_tests/uc_08_05_dispatch.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/uc_08_05_dispatch.py`，共 33 行。它离线验证统一入口的两个“纯工具”：

1. `_sse(data)`：把业务字典包成 SSE 数据帧；
2. `UnifiedChatRequest`：请求体的非空与限长校验。

前置知识：

- SSE 由 `sse_starlette.EventSourceResponse` 输出；业务代码只需 `yield {"data": "<字符串>"}`，库负责加 `data:` 前缀和空行分隔；
- `_sse` 在 `unified_chat.py` L334–337；
- `UnifiedChatRequest` 在 L328–331，`message` 有 `min_length=1, max_length=2000`。

与 08-04 一样，导入 `unified_chat` 会连带导入 `backend.dependencies` 并在模块级创建异步引擎，因此需要 `.env.local` 的数据库必填项；但不连接数据库。

## ① `_sse`（L14–17）

```python
def _sse(data: dict) -> dict:
    return {"data": json.dumps(data, ensure_ascii=False)}
```

脚本调用：

```python
print(_sse({"type": "routing_decision", "agent_type": "qa", "reason": "技术提问"}))
print(_sse({"type": "done"}))
```

按代码推导的输出（`dict` 的 `repr`，单引号）：

```text
{'data': '{"type": "routing_decision", "agent_type": "qa", "reason": "技术提问"}'}
{'data': '{"type": "done"}'}
```

**关键点。**

- `ensure_ascii=False` 保证中文不被转成 `\uXXXX`，SSE 里直接可读；
- 返回的是 Python `dict`，不是字符串；真正的 `data: ...\n\n` 由 `EventSourceResponse` 序列化；
- JSON 里的双引号会出现在外层单引号中，这是 `print(dict)` 的表现，不代表协议格式错误。

## ② `UnifiedChatRequest` 校验（L20–27）

```python
ok = UnifiedChatRequest(session_id="job-prep", message="帮我准备求职")
print("合法请求:", ok.session_id, "|", ok.message)
try:
    UnifiedChatRequest(session_id="x", message="")
except Exception as e:
    print("空 message 被拦截:", type(e).__name__)
```

执行前：`session_id`、`message` 都是必填字符串。
条件命中：

- `message=""` 长度为 0，违反 `min_length=1`；
- Pydantic 在**构造对象时**抛 `ValidationError`，不会进入接口函数。

执行后：

- 合法请求打印两个字段；
- 空 message 打印 `ValidationError`（按 Pydantic v2 行为）。

**注意与 HTTP 的关系。** 这里直接构造模型，所以看到的是异常类型；在 FastAPI 路由里，同样的校验失败会被转换成 **HTTP 422**，请求不会进入 `event_generator`。脚本没有测 2000 字上限，也没有测缺失字段；按代码推导，超过 2000 字同样抛 `ValidationError`，缺 `session_id/message` 也抛。

## 执行前状态 → 条件命中 → 执行后断言

| 步骤 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| `_sse` | 无 | 传入含中文的 dict | 返回 `{"data": JSON字符串}`，中文不转义 |
| 请求校验 | 无 | `message` 非空 | 构造成功，打印字段 |
| 请求校验 | 无 | `message=""` | 抛 `ValidationError` |

**没有 `assert`。** 脚本用 `try/except` 打印异常类型，末行“✅ ... 离线验证通过”无条件输出。异常被吞掉后脚本仍以 0 退出；即使 `_sse` 返回格式变了，它也只打印新格式。

## 面试题

### 题 1 · 为什么 `_sse` 返回 dict，而不是直接拼 `data:` 字符串？

**面试官问法。** `_sse` 的返回值是什么？`ensure_ascii=False` 解决什么问题？真正加上 `data:` 前缀和空行的是谁？如果业务里直接 `yield "data: ..."` 会怎样？SSE 事件之间靠什么分隔？

**口述答案。** `_sse` 返回 `{"data": json.dumps(data, ensure_ascii=False)}`，是一个 dict。`ensure_ascii=False` 让中文原样输出，避免 `\uXXXX`。`EventSourceResponse` 负责把 dict 序列化成 `data: ...\n\n`。直接 yield 原始字符串会绕过这层约定，格式容易错；SSE 事件之间用空行分隔。

**展开推导。**

1. `EventSourceResponse(event_generator())` 接收异步生成器。
2. 生成器 yield dict 时，库读取 `data` 键并写 `data: <value>`。
3. 每个事件以空行结束，客户端按空行切事件。
4. `json.dumps` 负责把业务对象转成单行 JSON；如果 content 里有换行，JSON 会转义成 `\n`，不会破坏 SSE 帧。
5. `ensure_ascii=False` 只影响编码可读性，不影响 JSON 合法性。

| 写法 | 结果 |
|---|---|
| `yield _sse({...})` | 正确帧 |
| `yield "data: {...}"` | 可能缺少空行/序列化，取决于库 |
| `ensure_ascii=True` | 中文变 `\uXXXX`，仍可用但不可读 |

**递进追问。**

**追问 1 · 为什么不用普通 `StreamingResponse` 自己拼？** `EventSourceResponse` 处理了心跳、断开、`text/event-stream` 头和帧格式；自己拼容易漏空行、漏 flush。

**追问 2 · 多行文本怎么传？** 放在 JSON 字符串里，换行被转义；前端 `JSON.parse` 后恢复。不要在一个 `data:` 行里塞未转义换行。

**常见误答。** “`_sse` 返回的就是最终 HTTP 响应。” 它只是事件体的一层包装。

### 题 2 · 请求校验放在 Pydantic 模型里，和手写 if 有什么区别？

**面试官问法。** `UnifiedChatRequest` 对 `message` 约束了什么？空字符串会在哪一步被拦？脚本为什么捕获 `Exception` 而不是看状态码？如果在 FastAPI 里，空 message 返回什么？`max_length=2000` 超了会怎样？

**口述答案。** 约束是 `session_id` 必填、`message` 必填且长度 1–2000。空串在模型构造时被 Pydantic 拦下，抛 `ValidationError`；在 FastAPI 路由里会转成 422，不进入处理函数。脚本直接构造模型，所以只能看到异常类型，看不到 HTTP 状态码。超过 2000 字同样 422。

**展开推导。**

1. 字段声明 `Field(..., min_length=1, max_length=2000)`。
2. FastAPI 在依赖注入/请求解析阶段调用模型校验。
3. 校验失败抛 `RequestValidationError`，默认处理器返回 422。
4. 手写 if 也能拦，但容易漏字段、漏类型、漏长度，且错误结构不统一。
5. 模型校验只保证“形状”，不保证业务合法（例如 session_id 是否属于当前用户）。

| 输入 | 模型层 | HTTP 层 |
|---|---|---|
| `message=""` | ValidationError | 422 |
| 缺 `message` | ValidationError | 422 |
| `message` 2001 字 | ValidationError | 422 |
| `message="hi"` | 通过 | 进入路由 |

**递进追问。**

**追问 1 · 为什么还需要业务校验？** 长度合法不代表有权限、不代表 session 属于该学员；这些要在路由/服务层查库或看 JWT。

**追问 2 · 校验错误信息能直接给用户吗？** Pydantic 默认信息偏技术（字段路径、错误类型），前端最好映射成友好提示；同时注意不要在错误里泄露内部字段。

**常见误答。** “空 message 会进入函数后返回 400。” 模型校验发生在进入函数之前，FastAPI 默认是 422。
