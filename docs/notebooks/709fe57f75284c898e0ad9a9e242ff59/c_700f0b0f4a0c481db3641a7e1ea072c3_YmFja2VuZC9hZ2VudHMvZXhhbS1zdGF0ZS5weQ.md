# backend/agents/exam/state.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/exam/state.py`，共 365 行。它包含两部分：

1. **五个 Pydantic 模型**（L53–166）：给 LLM 结构化输出用的 Schema，以及教师确认决策的入参模型；
2. **`ExamState`**（L180–365）：LangGraph 的数据总线，用 `TypedDict` 定义所有字段。

读这个文件要先区分两类"类型"：

- **Pydantic `BaseModel`**：运行时会校验/转换字段，`with_structured_output(Model)` 用它约束 LLM 返回的 JSON，节点拿到的是模型对象，可以 `.model_dump()` 转 dict。
- **`TypedDict`**：运行时仍是普通 dict，不校验、不补默认值；它只告诉 IDE 和 LangGraph"有哪些字段、类型是什么"。

这两类模型不是一回事：`ExamState` 里存的是 dict（Pydantic 模型 `model_dump()` 之后的结果），不是 Pydantic 对象本身。

## 一、Pydantic 模型：LLM 结构化输出的契约

### 1. `ScoringPointResult`：单个得分点（L53–76）

```python
class ScoringPointResult(BaseModel):
    point_id: str       # 得分点 ID（scoring_points.id）
    point_desc: str     # 得分点描述
    point_score: int    # 该得分点满分
    earned: bool        # 是否得分
    evidence: str       # 得分证据（earned=True 时）
    missing: str        # 失分原因（earned=False 时）
```

一道简答题会被拆成多个得分点，LLM 对每个点判断"得了没得"。这个模型是 `SubjectiveReviewResult.point_results` 的元素类型。

**注意：模型没有校验"`earned=True` 必须有 evidence、`earned=False` 必须有 missing"。** 字段只是 `str`，LLM 可以都填空字符串；代码也没有后校验。这是按模型定义推导，实际输出质量取决于 Prompt 和模型。

### 2. `SubjectiveReviewResult`：一道简答题的批改结果（L78–102）

```python
class SubjectiveReviewResult(BaseModel):
    question_id: str
    student_answer: str
    total_score: int
    full_score: int
    confidence: float
    point_results: list[ScoringPointResult]
    overall_comment: str
```

它是 `get_structured_llm("exam_subjective", SubjectiveReviewResult)` 绑定的 Schema。LLM 返回后，`nodes.py` 的 `_review_one_subjective` 直接读：

- `result.total_score` → 批改结果 `score`
- `result.full_score` → 批改结果 `full_score`
- `result.confidence` → 是否 `needs_review`（`< 0.7`）
- `result.point_results` → `[p.model_dump() for p in ...]`
- `result.overall_comment` → `ai_feedback`

**模型没有约束 `total_score` 的范围。** 没有 `ge=0`/`le=full_score`，也没有 validator 检查"总分等于各得分点 earned 分值之和"。如果 LLM 给出 `total_score=99` 或负数，Pydantic 会照单全收；`nodes.py` 也没有二次裁剪（代码里只有代码题做了 `min(..., full_score)`，简答题没有）。这是考试批改里最值得注意的数值风险。

`confidence: float` 也没有 `[0,1]` 约束；`needs_review = confidence < 0.7`，如果模型给 2.0，不会被标记复核。

### 3. `WeakPoint`：单个知识薄弱点（L104–126）

```python
class WeakPoint(BaseModel):
    tag: str
    wrong_count: int
    total_count: int
    question_nos: list
    suggestion: str
```

`question_nos: list` 没有指定元素类型（`list[int]` 更精确），Pydantic 会接受任意元素；实际 Prompt 要求题号列表。

`total_count` 的语义是"该知识点下总共的题数"，但 `nodes.py` 的规则聚合路径只遍历失分题，`total_count` 和 `wrong_count` 会同步 +1，实际等于错题数，不是总题数。这是字段语义与实现不一致，详见 `exam-nodes.py.md`。

### 4. `WeakPointsReport`：薄弱点报告（L128–143）

```python
class WeakPointsReport(BaseModel):
    weak_points: list[WeakPoint]
    overall_summary: str
```

`get_structured_llm("exam_subjective", WeakPointsReport)` 绑定；节点把 `report.weak_points` 逐个 `model_dump()`，把 `report.overall_summary` 写进 `weak_points_summary`。

### 5. `TeacherDecision`：教师确认决策（L145–166）

```python
class TeacherDecision(BaseModel):
    action: str         # "approve" / "modify"
    modifications: list # [{"question_id", "new_score", "comment"}, ...]
    teacher_id: str
```

**这个模型在实际代码里没有被 `with_structured_output` 使用，也没有在 API 层做 `TeacherDecision(**decision)` 校验。** API 的 `/confirm` 直接拼一个 dict：

```python
decision = {
    "action": req.action,
    "modifications": req.modifications,
    "teacher_id": current_user["user_id"],
}
```

然后 `Command(resume=decision)`。`TeacherDecision` 更像"文档模型"：说明 resume 值的期望结构，但运行时没有强制。`action` 只是 `str`，不是 `Literal["approve","modify"]`；API 层单独校验了 `action in ("approve","modify")`，所以入口是安全的。`modifications` 也没有元素模型，具体字段由 `apply_teacher_decision_node` 用 `.get()` 读取。

## 二、`ExamState` 字段分组（L180–365）

`ExamState` 有七组字段：

| 分组 | 字段 | 写入节点 |
|---|---|---|
| 请求上下文 | `messages`、`student_id`、`tenant_id`、`session_id`、`exam_id`、`submission_id`、`word_file_path` | API 初始 State |
| 解析结果 | `parsed_questions` | `parse_word`、`load_questions_meta` |
| 三轨批改 | `objective_results`、`subjective_results`、`code_results` | `run_three_tracks` |
| 汇总 | `pre_review_summary` | `aggregate_results` |
| 薄弱点 | `weak_points`、`weak_points_summary` | `analyze_weak_points` |
| HitL | `teacher_notified`、`teacher_decision` | `notify_teacher`、`teacher_review` |
| 最终/降级 | `final_results`、`published`、`fallback_used`、`structured_output` | `apply_teacher_decision`、`publish_results` |

### ① 请求上下文

```python
messages: Annotated[list, add_messages]
student_id: str
tenant_id: str
session_id: str
exam_id: str
submission_id: str
word_file_path: str
```

**`messages` 的 reducer 在 Exam 图里实际上没被用到。** 初始 State 是 `[]`，九个节点没有任何一个返回 `messages`；`teacher_review` 的 `display_data` 也不写消息。它存在主要是为了和 QA/Resume/Interview 的 State 结构保持一致，以及未来可能加对话式批改。`add_messages` 本身工作正常，只是没有写入方。

**`session_id` 与 `submission_id` 的关系。** API 初始 State 里 `"session_id": submission_id`，`build_config` 也用 `submission_id` 拼 `thread_id`。所以 Exam 的 checkpoint 键实际是 `student_{student_id}_session_{submission_id}`。`session_id` 字段更多是给前端轮询/状态接口用，图内没有拿它做业务查询。

**`word_file_path` 是本地临时路径。** API 上传后写到临时目录，`parse_word_node` 读它；后台任务完成回调会删除临时文件（`v1/exam.py` 的 `_cleanup`）。图内不负责清理。

### ② 解析结果：`parsed_questions`

字段类型只写了 `list`，实际元素结构由两个节点约定：

```python
{
  "question_id": "uuid",        # load_questions_meta 从 DB 补
  "question_no": 1,
  "question_type": "single_choice",
  "content": "...",
  "student_answer": "...",       # parse_word 从 Word 解析
  "correct_answer": "...",       # DB 标准答案
  "scoring_points": [{"id","desc","score"}],
  "full_score": 10,
  "knowledge_tag": "Spring IOC",
}
```

**`load_questions_meta` 会用 DB 数据覆盖写整个 `parsed_questions`。** `parse_word` 只产出 `question_no/header_text/student_answer`，`load_questions_meta` 以 DB 题目为主，按 `question_no` 合并学员答案，补齐 `question_id/content/correct_answer/scoring_points/full_score/knowledge_tag`。所以后续三轨节点读到的都是"合并后"的结构。

### ③ 三轨批改结果

三个字段都是 `list`，无 reducer，**后写覆盖**：

- `objective_results`：客观题，规则引擎，每条含 `question_id/question_no/question_type/knowledge_tag/content/student_answer/correct_answer/is_correct/score/full_score/needs_review/ai_feedback`。
- `subjective_results`：简答题，LLM 评分，每条含 `score/full_score/confidence/needs_review/point_results/ai_feedback` 等。
- `code_results`：代码题，LLM 综合评估，每条含 `score/full_score/confidence/needs_review/quality_feedback/ai_feedback`。

**为什么一个节点写三个字段也安全。** `run_three_tracks_node` 是一个节点：内部用 `asyncio.gather` 跑三轨，拿到三个结果后一次性返回 `{objective_results, subjective_results, code_results}`。同一节点写入是顺序合并，不存在并发写同一个 channel 的问题。如果把三轨拆成三个并行节点，每个都返回自己的列表，因为没有 reducer，LangGraph 会在同一 superstep 里对同一/不同字段做更新；不同字段各写各的没问题，但如果重复写同一个字段（比如重试/多分支）就会冲突。当前设计用"一个节点收口"规避了这个问题。

**无 reducer 的另一个后果：重试会覆盖，不会追加。** 如果 `run_three_tracks` 因异常被重跑，三个字段会被新结果整体替换，不会出现"两轮结果拼在一起"；这正好是批改想要的幂等语义。

### ④ 汇总：`pre_review_summary`

```python
pre_review_summary: dict
# {"total_score": 72, "full_score": 100, "score_rate": 0.72,
#  "needs_review_count": 3, "by_question": [...]}
```

`aggregate_results_node` 把三轨结果合并、按 `question_no` 排序、算总分/满分/得分率/需复核数，`by_question` 保存每题明细。后续 `analyze_weak_points`、`teacher_review`、`apply_teacher_decision` 都从 `by_question` 读。

**注意：`full_score` 是"已批改题目的满分之和"，不是试卷配置的满分。** 如果某一轨异常返回空列表，那类题不会出现在 `by_question` 里，`full_score` 会变小，`score_rate` 可能被抬高。详见 `exam-nodes.py.md` 的 `run_three_tracks`/`aggregate_results`。

### ⑤ 薄弱点

`weak_points` 是 `list[dict]`（`WeakPoint.model_dump()` 的结果），`weak_points_summary` 是字符串。全对时节点返回 `weak_points=[]` 和"本次试卷全部答对，表现优秀！"。

### ⑥ HitL：`teacher_notified` 与 `teacher_decision`

- `teacher_notified: bool`：`notify_teacher_node` 把 `exam_submissions.status` 改成 `pending_review` 后返回 True。字段注释说"用于防止重复通知"，但节点没有检查旧值，也没有真正的通知动作（邮件/站内信）；重复执行会重复 UPDATE，字段仍为 True。
- `teacher_decision: Optional[dict]`：`teacher_review_node` 里 `interrupt(display_data)` 的返回值。图暂停时 State 由 checkpointer 保存；教师 `/confirm` 用 `Command(resume=decision)` 恢复，`interrupt()` 返回这个 dict。`None` 表示还没审核。

**`teacher_decision` 的结构没有运行时校验。** 如果 resume 传了 `None`，`teacher_review_node` 里的 `teacher_decision.get("action", "unknown")` 会抛 `AttributeError`；如果传了字符串，也会在 `.get` 处失败。API 层正常传 dict，所以这是防御性缺口，按代码推导。

### ⑦ 最终结果与降级标记

- `final_results: list`：`apply_teacher_decision_node` 从 `pre_review_summary.by_question` 复制一份，给每题加 `final_score`（初始等于 AI `score`），教师 `modify` 时再覆盖。**它的元素是"三轨混合结果"**（客观/简答/代码的 dict 混在一起），不是只有简答题；字段注释说"格式和 subjective_results 类似"容易误导。
- `published: bool`：`publish_results_node` 写库成功后返回 True。
- `fallback_used: bool`：State 注释说"LLM 超时改用规则评分"时置 True，但**九个节点都没有写这个字段**。即使某一轨异常被 `run_three_tracks` 吞掉，`fallback_used` 仍是初始的 False。只有 `core/retry.py` 的 `_exam_code_fallback`/`_exam_subjective_fallback` 会返回 `fallback_used=True`，但它们是按 `agent_type="exam_code"/"exam_subjective"` 注册的，不是整张 Exam 图的 `"exam"`；Orchestrator 对 `agent_type="exam"` 没有对应 fallback，会走 `_system_fallback_response("exam")`。这个契约在 `exam-nodes.py.md` 里展开。
- `structured_output: Optional[dict]`：State 注释说"LLM 结构化输出的原始结果，用于调试/审计"；实际 `publish_results` 写的是发布摘要 `{submission_id, final_score, full_score, score_rate, weak_points, weak_points_summary, published}`，不是原始 LLM JSON。原始 LLM 结果被写进 `exam_reviews.ai_raw_result`（每题 `json.dumps(r)`）。

## 三、执行前 → 执行后：一条完整批改链路的 State 变化

执行前（API 初始 State）：

```python
{
  "messages": [],
  "student_id": "u1", "tenant_id": "tenant_default",
  "session_id": "sub-1", "exam_id": "exam-1", "submission_id": "sub-1",
  "word_file_path": "/tmp/answer.docx",
  "parsed_questions": [], "objective_results": [], "subjective_results": [],
  "code_results": [], "pre_review_summary": {}, "weak_points": [],
  "weak_points_summary": "", "teacher_decision": None, "final_results": [],
  "structured_output": None, "fallback_used": False,
  "teacher_notified": False, "published": False,
}
```

| 节点 | 写入字段 | 关键值 |
|---|---|---|
| `parse_word` | `parsed_questions` | 从 Word 解析的 `question_no/header_text/student_answer` |
| `load_questions_meta` | `parsed_questions`（覆盖） | DB 题目 + 学员答案 + 得分点 |
| `run_three_tracks` | `objective_results/subjective_results/code_results` | 三轨结果 |
| `aggregate_results` | `pre_review_summary` | 总分、满分、得分率、需复核数、`by_question` |
| `analyze_weak_points` | `weak_points/weak_points_summary` | 薄弱点列表与总结 |
| `notify_teacher` | `teacher_notified=True` | DB 状态 `pending_review` |
| `teacher_review` | `teacher_decision` | `interrupt` 恢复后的教师决策 |
| `apply_teacher_decision` | `final_results` | 每题加 `final_score`，按需覆盖 `teacher_score/teacher_comment` |
| `publish_results` | `published=True`、`structured_output` | 写 `exam_reviews`、更新 `exam_submissions` |

## 面试题

### 题 1 · 为什么 `ExamState` 只有 `messages` 有 reducer，三轨结果不加？

**面试官问法。** `ExamState.messages` 用了 `add_messages`，`objective_results`/`subjective_results`/`code_results` 都是裸 `list`。三轨是并行批改，为什么不会冲突？如果把它们拆成三个并行节点，每个节点返回自己的列表，会怎样？重试 `run_three_tracks` 时，结果是追加还是覆盖？

**口述答案。** 三轨虽然"并行"，但并行发生在 `run_three_tracks_node` **内部**（`asyncio.gather`），对外仍然是一个节点一次性返回三个字段，所以不存在多个 LangGraph 节点同时写同一 channel 的冲突。如果拆成三个并行节点，各自写不同字段没问题；但如果它们都写同一个字段，或者同一节点被重试/多分支写同一字段，没有 reducer 就会触发无效更新（LangGraph 无法合并）。重试 `run_three_tracks` 是覆盖，不是追加，因为无 reducer 的字段是后写替换先写，这正好避免重复批改结果叠加。

**展开推导。**

1. `run_three_tracks_node`（nodes.py L744–839）内部：
   ```python
   raw = await asyncio.gather(
       _run_objective_track(objective_qs),
       _run_subjective_track(subjective_qs),
       _run_code_track(code_qs),
       return_exceptions=True,
   )
   ```
   三轨是协程级并行，不是图节点级并行。
2. 节点最后返回一个 dict，包含三个键；LangGraph 把这一个更新应用到 State。
3. 三个字段没有 reducer → 新值替换旧值。节点只执行一次，所以是"本轮结果替换初始空列表"。
4. 如果拆成三个节点，每个节点写自己的字段：不同 channel 不冲突；但如果某个字段被两个节点写（例如都写 `fallback_used`），就需要 reducer 或合并逻辑。
5. `messages` 需要追加，因为多轮对话要保留历史；Exam 目前没有节点写 `messages`，reducer 处于"备用"状态。

| 设计 | 写入方 | 冲突风险 | 重试行为 |
|---|---|---|---|
| 当前：一个节点三字段 | `run_three_tracks` | 无 | 覆盖 |
| 拆三个节点、各写各的 | 三个节点 | 不同字段无冲突 | 覆盖 |
| 拆三个节点、都写同一列表 | 三个节点 | 同一 superstep 冲突 | 需 reducer |
| `messages` | 生成节点（未来） | 追加 | 保留历史 |

**递进追问。**

**追问 1 · 如果给 `objective_results` 加一个"列表追加" reducer，重试会怎样？** 重试会把同一批客观题结果再追加一遍，`aggregate_results` 里同一题出现两次，总分翻倍。无 reducer 的覆盖语义反而更适合"批改结果"这种幂等场景。要追加语义，必须同时加去重（按 `question_id` 替换而不是追加）。

**追问 2 · `messages` 的 reducer 在 Exam 里没被用，能删吗？** 可以删，当前不影响执行；但删了以后如果未来加"教师与 AI 对话式复核"节点，就要重新加回来。保留它更多是接口一致性/扩展性，不是当前功能需要。按代码推导，删掉 `add_messages` 不会改变现有九节点的行为，因为没人写 `messages`。

**常见误答。** "并行批改所以三个列表一定要 reducer。" 并行的是节点内部的协程，不是图节点；State 更新只发生一次。

### 题 2 · `TeacherDecision` 是 Pydantic 模型，为什么 API 还用裸 dict 恢复图？

**面试官问法。** `TeacherDecision` 定义了 `action/modifications/teacher_id`，但 `/confirm` 没有用它校验，而是直接 `Command(resume=decision)`。图恢复后 `teacher_review_node` 怎么拿到这个值？`apply_teacher_decision_node` 怎么用？如果 `teacher_decision` 是 `None` 或字段缺失，会发生什么？

**口述答案。** `interrupt(display_data)` 暂停图，教师 `/confirm` 时 `Command(resume=decision)` 把 `decision` 作为 `interrupt()` 的返回值；`teacher_review_node` 把它写进 `teacher_decision`，`apply_teacher_decision_node` 用 `.get("action", "approve")` 和 `.get("modifications", [])` 读取。API 层只校验了 `action` 的枚举，没有用 `TeacherDecision` 做完整校验；`modifications` 的元素结构由 `apply` 节点按 `.get("question_id")`/`.get("new_score")`/`.get("comment")` 容错。如果 `teacher_decision` 是 `None`，`teacher_review_node` 里的 `teacher_decision.get(...)` 会在日志行抛 `AttributeError`；如果字段缺失，`apply` 默认 `approve`，不修改分数。

**展开推导。**

1. `teacher_review_node`（nodes.py L1135–1172）：
   ```python
   display_data = {...}
   teacher_decision = interrupt(display_data)
   logger.info(..., action=teacher_decision.get("action", "unknown"))
   return {"teacher_decision": teacher_decision}
   ```
   `interrupt` 是 LangGraph 的暂停原语：第一次执行到这里会抛 `GraphInterrupt`，把 State 存 checkpoint；`Command(resume=...)` 恢复时，`interrupt` 返回 resume 值，节点继续往下走。
2. API `/confirm`（v1/exam.py L839–855）拼 dict，校验 `action in ("approve","modify")`，然后 `_graph.ainvoke(Command(resume=decision), config=...)`。
3. `apply_teacher_decision_node`（nodes.py L1186–1243）：
   ```python
   decision = state.get("teacher_decision", {})
   action = decision.get("action", "approve")
   modifications = decision.get("modifications", [])
   ```
   `approve` 时只给每题加 `final_score = score`；`modify` 时按 `question_id` 找题，覆盖 `teacher_score/final_score`、`teacher_comment`、`reviewed_by`。
4. `publish_results_node` 读 `state.get("teacher_decision", {}).get("teacher_id", "") or None`，写 `exam_reviews.reviewed_by`。
5. `TeacherDecision` 模型没有被实例化，所以它的字段类型/必填约束都不生效；实际契约由 API 和 `apply` 节点的 `.get` 共同维护。

| 输入 | `teacher_review_node` | `apply_teacher_decision_node` | 结果 |
|---|---|---|---|
| `{"action":"approve",...}` | 正常 | `action=approve` | AI 分即最终分 |
| `{"action":"modify","modifications":[...]}` | 正常 | 按题覆盖 | 教师分优先 |
| `{"action":"modify","modifications":[]}` | 正常 | 不覆盖 | 等同 approve |
| `{}` | `action="unknown"` | `action=approve` | 默认通过 |
| `None` | `.get` 抛错 | 不会执行 | 图恢复失败 |

**递进追问。**

**追问 1 · 为什么不让 `teacher_review_node` 里用 `TeacherDecision(**teacher_decision)` 校验？** 可以做，但会把"教师输入不合法"变成节点异常，可能让整张图在恢复时失败；当前选择在 API 入口校验 `action`，节点内部用 `.get` 容错，容忍部分字段缺失，保证发布流程能走完。代价是 `modifications` 的结构错误不会被早发现，只会被跳过。

**追问 2 · 如果教师 `modify` 了一个不存在的 `question_id`，会怎样？** `id_to_idx` 里找不到，`if qid in id_to_idx` 为假，直接跳过；不报错，也不改分。教师以为改了，实际没改。要避免这种静默失败，应该在 API 层校验 `question_id` 是否属于该 `submission`，或返回"部分修改未命中"的提示。

**常见误答。** "`TeacherDecision` 会在 resume 时自动校验。" 不会；没有代码实例化它，它只是文档/未来扩展用的模型。

### 题 3 · `fallback_used`、`teacher_notified`、`structured_output` 的注释和实际行为一致吗？

**面试官问法。** State 注释说 `fallback_used=True` 表示"LLM 超时改用规则评分"，九个节点里谁写这个字段？`teacher_notified` 说"防止重复通知"，`notify_teacher` 有检查旧值吗？`structured_output` 说"LLM 结构化输出原始结果"，`publish_results` 写的是什么？

**口述答案。** 三个字段的注释都和实际有偏差。`fallback_used` 没有任何节点写；三轨异常被 `run_three_tracks` 吞掉后仍是 False，只有 retry 的 `exam_code`/`exam_subjective` fallback 会置 True，但它们不是整张图的 `"exam"` 类型。`teacher_notified` 节点只做一次 UPDATE 并返回 True，没有检查旧值，也没有真正发通知；重复执行会重复 UPDATE。`structured_output` 在 Exam 图里由 `publish_results` 写成发布摘要（最终分、得分率、薄弱点等），不是 LLM 原始 JSON；原始结果在 `exam_reviews.ai_raw_result` 里。

**展开推导。**

1. `fallback_used`：
   - 初始 State 是 `False`（API L229）；
   - `run_three_tracks` 对失败轨只记日志、把结果置空，不写 `fallback_used`；
   - `_review_one_subjective` 单题失败时构造 `needs_review=True` 的占位结果，也不写 `fallback_used`；
   - `_llm_code_review` JSON 解析失败时返回 0 分/0 置信度，不写 `fallback_used`；
   - 只有 `core/retry.py` 的 `_exam_code_fallback`/`_exam_subjective_fallback` 会返回 `fallback_used=True`，key 是 `"exam_code"`/`"exam_subjective"`，不是 `"exam"`。Orchestrator 的 `with_retry(agent_type="exam")` 在 fallback_map 里找不到 handler，最终走 `_system_fallback_response("exam")`，返回 `{"messages": [], "fallback_used": True, "system_fallback": True}`。
2. `teacher_notified`：
   - `notify_teacher_node` 执行 `UPDATE exam_submissions SET status='pending_review' WHERE id=:submission_id`，返回 `{"teacher_notified": True}`；
   - 没有 `SELECT` 旧值，没有 `if not state.get("teacher_notified")`，也没有邮件/站内信调用；
   - 重复执行只是重复 UPDATE，字段保持 True。
3. `structured_output`：
   - `publish_results_node` 返回 `{"published": True, "structured_output": {...}}`，内容是 `submission_id/final_score/full_score/score_rate/weak_points/weak_points_summary/published`；
   - 这不是 LLM 原始 JSON；每题原始结果在 `exam_reviews.ai_raw_result = json.dumps(r)`；
   - 如果按注释去 `structured_output` 找 LLM 原始输出，会找不到。

| 字段 | 注释语义 | 实际写入方 | 实际值 |
|---|---|---|---|
| `fallback_used` | LLM 超时改规则评分 | 无（图内） | 初始 False，除非 retry 系统兜底 |
| `teacher_notified` | 防重复通知 | `notify_teacher` | 恒 True，无检查 |
| `structured_output` | LLM 原始 JSON | `publish_results` | 发布摘要 |

**递进追问。**

**追问 1 · 如果想让 `fallback_used` 真正反映"某一轨失败"，怎么改？** 在 `run_three_tracks_node` 里维护一个 `fallback_used = any(isinstance(x, Exception) for x in raw)`，并返回该字段；单题失败（简答占位、代码 JSON 解析失败）也应置 True。注意无 reducer 的布尔字段是覆盖语义，返回 True 会覆盖初始 False；如果同一轮多个节点都写，需要合并逻辑（OR）。

**追问 2 · `teacher_notified` 如果要做成真正的幂等通知，应该怎么改？** 先查 `exam_submissions.status` 或单独的 `notified_at` 字段，只在状态不是 `pending_review` 时发通知；把"发通知"和"更新状态"放在同一个事务/补偿逻辑里，失败可重试。当前只有状态 UPDATE，没有通知渠道，所以"防重复"没有实际意义。

**常见误答。** "三轨并行失败会自动降级并标记 fallback_used。" 不会；失败轨只置空列表，`fallback_used` 不变，聚合时满分会跟着变小。
