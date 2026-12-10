# backend/agents/exam/graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/exam/graph.py`，共 66 行。它是 Exam Agent 的图定义：九个节点、十条固定边（含 `START`/`END`），没有条件边、没有循环。和 QA 图最大的区别是：

- **线性流水线**：`parse_word → load_questions_meta → run_three_tracks → aggregate_results → analyze_weak_points → notify_teacher → teacher_review → apply_teacher_decision → publish_results`；
- **Human-in-the-Loop 暂停**：暂停点不在边/路由里，而在 `teacher_review_node` 内部的 `interrupt()`；
- **恢复**：教师 `/confirm` 用 `Command(resume=decision)` 从暂停处继续，不是重新跑整张图。

读它要抓住三件事：节点顺序、固定边、checkpointer 绑定。路由逻辑为零，所以复杂度主要在节点内部。

## 节点注册与依赖（L20–40）

```python
def build_exam_graph():
    builder = StateGraph(ExamState)

    builder.add_node("parse_word", parse_word_node)
    builder.add_node("load_questions_meta", load_questions_meta_node)
    builder.add_node("run_three_tracks", run_three_tracks_node)
    builder.add_node("aggregate_results", aggregate_results_node)
    builder.add_node("analyze_weak_points", analyze_weak_points_node)
    builder.add_node("notify_teacher", notify_teacher_node)
    builder.add_node("teacher_review", teacher_review_node)
    builder.add_node("apply_teacher_decision", apply_teacher_decision_node)
    builder.add_node("publish_results", publish_results_node)
```

| 节点 | 输入 State 字段 | 输出 State 字段 | 外部依赖 |
|---|---|---|---|
| `parse_word` | `word_file_path` | `parsed_questions` | python-docx、线程池 |
| `load_questions_meta` | `exam_id`、`parsed_questions` | `parsed_questions`（覆盖） | PostgreSQL |
| `run_three_tracks` | `parsed_questions` | `objective_results`、`subjective_results`、`code_results` | LLM（简答/代码）、规则引擎 |
| `aggregate_results` | 三轨结果 | `pre_review_summary` | 无 |
| `analyze_weak_points` | `pre_review_summary`、`submission_id` | `weak_points`、`weak_points_summary` | LLM |
| `notify_teacher` | `submission_id` | `teacher_notified` | PostgreSQL |
| `teacher_review` | `submission_id`、汇总、薄弱点 | `teacher_decision` | LangGraph `interrupt` |
| `apply_teacher_decision` | `teacher_decision`、`pre_review_summary` | `final_results` | 无 |
| `publish_results` | `final_results`、`weak_points`、`teacher_decision` | `published`、`structured_output` | PostgreSQL |

## 固定边：一条线走到底（L42–59）

```python
builder.add_edge(START, "parse_word")
builder.add_edge("parse_word", "load_questions_meta")
builder.add_edge("load_questions_meta", "run_three_tracks")
builder.add_edge("run_three_tracks", "aggregate_results")
builder.add_edge("aggregate_results", "analyze_weak_points")
builder.add_edge("analyze_weak_points", "notify_teacher")
builder.add_edge("notify_teacher", "teacher_review")
builder.add_edge("teacher_review", "apply_teacher_decision")
builder.add_edge("apply_teacher_decision", "publish_results")
builder.add_edge("publish_results", END)
```

**没有条件边意味着：任何一个节点的"业务失败"都不能靠图路由跳过后续节点。** 三个典型例子：

1. `parse_word_node` 解析 Word 失败时返回 `{"parsed_questions": []}`，不抛异常；图继续跑 `load_questions_meta`。
2. `load_questions_meta_node` 从 DB 查到题目后，会把 `parsed_questions` 覆盖成"DB 题目 + 空学员答案"；后续三轨照常批改，客观题全错、简答题按"未作答"评分。
3. `run_three_tracks_node` 某一轨异常时把该轨结果置空列表，图继续跑 `aggregate_results`；聚合只看剩下的结果，满分和得分率会变化。

这是"宁可产出不完整报告，也不中断流程"的设计；代价是教师必须能从 `needs_review`/空结果里看出异常。若把 `parse_word` 后加条件边（空列表 → END），行为会变成"解析失败直接结束"，需要前端处理无报告状态；当前没有。

## 编译与 checkpointer（L61–64）

```python
checkpointer = get_memory_saver("exam")
return builder.compile(checkpointer=checkpointer)
```

`get_memory_saver("exam")`（`backend/core/memory.py` L35–63）按 `agent_type` 缓存：

- 配置了 `LANGGRAPH_CHECKPOINT_URL` 且连接池初始化成功 → `AsyncPostgresSaver`；
- 否则 → `MemorySaver`（进程内存）。

**同一进程内，Exam 的所有图实例共享同一个 `"exam"` saver。** `backend/api/v1/exam.py` 在模块导入时 `_graph = build_exam_graph()`（L42），提交和确认都复用这个编译图；Orchestrator 懒加载时再 `build_exam_graph()` 一次，会得到另一个编译对象，但 checkpointer 还是同一个实例。图对象不同不影响存档，因为存档按 `thread_id` 存在 saver 里。

## 一次提交与一次确认的完整生命周期

### 提交（第一次 `ainvoke`）

`v1/exam.py` 组装初始 State：

```python
initial_state = {
    "messages": [], "student_id": ..., "tenant_id": ...,
    "session_id": submission_id, "exam_id": exam_id,
    "submission_id": submission_id, "word_file_path": tmp_path,
    "parsed_questions": [], "objective_results": [], ...
    "teacher_notified": False, "published": False,
}
config = build_config(current_user["user_id"], submission_id)
task = asyncio.create_task(_graph.ainvoke(initial_state, config=config))
```

`build_config` 生成的 `thread_id` 是 `student_{student_id}_session_{submission_id}`。图从 `START` 跑到 `teacher_review`：

1. `parse_word` 解析 Word；
2. `load_questions_meta` 合并 DB 题目；
3. `run_three_tracks` 三轨批改；
4. `aggregate_results` 汇总；
5. `analyze_weak_points` 分析薄弱点；
6. `notify_teacher` 把 `exam_submissions.status` 改成 `pending_review`；
7. `teacher_review` 调 `interrupt(display_data)`，图暂停，State 写 checkpoint；`ainvoke` 返回（不是抛错），后台任务结束。

### 确认（`Command(resume=...)`）

教师前端调 `/confirm`，API：

```python
thread_id = await _get_thread_id(submission_id)
config = {"configurable": {"thread_id": thread_id}, ...}
decision = {"action": req.action, "modifications": req.modifications,
            "teacher_id": current_user["user_id"]}
result = await _graph.ainvoke(Command(resume=decision), config=config)
```

图从 `teacher_review` 的 `interrupt()` 返回 `decision`，继续跑：

8. `apply_teacher_decision` 合并教师决策；
9. `publish_results` 写 `exam_reviews`、更新 `exam_submissions`；
10. 到 `END`。

**`thread_id` 必须和提交时一致。** `_get_thread_id` 先查 `exam_submissions.student_id`，再 `build_thread_id(student_id, submission_id)`。如果查不到（DB 异常/记录被删），会退化成 `student_unknown_session_{submission_id}`，和提交时的 thread 不一致；`ainvoke(Command(resume=...))` 找不到暂停的 checkpoint，恢复会失败或从空状态开始。API 捕获异常后返回错误，但不会自动重建。这是按代码推导的边界，实际行为取决于 LangGraph 对不存在 thread 的 resume 处理。

## 为什么没有条件路由

Exam 的业务是固定流水线：不管学员答得怎样，都要解析、合并、批改、汇总、分析、通知、等教师、发布。可能的"分支"都被放进了节点内部：

- 全对 → `analyze_weak_points` 内部提前返回表扬，不调 LLM；
- 某轨失败 → `run_three_tracks` 内部置空列表，图继续；
- 教师 `approve`/`modify` → `apply_teacher_decision` 内部按 action 处理，不是图分支；
- 暂停/恢复 → `interrupt` 原语，不是条件边。

所以图定义非常简单，复杂度集中在 `exam/nodes.py`。这也意味着新增"驳回后重批"之类的流程时，不能只加边，还要考虑 checkpoint/状态重置；当前没有驳回分支，`action` 只允许 `approve`/`modify`。

## 面试题

### 题 1 · 线性图没有条件边，Word 解析失败会怎样？加一条条件边会改变什么？

**面试官问法。** `parse_word_node` 捕获异常后返回 `{"parsed_questions": []}`。图会不会停在 `parse_word`？后续节点还会执行吗？`load_questions_meta` 拿到空列表会做什么？如果加一条"空列表 → END"的条件边，哪些状态字段会缺失？

**口述答案。** 不会停；图只有固定边，`parse_word → load_questions_meta` 一定执行。`load_questions_meta` 以 DB 题目为主，解析结果为空只是"学员答案全空"，它仍会返回完整的题目列表（含标准答案/得分点/满分），后续三轨照常批改：客观题全错、简答题按"（学员未作答）"让 LLM 评分、代码题按"（未提交代码）"评分。如果加"空列表 → END"的条件边，图会直接结束，`pre_review_summary/weak_points/teacher_decision/final_results/published` 都不会被写入，教师看到的是空报告/初始状态。

**展开推导。**

1. `parse_word_node`（nodes.py L246–286）：
   ```python
   try:
       parsed = await loop.run_in_executor(None, _sync_parse_word, word_path)
       return {"parsed_questions": parsed}
   except Exception as e:
       logger.error(...)
       return {"parsed_questions": []}
   ```
   异常被吞，返回空列表，节点成功。
2. 固定边 `parse_word → load_questions_meta` 无条件执行。
3. `load_questions_meta_node`（L292–390）：
   - 从 `questions` 表查该 `exam_id` 的所有题目；
   - `parsed_by_no = {p["question_no"]: p for p in parsed}`，空列表得到空字典；
   - 每题 `student_answer = parsed_by_no.get(q_no, {}).get("student_answer", "")` → 空串；
   - 仍返回完整 `merged_questions`。
4. `run_three_tracks`：
   - 客观题：`_normalize_answer("")` 与标准答案比较 → 全错，`score=0`；
   - 简答题：`student_answer_text = q["student_answer"] or "（学员未作答）"`，LLM 可能给 0 分；`needs_review` 取决于 `confidence < 0.7`；
   - 代码题：`student_code or "（未提交代码）"`，LLM 可能给 0 分。
5. 如果加条件边，路由函数要读 `parsed_questions`；空列表时跳 `END`，后续字段保持初始值（`pre_review_summary={}`、`weak_points=[]`、`published=False`），教师无法看到"解析失败"的具体原因，除非另外加错误字段。

| 场景 | 图行为 | parsed_questions | 后续 |
|---|---|---|---|
| 解析成功 | 继续 | 有学员答案 | 正常批改 |
| 解析失败（当前） | 继续 | `[]` → 合并成 DB 题目 + 空答案 | 全错/未作答，仍需教师看 |
| 解析失败 + 条件边 END | 结束 | `[]` | 报告字段为空 |

**递进追问。**

**追问 1 · 当前设计如何让教师知道"解析失败"？** 没有显式字段。教师看到的是全错/大量 `needs_review` 的报告，需要自己判断是学员没答还是文件解析失败。`parse_word_node` 只写日志，不写 State。要改进，可以加 `parse_error: Optional[str]` 字段，并在 `teacher_review.display_data` 里展示。

**追问 2 · 条件边应该加在 `parse_word` 后还是 `load_questions_meta` 后？** 加在 `parse_word` 后可以区分"Word 解析失败"；但即使解析失败，DB 题目仍可加载，教师仍可人工补批。加在 `load_questions_meta` 后可以判断"试卷是否有题目"（DB 查询为空），这是更致命的错误。当前两者都没有条件边，所以两种失败都会继续走到教师审核。按业务目标选择：如果希望"没题目就终止"，应加在 `load_questions_meta` 后。

**常见误答。** "解析失败会抛异常，图会中断。" 不会；节点自己捕获并返回空列表，图继续。

### 题 2 · `interrupt` 暂停后，`/confirm` 怎么找回同一张图的状态？

**面试官问法。** `teacher_review_node` 里 `interrupt(display_data)` 暂停时，State 存在哪里？`/confirm` 的 `ainvoke(Command(resume=decision))` 怎么知道恢复哪次执行？`thread_id` 怎么拼？如果 `_get_thread_id` 查不到 `student_id`，会怎样？如果没配 PG，进程重启后还能恢复吗？

**口述答案。** State 存在 checkpointer 里，按 `thread_id` 索引；`interrupt` 触发时 LangGraph 在节点边界写 checkpoint。`/confirm` 用同一个 `thread_id` 调 `ainvoke(Command(resume=decision))`，LangGraph 从该 thread 的最新 checkpoint 恢复，`interrupt()` 返回 `decision`。`thread_id` 是 `student_{student_id}_session_{submission_id}`；API 只有 `submission_id`，所以先查 `exam_submissions.student_id` 再拼。查不到时 `_get_thread_id` 兜底成 `student_unknown_session_{submission_id}`，和提交时的 thread 不一致，resume 找不到原 checkpoint。没配 PG 时用 MemorySaver，进程重启/多 worker 就丢了，无法恢复。

**展开推导。**

1. 提交时 `config = build_config(user_id, submission_id)`，`thread_id = student_{user_id}_session_{submission_id}`。
2. 图跑到 `teacher_review`，`interrupt(display_data)` 抛 `GraphInterrupt`；LangGraph 把当前 State、待恢复节点、`display_data` 写入 checkpointer；`ainvoke` 返回。
3. 前端轮询 `/status` 或 `/review/{session_id}` 读 checkpoint/DB 状态，展示 `display_data`。
4. 教师 `/confirm`：
   - `_get_thread_id(submission_id)` 查 DB 拿 `student_id`；
   - 拼同样的 `thread_id`；
   - `_graph.ainvoke(Command(resume=decision), config=config)`。
5. LangGraph 找到该 thread 的最新 checkpoint，恢复 `teacher_review` 节点，`interrupt()` 返回 `decision`；节点返回 `{"teacher_decision": decision}`，继续固定边。
6. 如果 `_get_thread_id` 走了兜底 `student_unknown...`，checkpoint 里没有这个 thread，恢复行为取决于 LangGraph：可能报错，也可能从空 State 开始跑（那样 `word_file_path` 等字段缺失，节点会 KeyError）。按代码推导，API 会捕获异常返回 500。
7. `MemorySaver` 是进程内字典；`AsyncPostgresSaver` 写 PG 三张表。跨进程恢复必须用 PG。

| 存储 | 提交/确认同进程 | 重启后 | 多 worker |
|---|---|---|---|
| MemorySaver | 可恢复 | 丢 | 可能找不到 |
| AsyncPostgresSaver | 可恢复 | 保留 | 可恢复（同一 DB） |

**递进追问。**

**追问 1 · 为什么 `_get_thread_id` 不直接存到 `exam_submissions` 表里？** 可以，而且更稳：提交时把 `thread_id` 写进 submission 行，确认时直接读，不依赖 `student_id` 反推。当前用 `student_id + submission_id` 重新拼，省了一个字段，但引入了"查不到 student_id 就拼错"的边界。`qa_sessions` 表就是这么做的（存 `thread_id`），Exam 没有。

**追问 2 · 教师重复点 `/confirm` 会怎样？** 第一次 resume 后图跑到 `END`，checkpoint 更新为完成态；第二次 `Command(resume=...)` 再调，没有待恢复的 `interrupt`，LangGraph 可能报错或从头执行（取决于实现）。`publish_results` 是"先删后插"，即使重跑也不会产生重复 `exam_reviews`；但状态/通知可能重复。API 没有幂等键/去重，按代码推导存在重复提交风险。

**常见误答。** "`interrupt` 会把整个图对象序列化到内存。" 存的是 State/checkpoint，不是 Python 图对象；图由 `build_exam_graph` 重建，恢复靠 `thread_id` 找 checkpoint。

### 题 3 · 为什么 `teacher_review` 是节点里的 `interrupt`，而不是图上的条件边/循环？

**面试官问法。** Exam 图没有条件边，那"等教师审核"是怎么实现的？如果把它做成"条件边：未审核 → 等待节点 → 回到 teacher_review"的循环，会有什么问题？`notify_teacher` 为什么在 `interrupt` 之前？

**口述答案。** 等待人工不是"业务分支"，而是"执行暂停"；LangGraph 用 `interrupt()` 在节点内部暂停，State 存 checkpoint，等外部 `Command(resume=...)` 恢复，不需要图上有循环。如果用条件边做轮询循环，图会一直占用执行资源/需要反复调度，还要自己实现"等待"和超时；`interrupt` 是专门为此设计的原语。`notify_teacher` 放在前面，是为了在暂停前把 DB 状态推进到 `pending_review`，前端轮询状态时能看到"待审核"，教师才知道可以来确认。

**展开推导。**

1. 图执行到 `teacher_review`，`interrupt(display_data)` 触发暂停；这不是异常流程，是 LangGraph 的受控中断。
2. checkpoint 保存：当前 State、下一个要执行的节点、`interrupt` 的 resume 值位置。
3. 外部通过 `Command(resume=decision)` 恢复；`interrupt()` 的返回值就是 `decision`，节点继续执行并返回 `teacher_decision`。
4. 如果改成循环：
   - 需要一个"检查教师是否提交"的节点，反复执行；
   - 需要超时/最大轮询次数，否则图可能长期占用；
   - 每次轮询都可能写 checkpoint，成本高；
   - 还要处理并发确认。
5. `notify_teacher` 在 `teacher_review` 前：
   - 先 `UPDATE exam_submissions SET status='pending_review'`；
   - 再暂停；
   - 前端按 status 判断"可审核"。
   如果顺序反过来，图先暂停、状态还是 `ai_processing`，前端可能不知道已经可审核（除非直接读 checkpoint）。

| 方案 | 等待方式 | 资源占用 | 恢复 |
|---|---|---|---|
| `interrupt` | 暂停，不执行 | 低 | `Command(resume=...)` |
| 条件边轮询 | 反复调度节点 | 高 | 自己实现 |
| 外部队列 | 图结束，外部再触发 | 低 | 需要重新拼 State |

**递进追问。**

**追问 1 · `notify_teacher` 更新状态成功、但 `interrupt` 写 checkpoint 失败，会怎样？** DB 状态是 `pending_review`，但 checkpoint 没保存/没到暂停点；教师看到"待审核"却没有可恢复的图。`/confirm` 可能找不到 thread 或从更早的 checkpoint 恢复。当前没有事务把 DB 更新和 checkpoint 绑在一起，属于跨系统一致性缺口；按代码推导存在这个窗口，实际概率取决于存储。

**追问 2 · 如果教师一直不确认，图会一直暂停吗？** `interrupt` 暂停不消耗执行资源，checkpoint 会一直留着；没有超时/过期清理逻辑（至少这个文件里没有）。需要外部定时任务清理长期 `pending_review` 的 submission/checkpoint。当前代码没有。

**常见误答。** "`interrupt` 会抛异常导致图失败。" 它是有意的暂停原语；`ainvoke` 正常返回，恢复靠 `Command(resume=...)`，不是错误处理。
