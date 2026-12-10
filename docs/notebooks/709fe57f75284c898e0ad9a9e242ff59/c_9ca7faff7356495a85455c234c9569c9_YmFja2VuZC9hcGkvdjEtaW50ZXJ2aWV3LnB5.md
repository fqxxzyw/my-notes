# backend/api/v1/interview.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/interview.py`，共 703 行。它在 `backend/api/router.py` 以 `/interview` 聚合，最终挂在 `/api/v1` 下，共 5 个接口：

| 方法 | 路径 | 作用 | 典型状态码 |
|---|---|---|---|
| POST | `/api/v1/interview/sessions` | 创建会话并同步拿开场白 | 201 / 422 / 500 |
| POST | `/api/v1/interview/sessions/{id}/chat` | 学员发一句，同步拿面试官回复 | 200 / 404 / 500 |
| GET | `/api/v1/interview/sessions/{id}/report` | 查完整报告 | 200 / 400 / 404 |
| GET | `/api/v1/interview/sessions` | 本人最近 50 场 | 200 |
| POST | `/api/v1/interview/sessions/{id}/chat/stream` | SSE 流式回复 | 200(SSE) / 404 / 422 |

前置知识：

- 面试是**实时多轮对话**，与考试的后台异步不同：`start_session` 和 `chat` 都同步 `await _graph.ainvoke(...)`，等图跑完才返回。
- 图在 `build_interview_graph()` 里编译，节点链是 `load_context → check_stage → (evaluate_answer → generate_response | generate_report → save_report) → save_memory`，checkpointer 为 `get_memory_saver("interview")`。
- 所有接口 `Depends(get_current_user)`：无/坏 Token → 401。代码不检查 `role`，也不产生 403。
- 每轮只传增量 `messages`，完整 State 由 checkpoint 按 `thread_id` 恢复。

## 模块级图与请求模型（L47–82）

```python
_graph = build_interview_graph()

class StartSessionRequest(BaseModel):
    target_position: str
    resume_review_id: str | None = None

class ChatRequest(BaseModel):
    message: str
```

**图只编译一次。** 与 `exam.py` 一样，`_graph = build_interview_graph()` 在模块导入时执行；而 `init_checkpoint_pool()` 在 `lifespan` 里才执行。按导入顺序推导，这里很可能绑定的是进程内 `MemorySaver`，即使配置了 `LANGGRAPH_CHECKPOINT_URL`。实际行为取决于启动顺序；未实测。后果是多 worker/重启后 checkpoint 可能找不到。

**422 的来源。** `StartSessionRequest.target_position` 必填，缺失 → 422；`ChatRequest.message` 必填，缺失 → 422。两者都不进入函数体。`resume_review_id` 可选。

**辅助函数 `_get_last_ai_message`（L68–82）。**

```python
for msg in reversed(messages):
    if isinstance(msg, AIMessage):
        content = msg.content
        if isinstance(content, list):
            return "".join(
                p.get("text", "") if isinstance(p, dict) else str(p)
                for p in content
            )
        return str(content)
return "面试已开始，请等待面试官回应..."
```

从后往前找最后一条 `AIMessage`；内容可能是字符串或多模态片段列表。没有 AI 消息时返回兜底文案，避免接口返回空字符串。

## 创建会话 /sessions（L89–235）

```python
@router.post("/sessions", status_code=201)
async def start_session(
        req: StartSessionRequest,
        current_user: dict = Depends(get_current_user),
    ):
```

### 写数据库（L104–150）

```python
student_id = current_user["user_id"]
tenant_id  = current_user["tenant_id"]
session_id = str(uuid.uuid4())
thread_id  = build_thread_id(student_id, session_id)

async with AsyncSessionLocal() as session:
    await session.execute(
        text("""
            INSERT INTO interview_sessions
            (id, tenant_id, student_id, session_id, thread_id,
             target_position, resume_review_id, status)
            VALUES
            (:id, :tenant_id, :student_id, :session_id, :thread_id,
             :target_position, :resume_review_id, 'in_progress')
        """),
        {
            "id": str(uuid.uuid4()),
            ...
        },
    )
    await session.commit()
```

**两个 UUID 不是同一个。** 数据库主键 `id` 是另行生成的 UUID；对外和后续请求使用的是 `session_id`；`thread_id` 是 `student_{student_id}_session_{session_id}`。三者都写进表里。

**落库时机。** 先 commit 数据库记录，再跑图。两者**不在同一个事务**里。**`resume_review_id` 不校验归属**：这里只检查它是否传了，`load_context_node` 里 `_fetch_resume` 也只按 `id` 查 `resume_reviews`（`backend/agents/interview/nodes.py` L167–177），没有 `student_id` 条件。因此传入别人的简历审查 ID，可能把别人的项目/技能带进自己的面试。这是按节点代码推导的隐私缺口。

### 首轮 State（L155–201）

```python
initial_state = {
    "messages": [HumanMessage(content="[开始面试]")],
    "student_id": student_id,
    "tenant_id": tenant_id,
    "session_id": session_id,
    "target_position": req.target_position,
    "resume_review_id": req.resume_review_id,
    "resume_projects": [],
    "resume_skills": [],
    "current_stage": InterviewStage.WARMUP.value,
    "stage_turn_count": 0,
    "total_turn_count": 0,
    "max_turns": 40,
    "question_bank": [],
    "current_question": None,
    "projects_asked": [],
    "last_answer_quality": "adequate",
    "followup_count": 0,
    "existing_summary": None,
    "should_summarize": False,
    "report": None,
    "fallback_used": False,
    "structured_output": None,
}
```

首轮必须给全 22 个字段，因为 checkpoint 还不存在；后续 `/chat` 只传增量。`messages` 里放 `[开始面试]` 是触发信号，`load_context` 看到它就按首轮初始化。`max_turns=40` 是硬上限；`current_stage` 从 `warmup` 开始。

### 同步跑图与 201 响应（L208–235）

```python
config = build_config(student_id, session_id)
result = await _graph.ainvoke(initial_state, config=config)
messages = result.get("messages", [])
opening_msg = _get_last_ai_message(messages)

return {
    "session_id": session_id,
    "target_position": req.target_position,
    "status": "in_progress",
    "message": opening_msg,
}
```

**为什么是 201 而不是 202。** 201 表示「已创建资源」；这里不仅插入了会话记录，还同步等出了开场白，响应里能直接给前端第一句话，所以不用 202。对比考试 `/submit`：批改在后台跑，立即返回 202。

**没有 try/except。** `_graph.ainvoke` 里的 LLM/解析异常会直接冒泡成 500。此时数据库记录**已经提交**，状态是 `in_progress`，但 checkpoint 可能没有或只有部分，形成一条「有会话、没开场白」的记录。代码没有回滚或标记失败。`_get_last_ai_message` 的兜底文案只能处理「图跑完但没有 AI 消息」，处理不了图抛异常。

## 聊天 /sessions/{id}/chat（L255–361）

### 会话归属校验（L279–296）

```python
SELECT session_id
FROM interview_sessions
WHERE session_id = :session_id
  AND tenant_id = :tenant_id
  AND student_id = :student_id
```

三个条件同时匹配才继续；查不到 → 404「面试会话不存在」。所以学员 A 用自己的 Token 访问学员 B 的 `session_id`，会 404。

### 增量 State 与恢复（L299–322）

```python
config = build_config(student_id, session_id)

state_update = {
    "messages": [HumanMessage(content=req.message)],
    "student_id": student_id,
    "session_id": session_id,
    "tenant_id": tenant_id,
}

result = await _graph.ainvoke(state_update, config=config)
```

**只传增量。** 完整 State 由 checkpointer 按 `thread_id` 恢复；`messages` 使用 `add_messages` 语义追加。显式再带 `student_id/session_id/tenant_id` 是为了在 checkpoint 丢失时至少还有关键字段，避免图直接缺键。

**checkpoint 丢失时的行为（按代码推导）。** 各节点大量使用 `state.get(..., 默认值)`，例如 `total_turn_count` 默认 0、`max_turns` 默认 40。所以缺 checkpoint 时图很可能把这一轮当成首轮重新初始化，而不是必然报错；结果是历史丢失、题库重新加载。是否真的如此取决于节点分支，未实测。

### 响应与结束报告（L324–361）

```python
current_stage = result.get("current_stage", InterviewStage.WARMUP.value)
total_turns = result.get("total_turn_count", 0)
is_finished = (current_stage == InterviewStage.FINISHED.value)
reply = _get_last_ai_message(result.get("messages", []))

response = {
    "session_id": session_id,
    "reply": reply,
    "current_stage": current_stage,
    "total_turns": total_turns,
    "is_finished": is_finished,
}

if is_finished:
    report = result.get("report") or {}
    response["report_summary"] = {
        "overall_score": report.get("overall_score", 0),
        "strengths": report.get("strengths", []),
        "improvements": report.get("improvements", []),
    }
```

**`is_finished` 的唯一判定。** `current_stage == "finished"`。结束时只附 3 个字段的摘要；完整 7 字段报告要调 `/report`。图异常同样没有捕获 → 500。

## 报告 /sessions/{id}/report（L375–447）

```python
SELECT session_id, target_position, status,
       overall_score, report, finished_at
FROM interview_sessions
WHERE session_id = :session_id AND student_id = :student_id
```

**404。** 查不到（不存在或不属于本人）→ 404「面试记录不存在」。**400。** `status != "finished"` → 400「面试尚未结束，报告生成中」。注意这里**没有** `tenant_id` 条件，只按 `session_id + student_id`。

**JSONB 的三种形态。**

```python
raw_report = row["report"]
if isinstance(raw_report, dict):
    report = raw_report
elif raw_report:
    report = json.loads(raw_report)
else:
    report = {}
```

`report` 可能被驱动解析成 dict、是 JSON 字符串、或 None。坏 JSON 字符串会让 `json.loads` 抛异常 → 500（未捕获）。

**返回 9 个键：** `session_id/target_position/overall_score/dimensions/strengths/improvements/overall_comment/recommended_topics/next_step_advice`（代码注释说它对应 `InterviewReport` 的 7 个字段，但响应字典实际展开为 9 个键）。其中 `overall_score` 来自表列，其余来自 `report` JSON；空值用 `[]`/`""` 兜底。

## 列表 /sessions（L457–503）

```python
SELECT session_id, target_position, overall_score,
       status, finished_at, created_at
FROM interview_sessions
WHERE student_id = :student_id
ORDER BY created_at DESC
LIMIT 50
```

只按 `student_id`，不按租户；返回 `items/total`，`total` 是本次条数。未结束时 `overall_score` 为 `None`；时间字段为空返回 `None`，否则 `.isoformat()`。数据库异常 → 500。

## SSE 流式 /sessions/{id}/chat/stream（L526–699）

### 校验与增量 State（L542–569）

```python
async with AsyncSessionLocal() as db:
    result = await db.execute(
        text("SELECT session_id "
             "FROM interview_sessions "
             "WHERE session_id = :sid "
             "AND tenant_id = :tid"),
        {"sid": session_id, "tid": tenant_id},
    )
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="面试会话不存在")

config = build_config(student_id, session_id)
state_update = {
    "messages": [HumanMessage(content=req.message)],
    "student_id": student_id,
    "session_id": session_id,
    "tenant_id":  tenant_id,
}
```

**和 `/chat` 的关键差异：这里少了 `student_id` 条件。** `/chat` 要求 `session_id + tenant_id + student_id` 三者匹配；`/stream` 只要求 `session_id + tenant_id`。后果：

1. 同租户的另一个学员只要知道 `session_id`，就能通过校验。
2. 之后的 `config` 用**调用者自己的** `student_id` 拼 `thread_id`，不是会话原主人的；因此不会读到原主人的 checkpoint（thread 不同）。
3. 如果这个新 thread 没有 checkpoint，图可能按首轮初始化（节点用 `.get` 默认值），返回一段新的面试内容，HTTP 仍是 200；也可能因缺少字段/数据库约束报错，取决于实际运行。
4. 数据库记录不会被这次请求归属校验保护；后续落库行为取决于节点 SQL 和唯一约束。按代码推导，这至少是「归属校验不一致」的安全缺口，不是只读越权。

**404 的形态。** 校验在返回 `EventSourceResponse` 之前，所以 404 是普通 JSON 响应，不是 SSE 的 `error` 事件。422（缺 `message`）和 401 同理。

### 事件生成器（L573–691）

```python
async def event_generator():
    try:
        async for event in _graph.astream_events(
            state_update, config=config, version="v2"
        ):
            evt = event["event"]
            node = event.get("metadata", {}).get("langgraph_node", "")

            if (evt == "on_chat_model_stream"
                and node == "generate_response"):
                chunk = event["data"].get("chunk")
                if chunk and chunk.content:
                    yield {"data": json.dumps(
                        {"type": "token", "content": chunk.content},
                        ensure_ascii=False)}
        ...
```

**只透传 `generate_response` 的 token。** `check_stage/evaluate_answer/generate_report` 等节点即使调 LLM，token 也不外发；前端只看到面试官最终回复。`ensure_ascii=False` 保留中文。

**流结束后再读一次 State。** 因为 token 只包含回复文本，前端还不知道阶段、轮数、是否结束，所以：

```python
final = await _graph.aget_state(config)
state = final.values if final else {}
current_stage = state.get("current_stage", InterviewStage.WARMUP.value)
total_turns = state.get("total_turn_count", 0)
is_finished = (current_stage == InterviewStage.FINISHED.value)
reply = _get_last_ai_message(state.get("messages", []))

done_payload = {
    "type": "done",
    "reply": reply,
    "current_stage": current_stage,
    "total_turns": total_turns,
    "is_finished": is_finished,
}
if is_finished:
    report = state.get("report", {})
    done_payload["report_summary"] = {
        "overall_score": report.get("overall_score", 0),
        "strengths": report.get("strengths", []),
        "improvements": report.get("improvements", []),
    }
yield {"data": json.dumps(done_payload, ensure_ascii=False)}
```

**`done.reply` 是兜底完整文本。** 前端已经通过 token 逐字收到；如果漏了 token，可以用 `done.reply` 覆盖。`final` 为 `None` 时用空字典，`reply` 会落到 `_get_last_ai_message` 的兜底文案。

**一个和 `/chat` 不一致的细节。** `/chat` 取报告写的是 `result.get("report") or {}`，而这里写的是 `state.get("report", {})`。如果 `report` 键存在但值是 `None`，`.get` 会返回 `None`，随后 `report.get(...)` 抛 `AttributeError`，被外层 `except` 转成 `error` 事件。正常情况下 `generate_report` 会写入 dict，所以这条路径只在状态异常时出现，按代码推导。

**异常路径。**

```python
except Exception as e:
    logger.error(...)
    yield {"data": json.dumps(
        {"type": "error", "message": "流式输出异常，请重试"},
        ensure_ascii=False)}
```

`try` 包住了 `astream_events` 和 `aget_state`。异常时只推 `error`，**不会再推 `done`**；这与 `unified_chat.py` 的 qa 分支（`error` 后外层还会补 `done`）不同。SSE 的 HTTP 状态仍是 200，数据库状态也不会因为流失败而改变。

## 状态码与失败路径汇总

| 场景 | 结果 |
|---|---|
| 缺 `target_position` / `message` | 422 |
| 无/坏 Token | 401（所有接口） |
| `/chat` 会话不在本租户或不属于本人 | 404 |
| `/stream` 会话不在本租户（不校验本人） | 404；同租户他人可通过 |
| `/report` 记录不存在/不属于本人 | 404 |
| `/report` 面试未结束 | 400 |
| `start_session` 成功 | 201 |
| `chat` / `report` / 列表成功 | 200 |
| `chat/stream` 成功 | 200 + `token* → done` |
| `chat/stream` 流内异常 | 200 + `token* → error`（无 `done`） |
| `/chat` 或 `/sessions` 图/LLM 异常 | 500（未捕获） |
| `start_session` 图异常 | 500，数据库已留 `in_progress` 记录 |
| 403 | 本文件不产生 |

## 面试题

### 题 1 · `/chat` 和 `/chat/stream` 的会话归属校验有什么区别？会带来什么后果？

**面试官问法。** `/sessions/{id}/chat` 的 SQL 有三个条件，`/chat/stream` 只有两个。少了哪个？同租户的另一个学员拿到别人的 `session_id` 调用 `/stream` 会怎样？会读到原主人的对话 checkpoint 吗？如果不会，为什么仍然是问题？

**口述答案。** `/chat` 校验 `session_id + tenant_id + student_id`；`/stream` 只校验 `session_id + tenant_id`，少了 `student_id`。同租户的另一个学员可以绕过校验。但 `config` 的 `thread_id` 用调用者自己的 `student_id` 拼，所以不会读到原主人的 checkpoint；如果新 thread 没有存档，图可能按首轮初始化，返回 200 和一段新对话，也可能因缺字段/数据库约束失败。问题在于归属校验不一致：它允许未授权用户消费/续写一个不属于自己的会话，并可能产生归属混乱的落库记录，具体影响取决于节点 SQL 和唯一约束。

**展开推导。**

1. `/chat` L279–296 的 WHERE 有 `session_id/tenant_id/student_id`。
2. `/stream` L546–554 的 WHERE 只有 `session_id/tenant_id`。
3. 两者都用 `build_config(student_id, session_id)`，`student_id` 来自当前 Token。
4. `thread_id` 格式 `student_{调用者}_session_{目标 session}`，与受害者的 thread 不同。
5. 没有 checkpoint 时，节点大量 `.get(默认值)`，可能按首轮跑；是否报错取决于节点与表约束，按代码推导。
6. 数据库里那条 `interview_sessions` 记录仍属于原学员，但本次请求没有被拦住。

| 接口 | WHERE 条件 | 他人同租户调用 |
|---|---|---|
| `/chat` | session + tenant + student | 404 |
| `/chat/stream` | session + tenant | 通过校验，进入图 |

**递进追问。**

**追问 1 · 如果两个学员同时用同一个 `session_id`，会串话吗？** 正常情况下不会共享 checkpoint，因为 `thread_id` 含各自的 `student_id`；但会在同一 `session_id` 下产生两条不同 thread 的状态，数据库归属可能混乱。

**追问 2 · 怎么修？** 在 `/stream` 的查询里补 `AND student_id = :student_id`，与 `/chat` 保持一致；同时把 `student_id` 参数传入 SQL。更彻底的做法是统一写一个会话归属校验函数。

**常见误答。** 「`/stream` 也会 404，因为图里会校验 student_id。」不会；校验只发生在进入图之前的这条 SQL，图本身不会拿数据库记录做归属判断。

### 题 2 · 为什么创建面试返回 201，而考试提交返回 202？图失败会留下什么？

**面试官问法。** `start_session` 用 `status_code=201`，`exam.py` 的 `/submit` 用 `202`。两者都在写数据库，为什么状态码不同？`start_session` 的数据库写入和图执行在同一个事务里吗？如果 `_graph.ainvoke` 抛异常，数据库里会留下什么？用户重试会怎样？

**口述答案。** 201 表示资源已创建且请求已同步完成：这里不仅插入了 `interview_sessions`，还同步跑完首轮图并拿到开场白，响应里直接返回 `message`。202 表示已接受、后台处理中：考试提交只写记录并 `create_task` 跑图，立即返回 `submission_id`。`start_session` 先 `commit` 数据库，再 `ainvoke`，两者不是一个事务；图异常直接 500，数据库会留下 `status='in_progress'` 但没有开场白/checkpoint 的记录。用户重试会生成新的 `session_id` 和新记录，旧记录成为孤儿。

**展开推导。**

1. `start_session` 生成 `session_id/thread_id`，INSERT 并 `commit`。
2. 构造 22 字段首轮 state，`await _graph.ainvoke(...)` 同步执行。
3. 成功后从 `result["messages"]` 取最后一条 `AIMessage`，返回 201。
4. 没有 try/except；LLM 超时、JSON 解析失败等都会冒泡成 500。
5. 数据库提交早于图执行，无法随图失败回滚。
6. 重试生成新 UUID，不会复用旧记录。

| 接口 | 状态码 | 是否等图 | 失败后的数据库 |
|---|---|---|---|
| `/interview/sessions` | 201 | 等 | 已留 `in_progress` 记录 |
| `/exam/submit` | 202 | 不等 | 回调把 `ai_processing → submitted` |
| `/resume/upload` | 202 | 不等 | 回调把 `processing → failed` |

**递进追问。**

**追问 1 · 怎样避免孤儿会话？** 可以把 INSERT 放到图成功之后，或失败时把记录标成 `failed`/删除；但要注意首轮图需要 DB 里有记录才能写 `save_memory`，所以更现实的是失败补偿。

**追问 2 · 为什么首轮要传全 22 个字段？** checkpoint 还不存在，图没有历史状态可恢复；后续 `/chat` 才能只传 `messages + 三个 ID`。

**常见误答。** 「201 和 202 只是风格差异。」不是；201 表示资源创建并同步完成，202 表示异步接受，前端对两者的轮询/渲染策略不同。

### 题 3 · SSE 为什么推完 token 还要读一次 `aget_state`？异常时事件序列是什么？

**面试官问法。** `chat_stream` 只把 `generate_response` 的 token 推给前端，为什么流结束后还要 `final = await _graph.aget_state(config)`？`done` 里为什么又带一份完整 `reply`？如果 `astream_events` 或 `aget_state` 抛异常，前端会收到 `done` 吗？如果 404 呢？

**口述答案。** token 只包含面试官回复的文本，前端不知道当前阶段、总轮数、是否结束、报告摘要；流结束后从 checkpoint 读最终 State，把这些字段打包成 `done`。`done.reply` 是完整文本，用于前端漏 token 时兜底覆盖。异常时 `except` 只推 `error`，不会再推 `done`；HTTP 状态仍是 200。404 发生在返回 `EventSourceResponse` 之前，是普通 JSON 404，不是 SSE 事件。

**展开推导。**

1. `astream_events` 的 `on_chat_model_stream` 只过滤 `node == "generate_response"`。
2. 循环结束后 `aget_state(config)` 取该 thread 的最新快照。
3. `state.get("current_stage"/"total_turn_count"/"report")` 组装 `done`。
4. `is_finished` 为真时追加 3 字段 `report_summary`。
5. 任意异常跳到 `except`，`yield error` 后生成器结束；没有 `done`。
6. 404/422/401 都在 `EventSourceResponse` 之前抛出。

| 场景 | 事件序列 |
|---|---|
| 正常、未结束 | `token* → done`（无 `report_summary`） |
| 正常、已结束 | `token* → done`（含 `report_summary`） |
| 流内异常 | `token* → error`，无 `done` |
| 会话不存在 | HTTP 404，JSON，不是 SSE |
| 缺 `message` | HTTP 422 |

**递进追问。**

**追问 1 · 为什么 `generate_report` 的 token 不推？** 报告是结构化 JSON，逐字推给前端既不可读也不便于渲染；前端需要的是最终 `report_summary` 和 `/report` 的完整结构。

**追问 2 · 客户端中途断开会怎样？** 生成器被取消，后续 `yield` 不执行，`done` 不会到达；但 `astream_events` 已经推进的图状态可能已写入 checkpoint，数据库状态不变，用户重试时可能从已推进的状态继续。是否发生取决于取消时机，按代码推导。

**常见误答。** 「`error` 之后一定还有 `done`。」在这个接口里没有；`except` 只推 `error`。这一点与 `unified_chat.py` 的 qa 分支不同。
