# backend/agents/interview/graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/interview/graph.py`，共 80 行。它把面试 Agent 的 7 个节点装进 `StateGraph`，用一条条件边区分“正常对话”和“生成报告”两条路径，并绑定 checkpointer 支持多轮对话。

和 resume 图的核心区别：

| 维度 | resume | interview |
|---|---|---|
| 拓扑 | 8 节点直线 | 7 节点 + 1 个条件分支 |
| 状态持久化 | 无 checkpointer | `get_memory_saver("interview")` |
| 一次调用 | 跑完整条审查 | 只跑当前一轮 |
| 用户输入 | 初始 State 全量 | 每轮增量 `messages` |
| 报告 | 每次必生成 | 仅 `FINISHED` 路径生成 |

前置知识：`StateGraph` 条件边、`compile(checkpointer=...)`、LangGraph 的 `thread_id` 恢复、`MemorySaver`/`AsyncPostgresSaver`。外部 checkpointer/数据库的真实行为未实测；涉及恢复、UPSERT 和状态可见性的结论按代码推导，实际取决于部署配置与服务实现。

## 条件路由（L19–L27）

```python
def _route_after_check_stage(state: InterviewState) -> str:
    if state.get("current_stage") == InterviewStage.FINISHED.value:
        return "generate_report"
    return "evaluate_answer"
```

路由只读一个字段：`current_stage`。`check_stage_node` 负责把阶段推进到 `FINISHED`，路由只做二选一：

- `finished` → `generate_report`；
- 其他（`warmup`/`tech_base`/`project`/`closing`）→ `evaluate_answer`。

条件边的返回值必须是映射表里的 key，见 L56–L63：

```python
builder.add_conditional_edges(
    "check_stage",
    _route_after_check_stage,
    {
        "generate_report": "generate_report",
        "evaluate_answer": "evaluate_answer",
    },
)
```

`check_stage` 在以下情况返回 `FINISHED`：

1. 总轮数 `total_turn_count >= max_turns - 2`；
2. 学员最后一条消息命中结束关键词（`结束面试`、`不想继续` 等）；
3. `CLOSING` 阶段满 2 轮；
4. 其他阶段满足推进条件，且下一阶段是 `FINISHED`（正常不会，因为 `_next_stage` 从 `closing` 才到 `finished`）。

注意：`check_stage` 在 `evaluate_answer` 之前执行。也就是说，当前轮的学员消息先参与“是否结束”的判断，再参与“是否评估”。如果这一轮触发了结束，`evaluate_answer` 不执行，`total_turn_count` 不 +1。

## 图构建（L30–L80）

### 节点注册（L40–L49）

```python
builder = StateGraph(InterviewState)

builder.add_node("load_context", load_context_node)
builder.add_node("check_stage", check_stage_node)
builder.add_node("evaluate_answer", evaluate_answer_node)
builder.add_node("generate_response", generate_response_node)
builder.add_node("generate_report", generate_report_node)
builder.add_node("save_report", save_report_node)
builder.add_node("save_memory", save_memory_node)
```

7 个节点与职责：

| 节点 | 是否调 LLM | 是否读 DB | 是否写 DB | 主要输出 |
|---|---|---|---|---|
| `load_context` | 首轮出题时 | 是（简历/题库/摘要） | 否 | 初始化字段、题库、简历联动 |
| `check_stage` | 否 | 否 | 否 | `current_stage`/计数 |
| `evaluate_answer` | 是（非 WARMUP） | 否 | 否 | `last_answer_quality`/计数 |
| `generate_response` | 是 | 否 | 否 | `messages`/题目字段 |
| `generate_report` | 是（结构化） | 否 | 否 | `report`/`structured_output` |
| `save_report` | 否 | 否 | 是（UPDATE） | 无 |
| `save_memory` | 摘要压缩时 | 是（摘要） | 是（UPSERT） | 无 |

### 固定边（L51–L53）

```python
builder.add_edge(START, "load_context")
builder.add_edge("load_context", "check_stage")
```

每轮都从 `load_context` 开始，再进入 `check_stage`。`load_context` 在非首轮只刷新 `existing_summary`，但仍然是固定入口；这保证摘要能及时从 DB 回到 State。

### 正常对话路径（L65–L70）

```python
builder.add_edge("evaluate_answer", "generate_response")
builder.add_edge("generate_response", "save_memory")
builder.add_edge("save_memory", END)
```

顺序是“先评估，再生成回应，最后保存记忆”。`save_memory` 每轮都执行，负责按需压缩摘要 + UPSERT `interview_sessions`。

### 报告路径（L72–L76）

```python
builder.add_edge("generate_report", "save_report")
builder.add_edge("save_report", "save_memory")
```

报告路径也以 `save_memory` 结束。两条路径在 `save_memory → END` 汇合，所以 `save_memory` 必须同时兼容：

- 正常对话轮：`report` 可能为 None，`should_summarize` 由 `generate_response` 计算；
- 报告轮：`report` 已生成，`save_report` 先把 `status` 改成 `finished`，然后 `save_memory` UPSERT 摘要。`save_memory` 的 `ON CONFLICT` 只更新 `summary`（正式版 L1239–L1241），不会把 `status` 改回 `in_progress`，所以顺序不能反。

如果把 `save_memory` 放在 `save_report` 前面，报告轮的 `status` 会先被 UPSERT 成 `in_progress`（仅插入时；冲突时只更新 summary），最终 `save_report` 再改 `finished`，结果也能对，但依赖具体 SQL；当前顺序更清晰。

### checkpointer（L78–L80）

```python
checkpointer = get_memory_saver("interview")
return builder.compile(checkpointer=checkpointer)
```

`get_memory_saver` 优先返回 `AsyncPostgresSaver`（配置了 `LANGGRAPH_CHECKPOINT_URL`），否则降级 `MemorySaver`。它的作用是：

- 按 `thread_id` 保存每轮结束后的完整 State；
- 下一轮 API 只传 `messages` + 三个 ID，LangGraph 自动恢复其余字段；
- `MemorySaver` 进程重启即丢；`AsyncPostgresSaver` 可跨进程恢复，但需要 checkpoint 表已初始化。

`thread_id` 由 `build_thread_id(student_id, session_id)` 生成（`core/memory.py` L181–L190），格式 `student_{student_id}_session_{session_id}`，与 API 的 `build_config` 一致。

## 一次 HTTP 请求如何跑这张图

### 首轮 `POST /sessions`

API 构造全量 22 字段（`v1/interview.py` L155–L201），`messages=[HumanMessage("[开始面试]")]`，`total_turn_count=0`，然后 `graph.ainvoke(initial_state, config)`：

```text
START → load_context（首轮初始化）
      → check_stage（warmup，stage_turns=0，不推进）
      → evaluate_answer（total=0 或 warmup，跳过评估，计数 +1）
      → generate_response（warmup 开场白）
      → save_memory → END
```

### 后续 `POST /sessions/{id}/chat`

API 只传：

```python
{
    "messages": [HumanMessage(content=req.message)],
    "student_id": student_id,
    "session_id": session_id,
    "tenant_id": tenant_id,
}
```

`add_messages` 把新消息追加到恢复的历史；其余字段从 checkpoint 恢复。每轮结束后 checkpoint 更新，下一轮继续。

### 结束轮

当 `check_stage` 返回 `FINISHED`，路由走报告路径：

```text
check_stage → generate_report → save_report → save_memory → END
```

API 的 `/chat` 在结果里看到 `is_finished=True`，并从 `result["report"]` 取摘要返回（`v1/interview.py` L348–L359）。

## 执行前状态 → 条件命中 → 执行后状态

### 正常轮

**执行前**：checkpoint 里有上一轮的 `current_stage`/`stage_turn_count`/`current_question`/`followup_count` 等，加上本轮新 `HumanMessage`。

**条件命中**：

- `check_stage` 是否推进：看 `stage_turn_count` 与 `STAGE_MIN_TURNS`/`STAGE_MAX_TURNS`，以及 `_check_advance_condition`；
- `evaluate_answer` 是否跳过：`total_turns==0` 或 `stage==warmup`；
- `generate_response` 走哪个子函数：`current_stage`；再按 `last_answer_quality`/`followup_count`/`current_question` 决定追问或换题。

**执行后**：

- `messages` 追加一条 `AIMessage`；
- `last_answer_quality`、`total_turn_count`、`stage_turn_count` 更新；
- 可能更新 `current_question`、`question_bank`、`projects_asked`、`followup_count`；
- `should_summarize` 可能为 True；
- `save_memory` 可能写摘要。

### 报告轮

**执行前**：`check_stage` 已把 `current_stage` 设为 `finished`；`messages` 含完整对话；`existing_summary` 可能非空。

**执行中**：

- `generate_report` 取最近 40 条 Human/AI 消息，拼 `conversation_text[:4000]`，调结构化 LLM；
- 失败三次后用硬编码报告；
- `save_report` UPDATE `interview_sessions`，`status='finished'`；
- `save_memory` 可能压缩摘要并 UPSERT。

**执行后**：`report`、`structured_output`、`messages`（结束通知）写入 State；数据库 `report`/`overall_score`/`status`/`finished_at` 更新。

## 异常与降级

| 位置 | 异常处理 | 图是否继续 | 调用方感知 |
|---|---|---|---|
| `load_context` 简历读取失败 | 捕获，返回空 | 是 | 无简历联动 |
| `load_context` 题库 DB 失败 | 捕获，返回 `[]` | 是 | 题库可能为空 |
| `load_context` LLM 出题失败 | 捕获，返回 `[]` | 是 | 只剩 DB 题 |
| `check_stage` | 纯逻辑，无 I/O | — | — |
| `evaluate_answer` Think 失败 | 捕获，继续主评估 | 是 | 质量标签仍生成 |
| `evaluate_answer` 主评估失败 | 捕获，`adequate` | 是 | 不追问 |
| `generate_response` LLM 失败 | **未捕获** | 否 | 图异常，API 500/重试 |
| `generate_report` LLM 失败 | 三次重试 + 兜底报告 | 是 | 报告存在但 `dimensions` 空 |
| `save_report` DB 失败 | 捕获，rollback，不抛 | 是 | 图成功，但 `/report` 仍 400 |
| `save_memory` 压缩失败 | 捕获，保留旧摘要 | 是 | 摘要可能过期 |
| `save_memory` DB 失败 | 捕获，rollback，不抛 | 是 | 摘要未落库 |

`generate_response` 的 LLM 异常没有节点内兜底，这是和 `evaluate_answer` 的重要区别：评估失败可以降级成 `adequate`，但回应生成失败没有内容可返回，异常会冒泡到图；Orchestrator 的 `with_retry` 可能重试，API 路径则直接失败。

## 设计取舍

| 设计 | 好处 | 代价 |
|---|---|---|
| 每轮跑完整图 | 每轮都刷新摘要、统一入口 | 即使只发一句话也要过 7 个节点（部分节点快速返回） |
| 条件边只有两条 | 拓扑简单 | 阶段推进逻辑全压在 `check_stage` 里，节点很重 |
| 报告也走图 | 复用 checkpointer、一次请求完成 | 报告 LLM 慢，面试结束那一轮延迟高 |
| checkpointer 可降级 | 无 PG 也能开发 | `MemorySaver` 重启丢状态，多进程不共享 |

## 面试题

### 题 1 · 为什么 `check_stage` 在 `evaluate_answer` 之前？如果反过来会怎样？

**面试官问法。** 拓扑是 `load_context → check_stage → evaluate_answer → generate_response`。如果把 `check_stage` 放到 `evaluate_answer` 之后，阶段推进的时机会怎样变化？`stage_turn_count` 会在哪个阶段被清零？对第一道技术题有什么影响？

**口述答案。** 当前顺序下，`check_stage` 先根据上一轮累计的 `stage_turn_count` 决定是否推进；推进后清零，`evaluate_answer` 再把新阶段计数 +1。反过来后，`evaluate_answer` 会先把旧阶段计数 +1，`check_stage` 再判断推进；推进时清零，导致新阶段的第一轮计数是 0，`generate_response` 看到的 `stage_turns` 少 1，过渡语和“第一题”路径的触发时机会偏移。

**展开推导。**

1. 当前：第 2 轮开始时 `warmup` 的 `stage_turns=1`，`check_stage` 推进到 `tech_base` 并清零；`evaluate_answer` 在 `tech_base` 下把计数加到 1；`_respond_tech_base` 看到 `stage_turns==1` 且 `current_q=None`，走“评价自我介绍 + 第一题”。
2. 反过来：`evaluate_answer` 先在 `warmup` 下把计数加到 2；`check_stage` 看到 `2>=1` 推进到 `tech_base` 并清零；`generate_response` 看到 `stage_turns==0`。
3. `_respond_tech_base` 的条件是 `stage_turns == 1 and current_q is None`；为 0 时不命中，会落到“未问过题”的下一题路径，用 `ask_with_feedback` 而不是 `INTRO_EVAL_TECH_FIRST_PROMPT`，自我介绍不会被评价。
4. 同时 `check_stage` 的强制结束判断会多看一轮，`max_turns` 边界偏移。

| 顺序 | 推进后 `stage_turn_count` | 第一题路径 | 自我介绍评价 |
|---|---|---|---|
| 当前 | 1 | 命中 `==1` | 有 |
| 反过来 | 0 | 不命中 | 无 |

**递进追问。**

**追问 1 · 当前顺序有没有“多算一轮”的问题？** 有。`check_stage` 用上一轮结束时的计数判断，`evaluate_answer` 再 +1；`STAGE_MIN_TURNS` 的语义是“至少经过几轮”，不是“至少问了几题”。理解这一点才能解释为什么 `TECH_BASE` 的 min=6 但实际可能问 5 题就推进。

**追问 2 · 为什么 `STAGE_MAX_TURNS` 的强制推进不受 `_check_advance_condition` 影响？** L419–L420 先判断 `stage_turns >= stage_max`，命中就直接推进，不再看题库/项目覆盖；这是防止题库太大或项目太多导致阶段卡死。

**常见误答。** “顺序只影响日志，不影响业务。” 阶段计数和第一题路径都依赖顺序。

### 题 2 · 报告路径为什么也要经过 `save_memory`？

**面试官问法。** 报告路径是 `generate_report → save_report → save_memory → END`。`save_report` 已经把报告和 `status='finished'` 写进 `interview_sessions`，为什么还要 `save_memory`？如果去掉它，会丢什么？`save_memory` 会不会把 `status` 改回 `in_progress`？

**口述答案。** `save_memory` 负责两件事：按需压缩摘要、把摘要 UPSERT 回 `interview_sessions`。报告轮也可能触发摘要压缩（`should_summarize` 可能为 True），去掉它会丢掉最后一次摘要更新。正式版的 `ON CONFLICT` 只更新 `summary` 和 `updated_at`（L1239–L1241），不会改 `status`，所以不会把 `finished` 改回 `in_progress`。

**展开推导。**

1. `generate_response` 每轮计算 `should_summarize = should_trigger_summary(messages)`（L683），存入 State。
2. 报告轮不经过 `generate_response`，但 State 里仍保留上一轮的值；`save_memory` 读 `state.get("should_summarize", False)`。
3. 若为 True，`compress_to_summary(messages, summary)` 生成新摘要。
4. `save_memory` 的 INSERT 只在行不存在时发生；行已存在时 `ON CONFLICT (thread_id) DO UPDATE SET summary=..., updated_at=NOW()`，不碰 `status`。
5. `save_report` 先执行，所以 `status='finished'` 已落库；`save_memory` 的冲突更新保留它。
6. 如果反过来（`save_memory` 先），插入时 `status='in_progress'`；冲突时只更新 summary，也不会覆盖已有的 `finished`，但顺序依赖更绕。

| 顺序 | `status` 最终值 | 摘要 |
|---|---|---|
| 当前（report → memory） | `finished` | 可能更新 |
| 反过来 | `finished`（冲突时不改 status） | 可能更新 |
| 去掉 save_memory | `finished` | 最后一次摘要丢失 |

**递进追问。**

**追问 1 · 为什么 `save_memory` 的 UPSERT 不更新 `status`？** 它每轮都执行，如果更新 `status='in_progress'`，会把已完成的面试改回进行中；所以冲突分支只更新摘要。插入分支才写 `in_progress`，用于首轮创建记录。

**追问 2 · 如果 `save_report` 失败但 `save_memory` 成功，会怎样？** `save_report` 捕获异常不抛，图继续；`save_memory` 可能插入/更新摘要，但 `status` 仍是 `in_progress`（如果 `save_report` 的 UPDATE 没成功）。API 的 `/report` 会返回 400“尚未结束”，但 `/chat` 仍返回 `is_finished=True` 和报告摘要。这是一处状态不一致。

**常见误答。** “报告路径不需要摘要，所以 save_memory 是多余的。” 报告轮仍可能触发最后一次压缩，且 `save_memory` 是两条路径的统一收尾。

### 题 3 · 如果没有 checkpointer，面试的 `/chat` 会怎样？

**面试官问法。** `build_interview_graph` 最后 `compile(checkpointer=get_memory_saver("interview"))`。如果去掉 checkpointer，`/chat` 只传 `messages` + 三个 ID，图还能跑吗？`current_stage`、`question_bank`、`followup_count` 会是什么值？会有什么表现？

**口述答案。** 能跑，但每轮都会像首轮一样：`load_context` 看到 `total_turn_count=0`，重新初始化 warmup、重新出题；`check_stage` 从 warmup 开始；`evaluate_answer` 跳过；`generate_response` 每轮都返回开场白。面试永远停在 warmup，无法推进。`question_bank` 每轮重新生成，`followup_count` 每轮为 0。

**展开推导。**

1. `chat` 的 `state_update` 只包含 `messages`、`student_id`、`session_id`、`tenant_id`（L305–L314）。
2. 没有 checkpointer 时，LangGraph 不会恢复上一轮 State；缺失字段用默认值。
3. `load_context` 的 `is_first_turn = state.get("total_turn_count", 0) == 0` 为 True，执行完整初始化：`current_stage=warmup`、计数 0、题库重新生成。
4. `check_stage` 看到 `stage_turns=0`，不推进。
5. `evaluate_answer` 因 `total_turns==0`/warmup 跳过。
6. `generate_response` 走 warmup，返回开场白。
7. 下一轮重复，永远无法进入 tech_base。

| 有 checkpointer | 无 checkpointer |
|---|---|
| 恢复 22 字段 | 只有 4 个字段 |
| 阶段可推进 | 永远 warmup |
| 题库/追问连续 | 每轮重置 |
| 报告可生成 | 永远不会 FINISHED |

**递进追问。**

**追问 1 · 为什么 `start_session` 首轮能跑？** 首轮本来就传全量 22 字段，不依赖 checkpointer；从第二轮开始才需要恢复。

**追问 2 · `MemorySaver` 和 `AsyncPostgresSaver` 在这个场景下行为一样吗？** 对单进程开发一样；多进程/重启后 `MemorySaver` 丢失，`/chat` 会退化成“永远 warmup”。生产必须用 PG saver 或粘性会话。

**常见误答。** “`add_messages` 会把历史存在 State 里，所以不需要 checkpointer。” `add_messages` 只在一次图执行内合并；跨 HTTP 请求的历史必须靠 checkpointer。
