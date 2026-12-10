# backend/api/v1/unified_chat.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/unified_chat.py`，共 583 行。它只提供一个接口：

- `POST /api/v1/chat/stream`（`router` 在 `backend/api/router.py` 里以 `/chat` 聚合，`main.py` 再挂 `/api/v1`）。

它是「统一 AI 助手」入口：先做五类社交/元场景的规则拦截，再让 LLM 把用户输入路由到 `qa/exam/resume/interview/multi_agent/clarify`，最后按路由结果推不同 SSE 事件。它本身不落库；只有 qa 分支会通过编排器缓存的 QA 图写 LangGraph checkpoint。

前置知识：

- FastAPI 的 `Depends(get_current_user)` 在进入函数体前完成 JWT 校验，失败直接 401；请求体由 Pydantic 校验，失败直接 422。
- `sse_starlette.EventSourceResponse` 一旦返回，HTTP 状态码已经固定为 200；生成器内部再出错，只能靠 SSE 的 `error` 事件表达，不能改成 500。
- 本文件没有使用 403：它不检查 `role`，任何通过认证的用户都能调用。

## 请求模型与事件协议（L328–337）

```python
class UnifiedChatRequest(BaseModel):
    session_id: str = Field(..., description="会话 ID")
    message: str = Field(
        ..., min_length=1, max_length=2000, description="用户输入")


def _sse(data: dict) -> dict:
    return {"data": json.dumps(data, ensure_ascii=False)}
```

**422 的触发条件。** 缺 `session_id`、缺 `message`、`message` 为空串或超过 2000 字符，都在进入 `unified_chat_stream` 之前被拦截，返回 FastAPI 标准 422，不会产生任何 SSE 事件。**401 的触发条件。** 没带 `Authorization: Bearer`、Token 签名错误或过期，由 `get_current_user` 抛 401。**404/403。** 本文件不产生。

**`_sse` 的作用。** 把业务字典序列化成 SSE 的 `data` 字段；`ensure_ascii=False` 保证中文不被转成 `\uXXXX`。所有事件都长这样：`data: {"type": "...", ...}`。

本文件注释里定义的事件类型如下（L4–13）：

| 事件 | 何时出现 | 关键字段 |
|---|---|---|
| `routing_decision` | LLM 路由完成后，除规则拦截外必推 | `agent_type/agent_display/confidence/reason/execution_mode` |
| `progress` | QA 图节点开始 | `stage` |
| `token` | 规则模板整段，或 QA 生成节点逐字 | `content` |
| `guidance` | exam/resume/interview 或 clarify | `message/action_label/action_url` |
| `pipeline_plan` | multi_agent | `title/intro/steps[]` |
| `meta` | QA 答完且 `answer_mode` 非空 | `answer_mode/confidence/sources` |
| `done` | 每个分支最后 | 无 |
| `error` | QA 图执行异常 | `message` |

## 五类规则前置拦截（L84–209）

```python
_STRIP_TAIL_RE = re.compile(r"[\s!！?？。~～,.，。]+$")

def _pre_filter(text: str) -> str | None:
    t = text.strip()
    t_lower = _STRIP_TAIL_RE.sub("", t.lower())

    if t_lower in _HELLO_KEYWORDS:
        return _REPLY_HELLO
    if t_lower in _THANKS_KEYWORDS:
        return _REPLY_THANKS
    if t_lower in _BYE_KEYWORDS:
        return _REPLY_BYE
    if _IDENTITY_RE.search(t):
        return _REPLY_IDENTITY
    if _CAPABILITY_RE.search(t):
        return _REPLY_CAPABILITY
    return None
```

**五类与匹配方式。**

| 类别 | 数据结构 | 匹配方式 | 例子 |
|---|---|---|---|
| 问候 | `_HELLO_KEYWORDS` | 整句精确匹配 | `你好`、`hi` |
| 感谢 | `_THANKS_KEYWORDS` | 整句精确匹配 | `谢谢`、`辛苦了` |
| 道别 | `_BYE_KEYWORDS` | 整句精确匹配 | `再见`、`bye` |
| 身份 | `_IDENTITY_RE` | 正则搜索 | `你是谁`、`介绍一下你自己` |
| 功能 | `_CAPABILITY_RE` | 正则搜索 | `你能做什么`、`怎么用` |

**关键细节：两类文本不是同一个。** 类别一至三用 `t_lower`：先去首尾空白，再转小写，再用 `_STRIP_TAIL_RE` 去掉末尾的空白和标点。所以 `HELLO!` 会命中问候；但 `你好呀`、`谢谢啦`、`好的` 不在集合里，**不会**命中。类别四、五用原文 `t` 做 `re.search`，不做小写和去尾标点；正则以 `re.IGNORECASE` 编译，英文大小写仍不敏感。

**命中后的执行结果。** 在 `event_generator` 里，`pre_reply` 非空时只推两个事件：

```python
yield _sse({"type": "token", "content": pre_reply})
yield _sse({"type": "done"})
return
```

也就是说，规则命中时**没有 `routing_decision`**，整段模板被当作一个 `token` 推给前端，然后立刻 `done`。这条路径不调 LLM，也不写任何数据库/checkpoint，所以这段对话不会出现在 QA 历史接口里。

## LLM 意图路由（L216–322）

```python
_ROUTE_PROMPT = """判断用户需求应路由到哪个功能。
...
- qa / exam / resume / interview / multi_agent / clarify
严格按以下 JSON 格式返回，不要有其他内容：
{{"label": "功能名", "reason": "一句话说明判断依据"}}

用户输入：{message}"""
```

```python
async def _llm_route(message: str) -> _RouteResult:
    try:
        llm = get_llm("intent", temperature=0)
        resp = await llm.ainvoke([
            HumanMessage(content=_ROUTE_PROMPT.format(message=message))
        ])
        raw = resp.text.strip()
        parsed = json.loads(raw)
        label = parsed.get("label", "qa").strip().lower()
        reason = parsed.get("reason", "LLM 路由判断")
        if label not in _VALID_LABELS:
            logger.warning(...)
            label = "qa"
    except Exception as e:
        logger.warning(...)
        label = "qa"
        reason = "路由判断异常，默认转入智能问答"
    return _RouteResult(
        label=label,
        agent_type=_LABEL_TO_AGENT[label],
        execution_mode=_LABEL_TO_MODE[label],
        confidence=0.85,
        reason=reason,
    )
```

**模型来源。** `get_llm("intent", temperature=0)` 走 `llm_factory` 的 `intent -> chat` 映射；没有单独传 `thinking`，因此使用工厂默认值 `thinking="enabled"`（见 `backend/core/llm_factory.py`）。温度 0 是为了让分类稳定。

**解析是严格 JSON。** `json.loads(resp.text.strip())` 没有做代码块剥离。如果模型返回 ```json ... ``` 包裹、前后带解释文字，都会抛异常，进入 `except` 降级为 `qa`。这不是 HTTP 错误，SSE 仍继续。

**降级与校验。** 三种情况最终都是 `label="qa"`：模型调用异常、JSON 解析异常、`label` 不在 `_VALID_LABELS`。`label` 缺省时取 `"qa"`；`reason` 缺省时取 `"LLM 路由判断"`。`confidence` 是**固定 0.85**，不是模型输出，只用于前端展示。

**label 的两层映射。**

| label | AgentType | ExecutionMode |
|---|---|---|
| `qa` | `AgentType.QA` | `SINGLE` |
| `exam` | `AgentType.EXAM` | `SINGLE` |
| `resume` | `AgentType.RESUME` | `SINGLE` |
| `interview` | `AgentType.INTERVIEW` | `SINGLE` |
| `multi_agent` | `AgentType.QA`（占位） | `PIPELINE` |
| `clarify` | `AgentType.QA`（占位） | `CLARIFY` |

注意 `multi_agent` 和 `clarify` 的 `agent_type` 都是 QA 占位。所以 `routing_decision` 里的 `agent_type` 会是 `qa`、`agent_display` 会是「智能问答」，但 `execution_mode` 分别是 `pipeline` 和 `clarify`。前端不能只看 `agent_type` 判断分支。

## 路由事件与分支分发（L340–476）

```python
decision = await _llm_route(req.message)

yield _sse({
    "type": "routing_decision",
    "agent_type": decision.agent_type.value,
    "agent_display": _AGENT_DISPLAY.get(decision.agent_type, ""),
    "confidence": round(decision.confidence, 4),
    "reason": decision.reason,
    "execution_mode": decision.execution_mode.value,
})

label = decision.label
if label == "qa":
    async for event in _stream_qa_agent(req, current_user):
        yield event
elif label in ("exam", "resume", "interview"):
    ...
elif label == "multi_agent":
    ...
else:  # clarify
    ...
yield _sse({"type": "done"})
```

**各分支的事件序列。** 这是本文件最需要背下来的差异：

| 分支 | 事件序列 |
|---|---|
| 规则拦截 | `token` → `done` |
| qa 成功 | `routing_decision` → `progress`（可能多次）→ `token`（多次）→ `meta`（`answer_mode` 非空时）→ `done` |
| qa 图内异常 | `routing_decision` → 已产生的 `progress/token` → `error` → `done` |
| exam/resume/interview | `routing_decision` → `guidance` → `done` |
| multi_agent | `routing_decision` → `pipeline_plan` → `done` |
| clarify | `routing_decision` → `guidance`（`action_url` 为空）→ `done` |

**guidance 的兜底值。** `_GUIDANCE` 只给 exam/resume/interview 配了文案；取出后用 `.get` 兜底：文案「请前往对应功能页面操作」、`action_url` 兜底 `/dashboard`。clarify 分支单独构造 guidance，`action_label/action_url` 都是空串。

**multi_agent 的计划是写死的。** `pipeline_plan` 固定两步：resume → interview，并附带 `action_url`。它不会真的在这里启动 Pipeline，只是把前端引导到两个功能页。

**`done` 的位置。** 它写在所有 `if/elif/else` 之后。qa 分支的 `_stream_qa_agent` 自己不会推 `done`，由外层统一推；这也是 qa 图内异常后仍会收到 `done` 的原因（详见下一节）。

## QA 分支的流式执行（L479–583）

```python
async def _stream_qa_agent(req: UnifiedChatRequest, current_user: dict):
    from backend.core.orchestrator import get_orchestrator
    orchestrator = get_orchestrator()
    graph = orchestrator._get_agent_graph(AgentType.QA)

    thread_id = build_thread_id(
        current_user["user_id"], req.session_id)

    initial_state = {
        "messages": [HumanMessage(content=req.message)],
        "student_id": current_user["user_id"],
        "tenant_id": current_user["tenant_id"],
        "session_id": req.session_id,
        "course_id": None,
        "query_type": "PRECISE",
    }
    config = {
        "configurable": {"thread_id": thread_id},
        "callbacks": [langfuse_handler],
        "metadata": {...},
    }
```

**图来源。** 不走 `build_qa_graph()`，而是 `get_orchestrator()._get_agent_graph(AgentType.QA)`；编排器第一次访问时 build，之后缓存复用。`thread_id` 由 `build_thread_id(user_id, session_id)` 生成，格式 `student_{user_id}_session_{session_id}`，因此同一 session 的多轮对话共享 checkpoint。

**初始 state 的固定项。** `course_id` 恒为 `None`（统一入口没有课程选择），`query_type` 先写 `"PRECISE"` 占位，后续由 QA 图的 `classify_query` 覆盖。

**事件过滤。** 与 `qa.py` 的思路一致：

```python
if evt == "on_chain_start" and node in _PROGRESS_LABELS:
    yield _sse({"type": "progress", "stage": _PROGRESS_LABELS[node]})
elif evt == "on_chat_model_stream" and node in _GENERATE_NODES:
    ...
elif evt == "on_chain_end" and node in _GENERATE_NODES:
    if output.get("answer_mode"):
        answer_mode = output["answer_mode"]
    if output.get("sources"):
        sources = output["sources"]
    confidence = (output.get("structured_output") or {}).get(
        "confidence", confidence)
```

**进度表的实际命中范围。** `_PROGRESS_LABELS` 包含 `classify_query/retrieve/rerank/hyde_generate/multi_query_rewrite/generate_general`。但当前 QA 图（`backend/agents/qa/graph.py`）注册的节点里没有 `rerank`，所以这一条实际不会触发；反过来 `web_search` 节点没有列进表里，联网阶段也不会推 progress。这是「表和图节点不完全一致」的代码事实。

**只有三个生成节点的 token 外发。** `_GENERATE_NODES = {"generate_rag", "generate_direct", "generate_general"}`。分类、HyDE、改写等中间 LLM 调用的 token 不会给前端。

**状态更新的宽松之处。** `sources` 只在真值（非空列表）时覆盖；`answer_mode` 也只在真值时覆盖；`confidence` 用 `.get(..., confidence)`，缺失时保留上一次的值。因此空来源不会把之前已有的来源清空。

**`meta` 的条件。** 循环结束后只有 `if answer_mode:` 才推 `meta`。如果图正常结束但没取到 `answer_mode`，前端只会收到 `token` 和 `done`，没有 `meta`。

**异常路径与 `done`。** `_stream_qa_agent` 的 `try` 从 L517 开始，只包住 `astream_events` 的循环。图执行异常时：

```python
except Exception as e:
    logger.error(...)
    yield _sse({"type": "error", "message": "问答服务异常，请稍后重试"})
    return
```

这个 `return` 结束的是**子生成器** `_stream_qa_agent`。外层的 `async for` 随之结束，`event_generator` 继续执行到最后的 `yield done`。所以 qa 分支异常时实际序列是 `routing_decision → ... → error → done`。前端必须把 `error` 当失败，不能因为收到 `done` 就认为回答完整。

**更早的异常不会被转成 error。** 取编排器、取图、拼 state/config 都在 `try` 之前。如果这些步骤抛异常，异常会穿过 `event_generator`；而 `event_generator` 没有整体 `try/except`，连接会直接中断，既没有 `error` 也没有 `done`。这是按代码推导出的边界行为。

## 状态码与失败路径汇总

| 场景 | 结果 |
|---|---|
| 缺 `session_id/message`、`message` 空或超 2000 | 422，无 SSE |
| 无/坏 Token | 401，无 SSE |
| 规则拦截命中 | 200 + `token → done` |
| 路由 LLM 异常/非法 label | 不报错，降级 `qa`，继续 SSE |
| exam/resume/interview | 200 + `guidance`，不启动对应 Agent |
| multi_agent | 200 + 写死的 `pipeline_plan` |
| clarify | 200 + 追问 `guidance` |
| QA 图执行异常 | 200 + `error → done` |
| 进入流之前的异常（取图失败等） | 流中断，无 `error/done`（按代码推导） |

## 面试题

### 题 1 · 规则拦截到底匹配的是什么？「你好，帮我改简历」会被拦截吗？

**面试官问法。** `_pre_filter` 的五类规则里，前三类是关键词集合，后两类是正则。用户输入「你好」「你好呀」「HELLO!」「你好，帮我改简历」「谢谢啦」分别会怎样？为什么前三类用 `t_lower`，后两类却用原文 `t`？

**口述答案。** 「你好」命中问候，直接返回模板：`token → done`，没有 `routing_decision`。「HELLO!」因为先转小写再去尾部标点，也命中。「你好呀」「谢谢啦」不在精确集合里，不命中前三类，会走 LLM 路由；「你好，帮我改简历」整句不等于「你好」，也不命中问候/功能正则，同样走 LLM，模型很可能路由到 `resume` 并推 `guidance`。前三类用归一化文本是为了容忍大小写和句末标点；后两类是正则搜索，直接用原文并依赖 `re.IGNORECASE`，不需要去尾标点。

**展开推导。**

1. `t = text.strip()` 只去首尾空白。
2. `t_lower = _STRIP_TAIL_RE.sub("", t.lower())` 去掉末尾的空白和 `!！?？。~～,.，。`。
3. 类别一至三是 `t_lower in frozenset(...)`，必须**整句完全相等**；包含关键词不算。
4. 类别四、五对 `t` 调 `re.search`，只要子串匹配即可；正则编译时带 `IGNORECASE`。
5. 五类都不命中才返回 `None`，进入 `_llm_route`。

| 输入 | 是否拦截 | 原因 |
|---|---|---|
| `你好` | 是，问候 | 归一化后等于集合项 |
| `HELLO!` | 是，问候 | 小写 + 去 `!` 后等于 `hello` |
| `你好呀` | 否 | 集合里没有 `你好呀`，精确匹配失败 |
| `谢谢啦` | 否 | 集合里没有 `谢谢啦` |
| `你好，帮我改简历` | 否 | 整句不等于 `你好`；正则也不匹配 |
| `你是谁？` | 是，身份 | `_IDENTITY_RE` 搜索到 `你是谁` |

**递进追问。**

**追问 1 · 规则命中后前端只收到 `token` 和 `done`，如果前端逻辑是「等 `routing_decision` 才渲染回答」会怎样？** 会一直等不到。规则分支没有路由卡片，前端必须把「先收到 token」也当作正常对话路径。

**追问 2 · 如果产品希望「你好，帮我改简历」既打招呼又路由，应该改哪里？** 不能只改模板；需要把精确匹配改成前缀/包含判断，并决定命中后是否还继续路由。当前实现是互斥的：拦截命中就 `return`，不会再调 LLM。

**常见误答。** 「只要包含『你好』就会命中问候。」不对，前三类是整句精确匹配；包含关系只适用于后两类正则。

### 题 2 · 为什么 qa 分支出错后还会收到 `done`？它和 `qa.py` 有什么不同？

**面试官问法。** `_stream_qa_agent` 里异常时已经 `yield error` 然后 `return`，为什么最终还会推 `done`？`meta` 一定会有吗？如果异常发生在取图阶段而不是 `astream_events` 循环里，前端会收到什么？这和 `backend/api/v1/qa.py` 的 `/chat/stream` 有何区别？

**口述答案。** 那个 `return` 只结束子生成器 `_stream_qa_agent`，外层的 `event_generator` 在 `async for` 结束后继续走到统一的 `yield done`，所以序列是 `routing_decision → ... → error → done`。`meta` 不保证有，只有 `answer_mode` 非空才推。如果异常在 `try` 之前的取图/拼 state 阶段，外层没有兜底，连接会中断，没有 `error` 也没有 `done`。`qa.py` 的异常处理在它自己的 `event_generator` 里，`error` 后直接 `return`，不会再推 `meta/done`。

**展开推导。**

1. `_stream_qa_agent` 的 `try` 从 L517 开始，只覆盖 `astream_events` 循环。
2. 循环内异常 → `yield error` → `return` → 子生成器抛 `StopAsyncIteration`。
3. 外层 `async for` 正常结束，继续执行 `if/elif` 之后的 `yield done`。
4. 取编排器、取图、构造 `initial_state/config` 在 `try` 之前，异常直接向外传播。
5. `qa.py` 的 `event_generator` 自己捕获异常并 `return`，所以不会执行它后面的 `meta/done`。

| 失败位置 | unified_chat 事件 | qa.py 事件 |
|---|---|---|
| 图执行中 | `error → done` | `error`，无 `done` |
| 取图/构造 state 失败 | 连接中断，无 `error/done`（按代码推导） | 同类位置也可能直接断流 |
| 正常结束但无 `answer_mode` | 无 `meta`，有 `done` | 仍推 `meta`（默认 `llm_direct/0.0/[]`），有 `done` |

**递进追问。**

**追问 1 · 前端收到 `error` 后又收到 `done`，应该怎么判？** 以 `error` 为准，标记本轮失败；`done` 只表示流关闭，不表示回答完整。

**追问 2 · 为什么 `sources` 的空列表不会覆盖已有值？** 因为写的是 `if output.get("sources")`，空列表为假；这与 `qa.py` 的 `if _srcs is not None` 不同，后者允许用空列表清空。

**常见误答。** 「`error` 之后不会再有任何事件。」在 unified_chat 的图执行异常路径里，后面还有外层统一的 `done`。

### 题 3 · 路由 LLM 返回脏数据时，系统如何降级？`confidence=0.85` 从哪来？

**面试官问法。** `_llm_route` 里 `json.loads` 是严格解析。如果模型返回 ```json 包裹、返回非法 `label`、或者直接超时，分别会发生什么？`confidence` 是模型给的吗？`multi_agent` 路由时 `routing_decision.agent_type` 为什么显示 `qa`？

**口述答案。** 代码块包裹会导致 `json.loads` 抛异常，进入 `except`，`label="qa"`、`reason="路由判断异常，默认转入智能问答"`，SSE 不中断。JSON 能解析但 `label` 不在合法集合，会记 warning 并改成 `qa`；`label` 缺失时 `.get("label", "qa")` 也是 `qa`。`confidence` 固定为 `0.85`，只是前端展示值。`multi_agent` 在 `_LABEL_TO_AGENT` 里映射到 `AgentType.QA` 作占位，所以卡片显示「智能问答」，但 `execution_mode` 是 `pipeline`。

**展开推导。**

1. `resp.text.strip()` 后直接 `json.loads`，没有剥离 Markdown 代码块。
2. 任意异常（网络、解析、类型）都被同一个 `except Exception` 捕获。
3. 合法 label 集合是 `{qa, exam, resume, interview, multi_agent, clarify}`。
4. 非法 label 先 warning，再覆盖为 `qa`；不会 HTTP 500。
5. `_RouteResult` 的 `confidence` 硬编码 `0.85`；`multi_agent/clarify` 的 `agent_type` 都是 QA 占位。

| 模型输出 | 最终 label | 事件 |
|---|---|---|
| `{"label":"resume","reason":"..."}` | `resume` | `routing_decision` → `guidance` |
| `{"label":"RESUME"}` | `resume` | 先 `.lower()` |
| `{"label":"unknown"}` | `qa` | warning，走 QA |
| 代码块包裹的 JSON | `qa` | 解析异常，降级 |
| 超时/连接失败 | `qa` | 异常，降级 |

**递进追问。**

**追问 1 · 降级成 `qa` 后用户会看到什么？** 先看到 `routing_decision`（`agent_type=qa`、`reason=路由判断异常...`），然后进入 QA 图；如果 QA 图正常，用户得到一次普通问答，而不是错误提示。

**追问 2 · 为什么不用本地分类模型？** 代码注释说明这个入口调用频率低，LLM 开销可接受；本地模型还要维护训练/推理一致性。代价是路由延迟和 JSON 解析不稳定。

**常见误答。** 「`confidence` 是 LLM 返回的置信度。」不是，代码固定 0.85；真正来自生成节点的置信度在 QA 的 `meta` 事件里。
