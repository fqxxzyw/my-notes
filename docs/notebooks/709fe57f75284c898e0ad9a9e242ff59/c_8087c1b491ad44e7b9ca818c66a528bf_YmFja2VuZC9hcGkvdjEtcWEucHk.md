# backend/api/v1/qa.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/qa.py`，共 415 行。它提供三个接口：

- `POST /api/v1/qa/chat`：同步问答，跑完整 QA 图后一次性返回；
- `POST /api/v1/qa/chat/stream`：SSE 流式问答，推 `progress/token/meta/error/done`；
- `GET /api/v1/qa/sessions/{session_id}/history`：从 PostgreSQL 摘要 + LangGraph checkpoint 还原历史。

## 请求/响应模型（L19–47）

```python
class ChatRequest(BaseModel):
    session_id: str
    course_id: str | None = None
    message: str = Field(..., min_length=1, max_length=2000)
    enable_web_search: bool = False

class ChatResponse(BaseModel):
    session_id: str
    answer: str
    answer_mode: str
    confidence: float
    sources: list[str]
    fallback_used: bool

class SessionMessage(BaseModel):
    role: str
    content: str
    created_at: str

class HistoryResponse(BaseModel):
    session_id: str
    messages: list[SessionMessage]
    summary: str | None
    total_turns: int
```

**ChatRequest。** `message` 限 1–2000 字符；`course_id` 可选，用于限定 Milvus 检索范围；`enable_web_search` 控制低置信度/GENERAL 时是否联网。**ChatResponse。** `answer_mode` 可能是 `rag/web_augmented/llm_direct/general`；`confidence` 来自生成节点的 `structured_output`，没有就是 0.0。

## 同步问答 /chat（L57–124）

```python
@router.post("/chat", response_model=ChatResponse)
async def chat(req: ChatRequest,
               current_user: dict = Depends(get_current_user)):
    graph = build_qa_graph()
    thread_id = build_thread_id(current_user["user_id"], req.session_id)

    initial_state = {
        "messages": [HumanMessage(content=req.message)],
        "student_id": current_user["user_id"],
        "tenant_id": current_user["tenant_id"],
        "session_id": req.session_id,
        "course_id": req.course_id,
        "query_type": "PRECISE",
        "enable_web_search": req.enable_web_search,
        "web_search_results": [],
    }
    config = {
        "configurable": {"thread_id": thread_id},
        "callbacks": [langfuse_handler],
        "metadata": {
            "langfuse_user_id": current_user["user_id"],
            "langfuse_session_id": req.session_id,
        },
    }

    try:
        result = await graph.ainvoke(initial_state, config=config)
    except Exception as e:
        logger.error("chat.invoke_error", error=str(e), exc_info=True)
        raise HTTPException(500, detail={"code": "AGENT_ERROR", "message": str(e)})

    return ChatResponse(
        session_id=req.session_id,
        answer=result.get("answer", ""),
        answer_mode=result.get("answer_mode", "llm_direct"),
        confidence=(result.get("structured_output") or {}).get("confidence", 0.0),
        sources=result.get("sources", []),
        fallback_used=result.get("fallback_used", False),
    )
```

**每次新建图。** `build_qa_graph()` 每次请求都构建图对象；但 `get_memory_saver("qa")` 是单例，checkpointer 不变，所以历史仍然连续。建图开销比复用大，统一入口则通过 Orchestrator 缓存图。

**初始 state。** 必须给 `messages/student_id/tenant_id/session_id`；`query_type` 只是占位，`classify_query` 会覆盖；`web_search_results` 每轮重置，避免上一轮结果污染。

**异常。** 图执行异常 → 500，`detail` 是 `{code, message}`；不会返回 `ChatResponse`。

## SSE 流式 /chat/stream（L133–295）

```python
_GENERATE_NODES = {"generate_rag", "generate_direct", "generate_general"}

_PROGRESS_LABELS = {
    "classify_query": "理解问题中...",
    "hyde_generate": "理解问题中...",
    "multi_query_rewrite": "改写查询中...",
    "retrieve": "召回相关文档...",
    "web_search": "搜索互联网...",
    "generate_general": "思考中...",
}

async def event_generator():
    answer_mode = "llm_direct"
    confidence = 0.0
    sources = []
    try:
        async for event in graph.astream_events(
            initial_state, config=config, version="v2"
        ):
            evt = event["event"]
            node = event.get("metadata", {}).get("langgraph_node", "")

            if evt == "on_chain_start" and node in _PROGRESS_LABELS:
                yield {"data": json.dumps(
                    {"type": "progress", "stage": _PROGRESS_LABELS[node]},
                    ensure_ascii=False)}

            elif (evt == "on_chat_model_stream"
                  and node in _GENERATE_NODES):
                chunk = event["data"].get("chunk")
                if chunk and chunk.content:
                    yield {"data": json.dumps(
                        {"type": "token", "content": chunk.content},
                        ensure_ascii=False)}

            elif evt == "on_chain_end" and node in _GENERATE_NODES:
                output = event["data"].get("output", {})
                if isinstance(output, dict):
                    _mode = output.get("answer_mode")
                    if _mode: answer_mode = _mode
                    _srcs = output.get("sources")
                    if _srcs is not None: sources = _srcs
                    _conf = (output.get("structured_output") or {}).get("confidence")
                    if _conf is not None: confidence = _conf

    except Exception as e:
        logger.error("chat_stream.error", error=str(e), exc_info=True)
        yield {"data": json.dumps(
            {"type": "error", "message": "流式输出异常，请使用普通接口重试"},
            ensure_ascii=False)}
        return

    yield {"data": json.dumps(
        {"type": "meta", "session_id": req.session_id,
         "answer_mode": answer_mode, "confidence": confidence,
         "sources": sources}, ensure_ascii=False)}
    yield {"data": json.dumps({"type": "done"})}

return EventSourceResponse(event_generator())
```

**只推三个节点的 token。** `classify_query`/HyDE/Multi-Query 也可能调 LLM，但它们是内部中间步骤；只把最终答案节点的 token 给前端，避免泄露推理、干扰打字机效果。

**事件顺序。** `progress`（节点开始）→ `token`（生成节点流）→ `meta`（结束后一次性）→ `done`；异常时只推 `error` 并 `return`，不再推 `meta/done`。

**meta 来源。** `on_chain_end` 的 `output` 里取 `answer_mode/sources/structured_output.confidence`；缺失就保留默认值（`llm_direct/[]/0.0`）。

## 历史 /sessions/{id}/history（L306–414）

```python
@router.get("/sessions/{session_id}/history", response_model=HistoryResponse)
async def get_session_history(session_id: str,
                              current_user: dict = Depends(get_current_user)):
    student_id = current_user["user_id"]
    thread_id = build_thread_id(student_id, session_id)

    summary = None
    try:
        async with AsyncSessionLocal() as db_session:
            result = await db_session.execute(
                sa_text("SELECT summary FROM qa_sessions "
                        "WHERE thread_id = :tid AND student_id = :sid"),
                {"tid": thread_id, "sid": student_id},
            )
            row = result.fetchone()
            if row: summary = row[0]
    except Exception as e:
        logger.warning("get_history.db_error", error=str(e))

    messages = []
    total_turns = 0
    try:
        graph = build_qa_graph()
        state = await graph.aget_state(config)
        if state and state.values:
            for msg in state.values.get("messages", []):
                content = (msg.text if hasattr(msg, "text") and not callable(msg.text)
                           else str(msg.content))
                if isinstance(msg, LCHuman):
                    messages.append(SessionMessage(role="user", content=content, created_at=""))
                elif isinstance(msg, LCAi):
                    messages.append(SessionMessage(role="assistant", content=content, created_at=""))
            total_turns = sum(1 for m in messages if m.role == "user")
    except Exception as e:
        logger.warning("get_history.checkpoint_error", error=str(e))

    return HistoryResponse(session_id=session_id, messages=messages,
                           summary=summary, total_turns=total_turns)
```

**两处数据源。** 摘要来自 PostgreSQL `qa_sessions.summary`；消息来自 LangGraph checkpoint 的 `aget_state`。两个查询都带 `student_id`/`thread_id`，避免越权读别人的会话。

**容错。** 摘要查询失败 → warning，summary=None；checkpoint 读取失败 → warning，messages=[]；接口仍返回 200，前端显示“暂无历史”。**`created_at` 为空。** 当前没有从 checkpoint 取时间戳，`SessionMessage.created_at` 固定 `""`；前端要显示时间需要另存/补字段。

## 面试题

### 题 1 · 为什么 SSE 只推三个生成节点的 token？

**面试官问法。** `_GENERATE_NODES` 只有 `generate_rag/generate_direct/generate_general`。`classify_query`、`hyde_generate`、`multi_query_rewrite` 也会调 LLM，为什么它们的 token 不推？如果推了会怎样？`meta` 和 `done` 在异常时还会推吗？

**口述答案。** 只有最终答案生成节点的 token 该给用户看；分类/HyDE/Multi-Query 是内部中间步骤，推出去会泄露内部推理、干扰前端打字机效果，也可能把“策略判断”误显示成答案。异常时推 `error` 后 `return`，不会再推 `meta/done`；前端应把 `error` 当失败，而不是等 `done`。

**展开推导。**

1. `astream_events` 的 `on_chat_model_stream` 会在所有 LLM 调用上触发；用 `node in _GENERATE_NODES` 过滤。
2. `on_chain_start` 只对 `_PROGRESS_LABELS` 里的节点推进度。
3. `on_chain_end` 只从生成节点提取 `answer_mode/sources/confidence`。
4. 异常 → `error` + `return`；正常 → `meta` + `done`。

| 事件 | 触发节点 | 前端用途 |
|---|---|---|
| progress | classify/hyde/multi_query/retrieve/web_search | 加载提示 |
| token | generate_* | 打字机 |
| meta | 生成节点结束 | 置信度/来源 |
| error | 任意异常 | 错误提示 |
| done | 正常结束 | 隐藏加载 |

**递进追问。**

**追问 1 · 如果 `on_chain_end` 的 output 没有 `structured_output`，confidence 是多少？** 初始 0.0；只有存在 `structured_output.confidence` 才覆盖。`generate_direct/general` 没写这个字段时，前端看到 0.0，不代表检索失败。

**追问 2 · 客户端断开，`meta/done` 会怎样？** 生成器被取消，后续 `yield` 不执行；已经推的 token 还在客户端。服务端应把这次回答标记为“部分完成”，不要当完整。

**常见误答。** “SSE 会把所有 LLM token 都推给前端。” 不会，只推三个生成节点。

### 题 2 · 每次请求都 `build_qa_graph()`，会丢记忆吗？历史和摘要是从哪来的？

**面试官问法。** `/chat` 和 `/chat/stream` 每次都 `build_qa_graph()`，`get_history` 也建图。新建图对象会不会清空 checkpoint？历史和摘要分别从哪读？为什么两个查询都要带 `student_id`？

**口述答案。** 不会丢记忆。`build_qa_graph()` 新建的是图对象，但 `get_memory_saver("qa")` 返回同一个 checkpointer；记忆存在 checkpointer 里，不在图对象上。历史从 LangGraph checkpoint 的 `aget_state` 读；摘要从 PostgreSQL `qa_sessions.summary` 读。两个查询都带 `student_id`/`thread_id`，防止读别人的会话。

**展开推导。**

1. `build_qa_graph` 里 `checkpointer = get_memory_saver("qa")`；该函数按 agent_type 缓存 saver，返回同一实例。
2. 图对象只保存节点/边；state 存在 checkpointer，按 `thread_id` 索引。
3. `aget_state(config)` 返回该 thread 的最新 state；`state.values["messages"]` 是消息列表。
4. 摘要单独存 `qa_sessions`，因为它是跨轮压缩结果，不适合每次从消息重算。

| 数据 | 来源 | 键 |
|---|---|---|
| 消息历史 | checkpoint `aget_state` | thread_id |
| 摘要 | PostgreSQL `qa_sessions.summary` | thread_id + student_id |
| 轮数 | messages 里 role=user 的条数 | — |

**递进追问。**

**追问 1 · 如果 checkpointer 是 MemorySaver，重启后历史还在吗？** 不在；MemorySaver 只在进程内。配置 `LANGGRAPH_CHECKPOINT_URL` 用 AsyncPostgresSaver 才能跨重启。

**追问 2 · 为什么 `created_at` 是空字符串？** 当前只从 checkpoint 取内容/角色，没有取时间戳；要显示时间，需要在消息里存时间或另建表。

**常见误答。** “新建图对象会清空记忆。” 图对象和 checkpointer 是两回事；记忆在 checkpointer。
