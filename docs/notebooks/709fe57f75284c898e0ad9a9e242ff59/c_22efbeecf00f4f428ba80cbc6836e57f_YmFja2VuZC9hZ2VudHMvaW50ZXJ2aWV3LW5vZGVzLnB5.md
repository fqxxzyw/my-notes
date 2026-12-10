# backend/agents/interview/nodes.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/interview/nodes.py`，共 1261 行。它实现模拟面试 Agent 的 7 个节点和一组内部辅助函数：

| 节点 | 行号 | 职责 |
|---|---|---|
| `load_context_node` | L137–L338 | 首轮初始化、读简历/题库/摘要；非首轮刷新摘要 |
| `check_stage_node` | L347–L437 | 阶段推进/强制结束（纯逻辑） |
| `evaluate_answer_node` | L505–L621 | 评估回答质量，递增轮数 |
| `generate_response_node` | L627–L691 | 按阶段分派，生成面试官回复 |
| `generate_report_node` | L1048–L1142 | 生成五维度报告 |
| `save_report_node` | L1148–L1193 | 报告落库，状态 finished |
| `save_memory_node` | L1199–L1261 | 摘要压缩 + UPSERT 会话 |

辅助函数包括 `_msg_text`、`_generate_questions_by_llm`、`_check_advance_condition`、`_next_stage`、`_get_last_student_answer`、`_build_system_with_summary`、`_build_messages`，以及四个 `_respond_*` 子函数。

前置知识：LangGraph 节点返回增量、`add_messages`、checkpoint 恢复、`asyncio.gather`、SQLAlchemy `text()`、Pydantic 结构化输出、Prompt 的 `.format` 变量。

外部 LLM/DB 的真实行为未实测；涉及模型返回、SQL 驱动类型、PostgreSQL 约束的地方按代码推导。

## 常量与辅助函数（L35–L63）

```python
DEFAULT_MAX_TURNS = 40
MAX_FOLLOWUP_PER_QUESTION = 2

STAGE_MIN_TURNS = {
    InterviewStage.WARMUP.value: 1,
    InterviewStage.TECH_BASE.value: 6,
    InterviewStage.PROJECT.value:   2,
    InterviewStage.CLOSING.value:   2,
}
STAGE_MAX_TURNS = {
    InterviewStage.WARMUP.value: 4,
    InterviewStage.TECH_BASE.value: 12,
    InterviewStage.PROJECT.value:   14,
    InterviewStage.CLOSING.value:   4,
}
```

`_msg_text`（L53–L63）兼容 `content` 是字符串或列表（多模态片段）两种情况；所有读 LLM 回复的地方都经过它，避免 `str(list)` 把结构打平。

## 题库生成 `_generate_questions_by_llm`（L66–L125）

**执行前**：`target_position`、`count=8`。

**过程**：

1. `get_llm("interview", temperature=0.3)`；
2. 用 `TECH_BASE_GENERATE_PROMPT.format(position=..., count=...)`；
3. 取回复文本；
4. 如果含三个反引号组成的围栏，按围栏切开，找以 `[` 开头的段；
5. `json.loads`；
6. 跳过非 dict 或无 `content` 的项；
7. 规整为 `{"id": f"llm_{i}", "content", "difficulty", "tags", "asked": False}`。

**执行后**：返回题目列表；任何异常（LLM 报错、JSON 解析失败）返回 `[]`，由 `load_context` 退到 DB 题库。

`tags` 缺省用 `[target_position]`；`difficulty` 缺省 `medium`。ID 用 `llm_0` 递增，DB 题的 ID 是数据库主键字符串，两套 ID 在同一个 `question_bank` 里混用，后续只按 `id` 比较，不要求全局唯一（实际可能重复，但概率低）。

## 节点① load_context（L137–L338）

### 入口校验与首轮判断（L153–L164）

```python
student_id = state.get("student_id") or ""
session_id = state.get("session_id") or ""
if not student_id or not session_id:
    logger.error("load_context.missing_ids", ...)
    return {}

thread_id = build_thread_id(student_id, session_id)
is_first_turn = state.get("total_turn_count", 0) == 0
updates = {}
```

- 缺 `student_id`/`session_id` 直接返回 `{}`，图继续；后续节点会拿到默认/旧 State，可能继续跑但没有会话定位。
- `is_first_turn` 只看 `total_turn_count == 0`。如果 checkpoint 丢失但 API 传了 `total_turn_count` 非 0，会走“非首轮”分支，只刷新摘要；如果 checkpoint 丢失且没传，会重新首轮初始化。

### 三个内部查询（L167–L263）

#### `_fetch_resume`（L167–L197）

```python
SELECT structured_data FROM resume_reviews WHERE id = :id
```

- 只按 `resume_review_id` 查，**没有带 `student_id`/`status` 条件**；
- 读到后兼容 dict 或 JSON 字符串；
- 只返回 `resume_projects`（`structured["projects"]`）和 `resume_skills`（`structured["skills_list"]`）；
- 任何异常捕获，返回 `{}`。

这意味着：如果调用方传入别人的 `resume_review_id`，按代码推导可以读到别人的简历项目/技能（权限校验不在这个节点）。API 层是否校验该 review 属于当前学员，需要看具体入口；按当前节点代码，没有校验。

#### `_fetch_questions`（L199–L242）

```sql
SELECT id, content, difficulty, tags
FROM interview_questions
WHERE (target_position = :target OR target_position = 'general')
  AND is_active = TRUE
ORDER BY
    CASE difficulty
        WHEN 'medium' THEN 1
        WHEN 'easy'   THEN 2
        ELSE 3
    END,
    RANDOM()
LIMIT 20
```

- 岗位题 + `general` 通用题；
- 只取启用题；
- 难度排序：medium 优先，easy 次之，其他（hard/未知）最后；同难度随机；
- 最多 20 道；
- 返回统一结构，`asked=False`；
- DB 异常返回 `[]`。

#### `_fetch_summary`（L245–L263）

```sql
SELECT summary FROM interview_sessions WHERE thread_id = :tid
```

- 按 `thread_id` 查；
- 无行返回 None；
- DB 异常返回 None。

### 首轮初始化（L266–L334）

```python
updates.update({
    "current_stage": InterviewStage.WARMUP.value,
    "stage_turn_count": 0,
    "total_turn_count": 0,
    "followup_count": 0,
    "projects_asked": [],
    "last_answer_quality": AnswerQuality.ADEQUATE.value,
    "max_turns": DEFAULT_MAX_TURNS,
    "report": None,
    "should_summarize": False,
    "resume_projects": state.get("resume_projects") or [],
    "resume_skills": state.get("resume_skills") or [],
})
```

然后 `asyncio.gather` 并发四路：

```python
resume_coro = _fetch_resume(resume_review_id) if resume_review_id else _noop_resume()
questions_coro = _fetch_questions(target)
llm_q_coro = _generate_questions_by_llm(target)
summary_coro = _fetch_summary()
(resume_data, db_questions, llm_questions, existing_summary) = await asyncio.gather(
    resume_coro, questions_coro, llm_q_coro, summary_coro)
```

题库合并策略：

```python
if llm_questions:
    question_bank = llm_questions + (db_questions if db_questions else [])
else:
    question_bank = db_questions
```

- LLM 题在前（岗位精准），DB 题补后；
- 没有去重；
- 如果 LLM 返回 8 道、DB 返回 20 道，题库最多 28 道；`check_stage` 的 TECH_BASE 推进条件是“已问 8 道或题库问完”，所以实际不会问完 28 道。

简历数据有值时才覆盖 `resume_projects`/`resume_skills`；没有 `resume_review_id` 或读取失败时，保留 initial_state 里的值（API 传空列表）。

### 非首轮（L335–L336）

```python
else:
    updates["existing_summary"] = await _fetch_summary()
```

只刷新摘要，不改阶段/题库/计数。`messages` 由 `add_messages` 在 checkpoint 上追加，不需要这里处理。

### 返回

返回的 `updates` 只包含需要更新的字段。首轮是一大套初始化 + 题库 + 简历；非首轮只有 `existing_summary`。LangGraph 将其合并进 State。

## 节点② check_stage（L347–L437）

### 读取与提前返回（L365–L374）

```python
current_stage = state.get("current_stage", InterviewStage.WARMUP.value)
stage_turns = state.get("stage_turn_count", 0)
total_turns = state.get("total_turn_count", 0)
max_turns = state.get("max_turns", DEFAULT_MAX_TURNS)
messages = state.get("messages", [])

if current_stage == InterviewStage.FINISHED.value:
    return {}
```

已经是 `finished` 就不改任何字段；条件路由会走报告路径。

### 强制结束（L376–L399）

```python
latest_student_msg = _get_last_student_answer(messages)
force_end_keywords = ["结束面试", "不想继续", "面试结束", "结束吧", "到此为止"]
is_forced_end = (
    total_turns >= max_turns - 2
    or any(kw in latest_student_msg for kw in force_end_keywords)
)
if is_forced_end:
    return {"current_stage": InterviewStage.FINISHED.value}
```

两个条件任一命中就跳 `FINISHED`，**不经过 CLOSING**：

- `total_turns >= max_turns - 2`：留 2 轮余量给报告；
- 关键词：只检查最后一条 Human 消息。

`_get_last_student_answer`（L494–L499）从后往前找 `HumanMessage`；没有 Human 消息返回空串。

### CLOSING 结束（L401–L410）

```python
if current_stage == InterviewStage.CLOSING.value:
    if stage_turns >= STAGE_MIN_TURNS[InterviewStage.CLOSING.value]:
        return {"current_stage": InterviewStage.FINISHED.value}
    return {}
```

CLOSING 满 2 轮就结束；不满足则继续 CLOSING。这里先于“常规阶段推进”处理，因为 CLOSING 的下一阶段就是 FINISHED。

### 常规推进（L412–L437）

```python
stage_min = STAGE_MIN_TURNS.get(current_stage, 2)
stage_max = STAGE_MAX_TURNS.get(current_stage, 10)

should_advance = False
if stage_turns >= stage_max:
    should_advance = True
elif stage_turns >= stage_min:
    should_advance = _check_advance_condition(current_stage, state, latest_student_msg)

if should_advance:
    next_stage = _next_stage(current_stage)
    return {
        "current_stage": next_stage,
        "stage_turn_count": 0,
        "followup_count": 0,
        "current_question": None,
    }
return {}
```

- 达到 `stage_max`：无条件推进（防止题库太大/项目太多卡死）；
- 达到 `stage_min`：还要满足内容条件；
- 推进时清零阶段计数、追问计数和当前题，让新阶段重新选题。

### `_check_advance_condition`（L442–L470）

```python
if stage == WARMUP:
    return True

if stage == TECH_BASE:
    bank = state.get("question_bank", [])
    asked_count = sum(1 for q in bank if q.get("asked", False))
    return asked_count >= min(8, len(bank))

if stage == PROJECT:
    projects = state.get("resume_projects", [])
    projects_asked = state.get("projects_asked", [])
    if not projects:
        return True
    return len(projects_asked) >= len(projects)

return False
```

关键边界：

- `TECH_BASE` 且题库为空：`min(8, 0)=0`，`asked_count=0`，条件 `0>=0` 为 True。也就是说，**题库为空时，只要 `stage_turns>=6` 就会推进**，并不是“永远卡住”。
- `TECH_BASE` 且题库少于 8 道：要求全部问完才推进；例如 5 道题，`min(8,5)=5`，问完 5 道且 `stage_turns>=6` 才推进。
- `TECH_BASE` 且题库多于 8 道：问满 8 道即可，不必问完。
- `PROJECT` 无简历项目：直接满足内容条件，`stage_turns>=2` 就推进。
- `PROJECT` 有项目：`projects_asked` 覆盖所有项目名才推进；如果项目名重复，可能出现覆盖判断偏差。

### 阶段推进的真实时序

`check_stage` 在 `evaluate_answer` 之前执行，`stage_turn_count` 是“上一轮结束时”的值。以只有一个项目的面试为例：

| 轮次 | 进入时 stage | 进入时 stage_turns | check_stage 行为 | evaluate 后 | generate_response |
|---|---|---|---|---|---|
| 首轮 | warmup | 0 | 不推进 | 1 | 开场白 |
| 第 2 轮 | warmup | 1 | 推进 tech_base，清零 | tech_base=1 | 评价自我介绍 + 第一题 |
| 第 3–9 轮 | tech_base | 1..7 | 未满 8 题，不推进 | 递增 | 追问/换题 |
| 第 10 轮 | tech_base | 8 | 已问 8 题且达到 min → project，清零 | project=1 | 过渡语 + 新项目第 1 问 |
| 第 11 轮 | project | 1 | 未达 min 2 | project=2 | 项目追问 |
| 第 12 轮 | project | 2 | 已覆盖所有项目 → closing，清零 | closing=1 | 过渡语 + 反问邀请 |
| 第 13 轮 | closing | 1 | 未达 2 | closing=2 | 回应学员提问 |
| 第 14 轮 | closing | 2 | → finished | 不执行 | 生成报告 |

这张表假设技术题全部 `adequate`、不触发追问、题库至少 8 道、简历只有 1 个项目。轮次会随追问、题库数量、关键词命中而变化；它主要用于说明“计数在 check 之后才 +1”的偏移。

## 节点③ evaluate_answer（L505–L621）

### 跳过评估（L520–L534）

```python
if (total_turns == 0
        or current_stage == InterviewStage.WARMUP.value):
    return {
        "last_answer_quality": AnswerQuality.ADEQUATE.value,
        "total_turn_count": total_turns + 1,
        "stage_turn_count": state.get("stage_turn_count", 0) + 1,
    }
```

首轮或 WARMUP 直接 `adequate`，但计数照常 +1。注意：第二轮 `check_stage` 已把阶段推进到 TECH_BASE，所以第二轮的自我介绍会进入正常评估（`total_turns=1`、`stage=tech_base`）。

### 未作答快速路径（L536–L550）

```python
student_answer = _get_last_student_answer(messages)
if (not student_answer.strip()
        or student_answer.strip() in ["不知道", "不清楚", "没学过"]):
    return {
        "last_answer_quality": AnswerQuality.NO_ANSWER.value,
        "total_turn_count": total_turns + 1,
        "stage_turn_count": state.get("stage_turn_count", 0) + 1,
    }
```

只做**精确匹配**：`"不知道啊"`、`"我不会"` 不会命中，会进入 LLM 评估。它对空回答也返回 `no_answer`。

### Think + 主评估（L552–L607）

```python
current_q = state.get("current_question") or {}
question_text = current_q.get("content", "上一个问题")
answer_text = student_answer[:800]

think_llm = get_llm("qa", temperature=0)
think_resp = await think_llm.ainvoke([HumanMessage(content=think_prompt)])
reasoning_trace = _msg_text(think_resp).strip()

prompt = EVALUATE_ANSWER_PROMPT.format(
    question=question_text, answer=answer_text) + (
    f"\n\n【评估前分析】\n{reasoning_trace}" if reasoning_trace else "")

llm = get_llm("qa", temperature=0)
response = await llm.ainvoke([HumanMessage(content=prompt)])
quality_str = _msg_text(response).strip().lower()
```

- 用的是 `"qa"` 模型，不是 `"interview"`；这是代码现状，是否符合设计意图需要看模型路由表。
- Think 失败被捕获，主评估继续；主评估失败返回 `adequate`。
- 质量标签用子串匹配：`excellent` → `weak` → `no_answer` → 默认 `adequate`。
- 回答截断 800 字，控制 token。
- `current_question` 为空时，题干用“上一个问题”。

### 返回（L616–L621）

```python
return {
    "last_answer_quality": quality,
    "total_turn_count": total_turns + 1,
    "stage_turn_count": state.get("stage_turn_count", 0) + 1,
}
```

这个节点**不更新 `followup_count`**。追问计数由 `generate_response` 的 `_respond_tech_base`/`_respond_project` 在追问或换题时更新；这是和演示版的重要差异（演示版在评估节点里根据质量改 `followup_count`）。

## 节点④ generate_response（L627–L691）

### 分派与过渡语（L643–L681）

```python
current_stage = state.get("current_stage", InterviewStage.WARMUP.value)
stage_turns = state.get("stage_turn_count", 0)
messages = state.get("messages", [])

transition_prefix = ""
if stage_turns == 1 and current_stage not in (
    InterviewStage.WARMUP.value, InterviewStage.TECH_BASE.value
):
    transition_prefix = STAGE_TRANSITION_PROMPTS.get(current_stage, "")

if current_stage == InterviewStage.WARMUP.value:
    response_text, updates = await _respond_warmup(state)
elif current_stage == InterviewStage.TECH_BASE.value:
    response_text, updates = await _respond_tech_base(state)
elif current_stage == InterviewStage.PROJECT.value:
    response_text, updates = await _respond_project(state)
elif current_stage == InterviewStage.CLOSING.value:
    response_text, updates = await _respond_closing(state)
else:
    response_text = "感谢您参加本次模拟面试，请稍等，正在生成评估报告..."
    updates = {}
```

- 过渡语只在 PROJECT/CLOSING 的 `stage_turns==1` 时插入；TECH_BASE 的过渡由 `INTRO_EVAL_TECH_FIRST_PROMPT` 内部完成。
- `FINISHED` 不会进入这个节点（条件路由走报告），`else` 只是防御。
- 最后：

```python
updates["messages"] = [AIMessage(content=response_text)]
updates["should_summarize"] = should_trigger_summary(messages)
return updates
```

`should_summarize` 用的是**加回复之前**的 `messages`，所以摘要触发会晚一轮；这是代码现状。

### 消息构建 `_build_messages`（L707–L733）

```python
result = [SystemMessage(content=system)]
windowed = trim_messages_to_window(history[:-1], window_size=window)
for msg in windowed:
    if not isinstance(msg, SystemMessage):
        result.append(msg)
result.append(HumanMessage(content=current_prompt))
```

- `history[:-1]` 排除最后一条学员消息，因为它已经被 `current_prompt` 涵盖；
- `trim_messages_to_window` 保留最近 `window*2` 条（1 轮=2 条）；
- 跳过历史里的 System，避免重复；
- 最后追加本轮任务 Prompt。

### WARMUP `_respond_warmup`（L739–L751）

```python
position = state.get("target_position", "软件工程师")
system = _build_system_with_summary(state)
prompt = WARMUP_PROMPT["opening"].format(position=position)
llm = get_llm("interview", temperature=0.7)
response = await llm.ainvoke(_build_messages(system, messages, prompt, window=4))
return _msg_text(response).strip(), {}
```

只生成开场白，不更新题目字段。LLM 异常未捕获，会冒泡到图。

### TECH_BASE `_respond_tech_base`（L757–L885）

#### 第一题路径（L792–L823）

条件：`stage_turns == 1 and current_q is None`。

```python
unasked = [q for q in bank if not q.get("asked", False)]
if not unasked:
    return ("感谢你的自我介绍！接下来我们开始技术基础环节。", {})

first_q = unasked[0]
new_bank = [{**q, "asked": True} if q["id"] == first_q["id"] else q for q in bank]
updates["question_bank"] = new_bank
updates["current_question"] = first_q
updates["followup_count"] = 0

intro_text = _get_last_student_answer(messages)
prompt = INTRO_EVAL_TECH_FIRST_PROMPT.format(
    intro=intro_text[:500], position=position,
    first_question=first_q["content"])
llm = get_llm("interview", temperature=0.5)
response = await llm.ainvoke(_build_messages(system, messages, prompt, window=4))
return _msg_text(response).strip(), updates
```

- 题库为空时只返回一句过渡，**不设置 `current_question`**；后续轮次会反复走“未问过题 → 空”的分支，直到 `stage_turns>=6` 且 `asked_count>=min(8,0)` 推进到 PROJECT。
- `current_question` 存的是 `first_q` 原始 dict（`asked` 仍为 False），但 `question_bank` 里对应项已标 True；下游只用 `content`/`tags`，不检查 `asked`。

#### 追问条件（L825–L833）

```python
should_followup = (
    current_q is not None
    and followup_count < MAX_FOLLOWUP_PER_QUESTION
    and quality == AnswerQuality.EXCELLENT.value
)
```

三个条件都满足才追问。技术阶段只有 `excellent` 值得深挖；`adequate`/`weak`/`no_answer` 都换题。

#### 追问路径（L836–L847）

```python
tech_stack_str = ", ".join(current_q.get("tags", []))
prompt = TECH_BASE_PROMPT["followup"].format(
    question=current_q["content"],
    answer=_get_last_student_answer(messages)[:600],
    quality=quality,
    tech_stack=tech_stack_str,
)
updates["followup_count"] = followup_count + 1
```

注意 `current_q["content"]` 是硬下标；如果 `current_question` 是项目 dict（没有 `content`？项目 dict 有 `content`，是“项目深挖：xxx”），不会 KeyError，但题干会变成项目描述。

#### 换题路径（L848–L883）

```python
unasked = [q for q in bank if not q.get("asked", False)]
if not unasked:
    return ("好的，基础技术问题我们就聊到这里，接下来我想了解一下你的项目经历。",
            {"current_question": None})

next_q = unasked[0]
new_bank = [{**q, "asked": True} if q["id"] == next_q["id"] else q for q in bank]
updates["question_bank"] = new_bank
updates["current_question"] = next_q
updates["followup_count"] = 0

prev_question = current_q["content"] if current_q else ""
prev_answer = _get_last_student_answer(messages)[:600]
prompt = TECH_BASE_PROMPT["ask_with_feedback"].format(
    question=prev_question, answer=prev_answer,
    quality=quality, next_question=next_q["content"])
```

题库问完时只返回过渡语，不主动推进阶段；阶段推进仍由下一轮 `check_stage` 决定。如果 `stage_turns` 还没到 6，会连续几轮收到同一句“接下来了解项目”，直到满足条件。

### PROJECT `_respond_project`（L890–L1006）

#### 有简历项目（L915–L991）

找下一个未深挖项目：

```python
next_project = None
for p in projects:
    if p.get("name") not in projects_asked:
        next_project = p
        break
```

追问条件（L926–L933）：

```python
should_followup = (
    current_q is not None
    and followup_count < MAX_FOLLOWUP_PER_QUESTION
    and quality in (AnswerQuality.EXCELLENT.value, AnswerQuality.ADEQUATE.value)
)
```

项目阶段门槛更低：`excellent`/`adequate` 都可追问。

**追问路径**：

```python
prompt = PROJECT_PROMPT["followup_with_feedback"].format(
    project_name=current_q.get("project_name", ""),
    question=current_q["content"],
    answer=_get_last_student_answer(messages)[:600],
    quality=quality,
    tech_stack=", ".join(current_q.get("tech_stack", [])),
    question_num=followup_count + 1,
)
updates["followup_count"] = followup_count + 1
```

**新项目路径**：

```python
prompt = PROJECT_PROMPT["new_project"].format(
    project_name=next_project["name"],
    project_role=next_project.get("role", "开发者"),
    tech_stack=", ".join(next_project.get("tech_stack", [])),
    highlights="\n".join(f"- {h}" for h in next_project.get("highlights", [])) or "（无量化数据）",
    description=next_project.get("description", "")[:200],
)
updates["current_question"] = {
    "content": f"项目深挖：{next_project['name']}",
    "project_name": next_project["name"],
    "tech_stack": next_project.get("tech_stack", []),
}
updates["projects_asked"] = projects_asked + [next_project["name"]]
updates["followup_count"] = 0
```

**所有项目问完 / 不满足追问**：

```python
prompt = PROJECT_PROMPT["synthesis"].format(position=position)
```

它不更新 `current_question`/`projects_asked`；下一轮 `check_stage` 若满足“覆盖所有项目 + stage_turns>=2”就推进 CLOSING。

#### 无简历项目（L993–L1000）

```python
prompt = PROJECT_PROMPT["no_resume"].format(
    position=position,
    answer=_get_last_student_answer(messages)[:400],
)
```

不更新任何题目字段；PROJECT 阶段 min=2，两轮后推进 CLOSING。

### CLOSING `_respond_closing`（L1012–L1042）

```python
if stage_turns <= 1:
    prompt = CLOSING_PROMPT["opening"]
else:
    last_answer = _get_last_student_answer(messages)
    prompt = CLOSING_PROMPT["respond_question"].format(
        question=last_answer[:300], position=position)
llm = get_llm("interview", temperature=0.6)
response = await llm.ainvoke(_build_messages(system, messages, prompt, window=4))
return _msg_text(response).strip(), {}
```

进入 CLOSING 的第一轮 `stage_turns` 在 evaluate 后是 1，发反问邀请；第二轮是 2，回应学员提问；下一轮 check_stage 结束。CLOSING 不更新任何 State 字段。

## 节点⑤ generate_report（L1048–L1142）

### 对话格式化（L1063–L1084）

```python
recent_messages = [
    msg for msg in messages[-40:]
    if isinstance(msg, (HumanMessage, AIMessage))
]
conversation_text = "\n".join([
    f"{'面试官' if isinstance(m, AIMessage) else '学员'}：{_msg_text(m)}"
    for m in recent_messages
])
prompt = GENERATE_REPORT_PROMPT.format(
    position=position,
    history_summary=summary or "（无历史摘要）",
    conversation=conversation_text[:4000],
    total_turns=state.get("total_turn_count", 0),
)
```

- 只取最近 40 条 Human/AI，System 不计；
- 早期对话靠 `existing_summary`；
- 近期对话截 4000 字；
- `total_turns` 是报告轮之前的值（最后一轮结束时不评估）。

### 结构化生成与三次重试（L1085–L1107）

```python
structured_llm = get_structured_llm("interview", InterviewReport)
report_dict = None
for attempt in range(3):
    try:
        result: InterviewReport = await structured_llm.ainvoke([
            SystemMessage(content=REPORT_SYSTEM_PROMPT.format(position=position)),
            HumanMessage(content=prompt),
        ])
        if result is None:
            raise ValueError("structured output returned None")
        report_dict = result.model_dump()
        break
    except Exception as e:
        logger.warning("generate_report.failed", attempt=attempt, error=str(e))
```

最多 3 次，**没有 sleep**；三次都失败后进入兜底。

### 兜底报告（L1108–L1117）

```python
report_dict = {
    "dimensions": [],
    "overall_score": 60,
    "strengths": ["参与了完整的模拟面试流程"],
    "improvements": ["建议深化技术基础知识", "加强项目经历的量化描述"],
    "overall_comment": "感谢参加本次模拟面试，参考各维度建议持续提升。",
    "recommended_topics": [],
    "next_step_advice": "建议针对薄弱点系统复习，1-2周后再次模拟面试。",
}
```

兜底报告没有五维度明细（`dimensions=[]`），但 `overall_score=60`；API `/report` 会返回空 `dimensions`，前端需要容忍。

### 返回（L1119–L1142）

```python
overall_score = report_dict.get("overall_score", 0)
closing_message = (
    f"好的，本次模拟面试到这里就结束了，感谢你的参与！\n\n"
    f"下面是你的整体表现总结：\n\n"
    f"**综合评分：{overall_score} / 100**\n\n"
    f"详细的各维度分析和改进建议可以在面试记录中查看。"
)
return {
    "report": report_dict,
    "messages": [AIMessage(content=closing_message)],
    "structured_output": {
        "session_id": state["session_id"],
        "report": report_dict,
        "total_turns": state.get("total_turn_count", 0),
    },
}
```

`state["session_id"]` 是硬下标；如果 initial_state 没带，报告节点会 `KeyError`。`fallback_used` 没有在这里置 True。

## 节点⑥ save_report（L1148–L1193）

```python
thread_id = build_thread_id(state["student_id"], state["session_id"])
report = state.get("report", {})

async with AsyncSessionLocal() as session:
    try:
        await session.execute(
            text("""UPDATE interview_sessions
                    SET report = :report,
                        overall_score = :overall_score,
                        status = 'finished',
                        finished_at = NOW(),
                        updated_at = NOW()
                    WHERE thread_id = :thread_id"""),
            {
                "report": json.dumps(report, ensure_ascii=False),
                "overall_score": report.get("overall_score", 0),
                "thread_id": thread_id,
            },
        )
        await session.commit()
    except Exception as e:
        await session.rollback()
        logger.error("save_report.db_failed", error=str(e))
return {}
```

关键点：

1. **UPDATE，不是 INSERT**：行必须由 `POST /sessions` 先插入（`v1/interview.py` L118–L150）。
2. 只按 `thread_id` 更新，没有 `student_id`/`tenant_id` 条件；线程 ID 本身由两者拼成，正常情况够用。
3. 不检查 `rowcount`；`thread_id` 不存在时 0 行更新也 commit 成功。
4. DB 异常被吞掉，图继续；`status` 可能仍是 `in_progress`。
5. `report` 为 None 时 `state.get("report", {})` 返回 None（不是 `{}`，因为键存在值为 None），`json.dumps(None)` 写成 `null`；`report.get` 会 `AttributeError`，但这是在 `session.execute` 参数构造前，属于节点异常，不会被 try 捕获？实际上 `report = state.get("report", {})` 在 try 外，若为 None，`report.get` 在 `session.execute` 的参数字典里求值，仍在 try 内（try 从 `await session.execute` 前开始），会捕获并 rollback。按代码推导。

## 节点⑦ save_memory（L1199–L1261）

```python
messages = state.get("messages", [])
student_id = state["student_id"]
session_id = state["session_id"]
tenant_id = state["tenant_id"]
thread_id = build_thread_id(student_id, session_id)
summary = state.get("existing_summary")

if state.get("should_summarize", False):
    try:
        summary = await compress_to_summary(messages, summary)
    except Exception as e:
        logger.warning("save_memory.compress_failed", error=str(e))

async with AsyncSessionLocal() as session:
    try:
        await session.execute(
            text("""INSERT INTO interview_sessions
                    (id, tenant_id, student_id, session_id, thread_id,
                     target_position, resume_review_id, summary, status)
                    VALUES
                    (:id, :tenant_id, :student_id, :session_id, :thread_id,
                     :target_position, :resume_review_id, :summary, 'in_progress')
                    ON CONFLICT (thread_id) DO UPDATE
                        SET summary = EXCLUDED.summary,
                            updated_at = NOW()"""),
            {
                "id": str(uuid.uuid4()),
                "tenant_id": tenant_id,
                "student_id": student_id,
                "session_id": session_id,
                "thread_id": thread_id,
                "target_position": state.get("target_position", ""),
                "resume_review_id": state.get("resume_review_id"),
                "summary": summary,
            },
        )
        await session.commit()
    except Exception as e:
        await session.rollback()
        logger.warning("save_memory.db_failed", error=str(e))
return {}
```

关键点：

1. `should_summarize` 由 `generate_response` 计算；报告轮不经过 `generate_response`，但会沿用上一轮的值。
2. 压缩失败保留旧摘要，不阻断。
3. `ON CONFLICT (thread_id)` 依赖表上的唯一约束；没有约束会报错，被吞掉。
4. 冲突分支只更新 `summary`，**不更新 `status`**；所以报告轮先 `save_report` 把状态改 `finished`，再 `save_memory` 不会改回去。
5. 插入分支写 `status='in_progress'`；首轮若 `POST /sessions` 已经插入同一 `thread_id`，会走冲突分支，只更新 summary。
6. 不返回任何 State 更新；`existing_summary` 的新值只写库，下一轮 `load_context` 会重新读回来。

## 端到端数据流

```text
POST /sessions
  initial_state(22 fields, total=0, warmup)
  → load_context: 简历/题库/摘要 + 初始化
  → check_stage: stage_turns=0, 不推进
  → evaluate_answer: 跳过, total=1, stage=1
  → generate_response: warmup 开场白
  → save_memory: 可能 upsert 摘要
  → END

POST /chat
  state_update(messages + 3 IDs) + checkpoint 恢复
  → load_context: 非首轮, 刷新摘要
  → check_stage: 按计数/内容推进或结束
      ├─ finished → generate_report → save_report → save_memory → END
      └─ else → evaluate_answer → generate_response → save_memory → END
```

## 降级/异常总表

| 位置 | 触发 | 处理 | 结果 |
|---|---|---|---|
| `load_context` 缺 ID | `student_id`/`session_id` 空 | 返回 `{}` | 后续可能用默认值跑 |
| `load_context` 简历查询失败 | DB 异常 | 捕获，返回 `{}` | 无项目深挖 |
| `load_context` 题库 DB 失败 | DB 异常 | 返回 `[]` | 可能只剩 LLM 题 |
| `load_context` LLM 出题失败 | LLM/JSON 异常 | 返回 `[]` | 可能只剩 DB 题 |
| `check_stage` | 纯逻辑 | 无异常处理 | 未知阶段 `_next_stage` 兜底 closing |
| `evaluate_answer` Think 失败 | LLM 异常 | 捕获，空分析 | 主评估继续 |
| `evaluate_answer` 主评估失败 | LLM 异常 | 捕获 | `adequate` |
| `generate_response` LLM 失败 | LLM 异常 | **未捕获** | 图失败 |
| `generate_report` 3 次失败 | LLM/解析异常 | 硬编码报告 | 有报告，无维度 |
| `save_report` DB 失败 | DB 异常 | 捕获，rollback | 图继续，状态可能未 finished |
| `save_memory` 压缩失败 | LLM 异常 | 捕获 | 保留旧摘要 |
| `save_memory` DB 失败 | DB 异常 | 捕获，rollback | 摘要未落库 |

## 面试题

### 题 1 · `check_stage` 在题库为空时会不会卡死？TECH_BASE 到底问几题才推进？

**面试官问法。** `TECH_BASE` 的 `STAGE_MIN_TURNS=6`、`STAGE_MAX_TURNS=12`，`_check_advance_condition` 要求 `asked_count >= min(8, len(bank))`。如果 `question_bank` 是空列表，`asked_count=0`，条件是什么？会卡死吗？如果题库有 5 道题，问完 5 道后 `stage_turns` 才 3，会怎样？如果题库有 28 道，问满 8 道后呢？

**口述答案。** 空题库时 `min(8,0)=0`，`0>=0` 为 True，所以只要 `stage_turns>=6` 就推进，不会卡死；只是前 6 轮会反复收到“接下来了解项目”的过渡语。5 道题时要求 5 道全问完且 `stage_turns>=6`；如果题问完了但轮数只有 3，会继续停留在 TECH_BASE，`_respond_tech_base` 每轮返回过渡语，直到第 6 轮。28 道题时只要问满 8 道且轮数够就推进，不必问完。

**展开推导。**

1. `check_stage` 先看 `stage_turns >= stage_max`（12）→ 无条件推进。
2. 否则看 `stage_turns >= stage_min`（6）→ 调 `_check_advance_condition`。
3. `TECH_BASE` 分支：`asked_count >= min(8, len(bank))`。
4. 空 bank：`min(8,0)=0`，条件恒真。
5. 5 道：`min(8,5)=5`，必须 5 道都 `asked=True`。
6. 28 道：`min(8,28)=8`，问满 8 道即可。
7. 如果题问完但轮数不够，`_respond_tech_base` 的 `unasked` 为空，返回固定过渡语，`current_question=None`；下一轮 `check_stage` 继续判断轮数。

| 题库大小 | 推进条件 | 实际题数 |
|---|---|---|
| 0 | `stage_turns>=6` | 0 |
| 5 | `stage_turns>=6` 且 5 道都问 | 5 |
| 8 | `stage_turns>=6` 且 8 道都问 | 8 |
| 28 | `stage_turns>=6` 且 8 道问 | 8（或 12 轮上限） |

**递进追问。**

**追问 1 · 为什么题库问完不直接推进阶段？** 阶段推进集中在 `check_stage`，`generate_response` 只负责生成内容；这样阶段条件只有一个地方维护。代价是会出现几轮“过渡语循环”。

**追问 2 · 追问会消耗 `stage_turns` 吗？** 会。每轮用户回答都会让 `stage_turn_count+1`，不管这一轮是追问还是新题。所以“问 8 道题”和“至少 6 轮”是两个独立维度，追问多会更快达到轮数下限。

**常见误答。** “题库为空会除零/卡死。” 代码用 `min(8, len(bank))`，空列表返回 0，条件反而恒真。

### 题 2 · `load_context` 首轮的四个并发查询分别失败，会怎样？

**面试官问法。** 首轮用 `asyncio.gather` 并发执行简历、DB 题库、LLM 出题、历史摘要四路。如果简历查询抛异常、DB 题库抛异常、LLM 出题返回非法 JSON、摘要查询抛异常，`gather` 会整体失败吗？每路分别返回什么？最终 `question_bank` 和 `resume_projects` 是什么？

**口述答案。** 不会整体失败，因为四个内部函数都各自捕获异常：简历返回 `{}`，DB 题库返回 `[]`，LLM 出题返回 `[]`，摘要返回 None。`gather` 看到的是正常返回值。最终 `resume_projects` 保留 initial_state 的值（通常是 `[]`），`question_bank` 是 `[]`（两路都失败），`existing_summary=None`。

**展开推导。**

1. `_fetch_resume`（L167–L197）的 `try/except` 包住整个 DB 查询，异常返回 `{}`。
2. `_fetch_questions`（L199–L242）同样捕获，返回 `[]`。
3. `_generate_questions_by_llm`（L66–L125）捕获 LLM/JSON 异常，返回 `[]`。
4. `_fetch_summary`（L245–L263）捕获，返回 None。
5. `asyncio.gather` 默认行为是“任一协程抛异常就向调用方抛”，但这里没有协程把异常漏出去。
6. 合并：`llm_questions` 空 → `question_bank=db_questions=[]`。
7. 简历无数据 → 不覆盖 `updates["resume_projects"]`，保留 initial_state 的 `[]`。

| 失败路 | 返回值 | 影响 |
|---|---|---|
| 简历 | `{}` | 无项目/技能联动 |
| DB 题库 | `[]` | 题库少一半 |
| LLM 出题 | `[]` | 题库少一半 |
| 摘要 | None | 无历史摘要 |
| 两路题库都失败 | `[]` | TECH_BASE 空题库，6 轮后推进 |

**递进追问。**

**追问 1 · 为什么简历查询没有带 `student_id`？** 当前 SQL 只按 `id` 查；如果入口没有校验归属，存在越权读取风险。修复是在 WHERE 里加 `AND student_id = :student_id`，或在 API 层先校验。

**追问 2 · `asyncio.gather` 如果改成 `return_exceptions=True` 会怎样？** 每个失败路会以异常对象返回，调用方需要判断类型；当前内部函数已经吞异常，改成 `return_exceptions=True` 不会带来额外收益，反而让类型更复杂。

**常见误答。** “`gather` 里一个失败，其他三个会被取消。” 默认 `gather` 在第一个异常处向调用方抛出，其他任务可能继续运行但不保证结果被收集；这里因为内部捕获，根本不会触发。

### 题 3 · 报告轮 `save_report` 失败，为什么 `/chat` 仍说面试结束，而 `/report` 却查不到？

**面试官问法。** `generate_report` 成功生成报告，`save_report` 执行 UPDATE 时数据库连接失败，节点捕获异常后 `return {}`，图继续到 `save_memory` 并结束。`/chat` 的返回里 `is_finished=True`，还带 `report_summary`；但紧接着 `/report` 返回什么？为什么会出现这种不一致？怎么修？

**口述答案。** `/report` 会返回 400“面试尚未结束，报告生成中”，因为 `save_report` 失败后 `interview_sessions.status` 仍是 `in_progress`。`/chat` 的 `is_finished` 来自图 State 的 `current_stage`，报告摘要来自 `result["report"]`，都不依赖数据库状态；所以图内成功、库内未完成。修复是让 `save_report` 失败时向上抛（或返回失败标记），让 API 知道落库失败；或者 `/report` 在 status 非 finished 时也尝试从 checkpoint 读报告。

**展开推导。**

1. `generate_report` 返回 `report`、`structured_output`、结束消息，图 State 完整。
2. `save_report` 的 UPDATE 失败，`except` 里 `rollback`，只记日志，`return {}`。
3. `save_memory` 继续执行；若 `ON CONFLICT` 命中，只更新 `summary`，不改 `status`；若插入，会写 `in_progress`。
4. 图正常结束，checkpoint 里 `current_stage=finished`、`report` 有值。
5. `/chat` 读 `result["current_stage"]` 和 `result["report"]`，返回 `is_finished=True` + `report_summary`。
6. `/report` 查数据库，`status='in_progress'`，L409–L412 返回 400。

| 位置 | 数据源 | 结果 |
|---|---|---|
| `/chat` | 图 State | 结束 + 报告摘要 |
| `/report` | `interview_sessions` | 400 未结束 |
| checkpoint | 图 State | 有完整报告 |
| DB | 表 | 状态未更新 |

**递进追问。**

**追问 1 · 为什么 `save_report` 要吞异常？** 设计意图是“报告已生成，DB 写入失败不致命”，保证用户至少能在当前响应里看到报告摘要。代价是状态不一致，且用户之后查不到。

**追问 2 · 怎么让 `/report` 也能兜底？** 可以让 `/report` 在 400 之前读一次 `graph.aget_state(config)`，从 checkpoint 取 `report`；或者 `save_report` 失败时把报告写到另一个可靠存储/重试队列。

**常见误答。** “`save_report` 失败会导致整个面试失败。” 节点捕获了异常，图不会失败；失败被降级成“状态不一致”。
