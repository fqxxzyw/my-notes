# backend/agents/interview/state.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/interview/state.py`，共 99 行。它定义模拟面试 Agent 的四类模型：

1. 两个枚举：`InterviewStage`、`AnswerQuality`；
2. 报告 Schema：`DimensionEval`、`InterviewReport`、`ReportWrapper`；
3. 主 State：`InterviewState`（22 个字段）；
4. 无 I/O、无 LLM、无自测代码。

前置知识：`str, Enum` 混用（枚举值就是字符串，可直接和 `state` 里的 str 比较）、Pydantic 嵌套模型、`TypedDict` 与 `Annotated[..., add_messages]`、LangGraph 多轮对话的 checkpoint 恢复。

## 阶段枚举 InterviewStage（L11–L17）

```python
class InterviewStage(str, Enum):
    WARMUP    = "warmup"      # 热身：邀请自我介绍
    TECH_BASE = "tech_base"   # 技术基础：题库问答
    PROJECT   = "project"     # 项目深挖：针对简历项目追问
    CLOSING   = "closing"     # 反问收尾：让学员提问
    FINISHED  = "finished"    # 终态：触发报告生成
```

阶段是单向状态机：

```text
warmup → tech_base → project → closing → finished
```

推进逻辑不在这个文件里，而在 `nodes.py` 的 `check_stage_node`（L347–L437）和 `_next_stage`（L473–L491）。`InterviewStage` 只是取值定义；State 里的 `current_stage` 类型是 `str`，不是枚举，所以节点里统一用 `.value` 比较：

```python
if state.get("current_stage") == InterviewStage.FINISHED.value:
    ...
```

`FINISHED` 是唯一终态，路由到 `generate_report`；其余阶段走正常对话路径。`WARMUP` 只有 1 轮，`CLOSING` 满 2 轮结束；这些阈值在 `nodes.py` 的 `STAGE_MIN_TURNS`/`STAGE_MAX_TURNS`（L39–L50）里。

## 回答质量枚举 AnswerQuality（L20–L25）

```python
class AnswerQuality(str, Enum):
    EXCELLENT = "excellent"   # 优秀：有技术细节/量化/原理
    ADEQUATE  = "adequate"    # 基本及格：方向对但缺深度
    WEAK      = "weak"        # 较弱：方向偏或太表面
    NO_ANSWER = "no_answer"   # 未作答：明说不知道或为空
```

这个枚举直接驱动两类决策：

| 质量 | 技术基础阶段（`_respond_tech_base`） | 项目阶段（`_respond_project`） |
|---|---|---|
| `excellent` | 可追问（`followup_count < 2`） | 可追问 |
| `adequate` | 不追问，换下一题 | 可追问（门槛更低） |
| `weak` | 换下一题 | 不追问，切下一个项目/综合题 |
| `no_answer` | 换下一题 | 不追问，切下一个项目/综合题 |

`evaluate_answer_node` 在 WARMUP 阶段直接给 `adequate`，不调用 LLM；非 WARMUP 才做 Think + 主评估。`AnswerQuality` 只是标签，真正的追问条件在 `generate_response` 的各个 `_respond_*` 子函数里。

注意：`last_answer_quality` 在 State 里是 `str`，不是枚举；节点里用 `AnswerQuality.EXCELLENT.value` 比较。如果外部传入大写 `"EXCELLENT"`，比较会失败，按 `adequate` 处理。

## 报告 Schema（L28–L58）

### DimensionEval（L28–L36）

```python
class DimensionEval(BaseModel):
    dimension: str = Field(description="评估维度名称")
    score: int = Field(description="得分 0-100")
    comment: str = Field(description="1-2句评语")
    highlights: list[str] = Field(default_factory=list, description="亮点列举")
    weaknesses: list[str] = Field(default_factory=list, description="薄弱点列举")
```

五个维度由 Prompt 规定：技术深度 35%、表达逻辑 20%、项目经验 25%、抗压反应 10%、整体印象 10%。`DimensionEval` 本身不校验“必须正好 5 个”或“维度名必须是什么”，只校验类型；数量/名称约束在 Prompt 和下游 API 展示里，Pydantic 不强制。

`score` 是 `int`，没有 `ge=0, le=100`；模型返回 120 也能通过。

### InterviewReport（L39–L53）

```python
class InterviewReport(BaseModel):
    dimensions: list[DimensionEval]
    overall_score: int = Field(description="综合得分 0-100（五维度加权平均）")
    strengths: list[str] = Field(description="2-3条核心优势")
    improvements: list[str] = Field(description="2-3条重点提升方向")
    overall_comment: str = Field(description="2-3句综合评语")
    recommended_topics: list[str] = Field(description="建议重点复习的3-5个知识点")
    next_step_advice: str = Field(description="下一步备考建议（1-2句）")
```

`InterviewReport` 是 `generate_report_node` 的结构化输出目标（`nodes.py` L1086–L1087）。`overall_score` 的“加权平均”只是 Prompt 要求，代码不会重新按权重计算；模型返回多少就是多少。

### ReportWrapper（L56–L58）

```python
class ReportWrapper(BaseModel):
    report: InterviewReport
```

同 resume 的 `IssueList`，这是为了满足结构化输出“顶层必须是对象”的约束。但要注意：

- **正式 `nodes.py` 使用的是 `InterviewReport`，不是 `ReportWrapper`**（L1086–L1087）；
- `nodes-实战演示.py` 使用的是 `ReportWrapper`（L1009），并把 `result.report.model_dump()` 作为报告。

所以 `ReportWrapper` 在当前正式链路里是“定义了但没用”的模型；它的存在可能是为演示版/兼容旧版本保留。

## 主 State InterviewState（L61–L99）

```python
class InterviewState(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]
    student_id: str
    tenant_id: str
    session_id: str
    target_position: str

    resume_review_id: Optional[str]
    resume_projects: list[dict]
    resume_skills: list[str]

    current_stage: str
    stage_turn_count: int
    total_turn_count: int
    max_turns: int

    question_bank: list[dict]
    current_question: Optional[dict]
    projects_asked: list[str]

    last_answer_quality: str
    followup_count: int

    existing_summary: Optional[str]
    should_summarize: bool

    report: Optional[dict]
    fallback_used: bool
    structured_output: Optional[dict]
```

共 22 个字段，按用途分组如下：

| 分组 | 字段 | 写入者 | 读取者 |
|---|---|---|---|
| 请求上下文 | `messages` | API 每轮追加 | 所有 LLM 节点、报告 |
| | `student_id`/`tenant_id`/`session_id` | API 初始/每轮 | `load_context`、`save_report`、`save_memory` |
| | `target_position` | API 初始；`load_context` 可覆盖 | 出题、System Prompt、报告 |
| 简历联动 | `resume_review_id` | API 初始 | `load_context` |
| | `resume_projects`/`resume_skills` | `load_context` | `_respond_project` |
| 阶段控制 | `current_stage` | `load_context`/`check_stage` | 路由、所有 `_respond_*` |
| | `stage_turn_count` | `load_context`/`evaluate_answer`/`check_stage` | 阶段推进、过渡语 |
| | `total_turn_count` | `load_context`/`evaluate_answer` | 强制结束、报告 |
| | `max_turns` | `load_context` 默认 40 | 强制结束 |
| 题目管理 | `question_bank` | `load_context`/`_respond_tech_base` | 选题、阶段推进 |
| | `current_question` | `_respond_tech_base`/`_respond_project`/`check_stage` | 评估、追问、反馈 |
| | `projects_asked` | `_respond_project` | 防止重复深挖 |
| 质量追踪 | `last_answer_quality` | `load_context`/`evaluate_answer` | 追问/换题决策 |
| | `followup_count` | `load_context`/`_respond_*`/`check_stage` | 追问上限 2 |
| 记忆 | `existing_summary` | `load_context` | System Prompt、报告 |
| | `should_summarize` | `generate_response` | `save_memory` |
| 结果 | `report` | `generate_report` | `save_report`、API |
| | `fallback_used` | 无正式写入 | Orchestrator/API |
| | `structured_output` | `generate_report` | API |

### 几个契约细节

1. **`messages` 使用 `add_messages`**：API 的 chat 只传 `{"messages": [HumanMessage(...)]}`（`v1/interview.py` L305–L314），LangGraph 会把新消息追加到 checkpoint 恢复的历史后面，而不是覆盖。没有这个注解，每轮都会丢掉历史。
2. **`current_question` 有两种形状**：
   - 技术题：`{"id","content","difficulty","tags","asked"}`；
   - 项目题：`{"content":"项目深挖：xxx","project_name":"xxx","tech_stack":[...]}`。
   下游用 `.get("content")` 兼容，但 `_respond_tech_base` 会取 `current_q["id"]`/`current_q["tags"]`，如果误把项目 dict 放进技术阶段，可能 `KeyError`。
3. **`current_stage` 是 `str` 而不是 `InterviewStage`**：便于直接 JSON 序列化和 API 返回；代价是失去类型检查，拼写错误只能在运行时暴露。
4. **`fallback_used` 在正式节点里没有写入点**：报告生成失败时 `generate_report_node` 用硬编码报告，但没有把 `fallback_used` 置 True。Orchestrator/API 读到的仍是初始 `False`（除非外部显式传）。
5. **`report` 是 `Optional[dict]`**：正常结束时由 `generate_report` 写入 `InterviewReport.model_dump()`；未结束时为 None。`save_report` 用 `state.get("report", {})`，None 时会得到 `{}` 并写库（如果路由错误地在未生成报告时进入保存）。
6. **`structured_output` 只在报告路径写入**：正常对话轮次为 None；面试结束后包含 `session_id`、`report`、`total_turns`。

## 数据流与阶段推进

### 首轮

API 的 `start_session` 构造全量 22 字段（`v1/interview.py` L155–L201），`messages` 是 `[HumanMessage("[开始面试]")]`，`total_turn_count=0`，`current_stage="warmup"`。图执行：

```text
load_context（首轮初始化）
→ check_stage（warmup，stage_turns=0，不推进）
→ evaluate_answer（total=0 或 warmup，跳过评估，计数 +1）
→ generate_response（warmup，开场白）
→ save_memory
```

### 后续轮

API 只传新消息和三个 ID；checkpoint 恢复其余字段。图执行：

```text
load_context（非首轮，只刷新 summary）
→ check_stage（可能推进阶段）
→ evaluate_answer（评估/快速 no_answer，计数 +1）
→ generate_response（按阶段出题/追问）
→ save_memory
```

### 结束轮

`check_stage` 命中 `FINISHED` 后，条件路由走：

```text
check_stage → generate_report → save_report → save_memory → END
```

`evaluate_answer` 不再执行；`total_turn_count` 停在上一轮的值。这也意味着“结束关键词”触发的最后一轮学员消息不会被评估，但会进入报告 Prompt 的 `messages`（报告节点读最近 40 条）。

## 面试题

### 题 1 · `last_answer_quality` 为什么用 `adequate` 作为 WARMUP 的默认值，而不是 `no_answer`？

**面试官问法。** `load_context` 首轮把 `last_answer_quality` 初始化为 `AnswerQuality.ADEQUATE.value`（L274–L275），`evaluate_answer` 在 WARMUP 阶段也返回 `adequate`。如果改成 `no_answer`，会影响哪些节点？为什么热身阶段不需要真实评估？

**口述答案。** WARMUP 的“回答”是自我介绍，不是技术题，没有对错；给 `adequate` 是中性起点。如果改成 `no_answer`，`_respond_tech_base` 在第一次进入技术阶段时会把上一轮质量当成 `no_answer`，但第一题路径（`stage_turns==1 and current_q is None`）不走追问判断，所以直接影响有限；真正受影响的是任何在 `current_question` 已存在时读质量的分支。热身阶段跳过评估是为了省一次 LLM 调用，也避免用技术标准评价自我介绍。

**展开推导。**

1. `load_context` 首轮写入 `last_answer_quality=adequate`。
2. `evaluate_answer_node` 的 WARMUP 分支（L526–L534）直接返回 adequate，并递增计数。
3. 下一轮 `check_stage` 把 WARMUP 推进到 TECH_BASE，`stage_turn_count` 归零。
4. `evaluate_answer` 此时 `current_stage=tech_base`，会正常评估学员的自我介绍文本（因为 `_get_last_student_answer` 取最后一条 Human 消息）。
5. `_respond_tech_base` 的第一题路径优先于追问判断，用 `INTRO_EVAL_TECH_FIRST_PROMPT` 评价自我介绍并出第一题，所以初始质量值不会改变第一题内容。
6. 若初始值是 `no_answer`，在“已有 current_question”的后续轮次，`should_followup` 仍要求 `excellent`，不会误追问；但日志/报告可能把首轮标成未作答。

| 初始值 | 第一题路径 | 后续追问 | 语义 |
|---|---|---|---|
| `adequate` | 不受影响 | 只在 excellent 时追问 | 中性 |
| `no_answer` | 不受影响 | 只在 excellent 时追问 | 首轮被误标 |
| `excellent` | 不受影响 | 可能在 current_question 存在时追问 | 过度乐观 |

**递进追问。**

**追问 1 · 为什么 WARMUP 不评估，但 `evaluate_answer` 仍然把计数 +1？** 轮数是“真实发生的对话轮次”，无论是否评估都要计入 `total_turn_count`/`stage_turn_count`；否则阶段推进和 `max_turns` 会失准。

**追问 2 · 自我介绍在第二轮被当成技术回答评估，会有什么副作用？** 它会影响 `last_answer_quality`，但第一题路径不使用该质量；如果第一题路径因题库为空提前返回，后续追问判断可能受这个质量影响。按代码推导，这是一处轻微的状态污染。

**常见误答。** “WARMUP 的默认质量决定了第一题会不会追问。” 第一题路径在追问判断之前，且 `current_question` 为 None，不会走追问。

### 题 2 · `ReportWrapper` 和 `InterviewReport` 有什么区别？正式链路到底用哪个？

**面试官问法。** `state.py` 里定义了 `InterviewReport` 和 `ReportWrapper`，`nodes.py` 的 `generate_report_node` 绑定的是哪一个？`nodes-实战演示.py` 绑定的又是哪一个？如果误把正式链路改成 `ReportWrapper`，代码要改哪里？

**口述答案。** 正式 `nodes.py` 绑定 `InterviewReport`（L1086–L1087），拿到的是报告对象，直接 `result.model_dump()`。演示版绑定 `ReportWrapper`（L1009），拿到的是 `{report: {...}}`，必须 `result.report.model_dump()`。`ReportWrapper` 是为“顶层必须是对象”准备的，但正式版直接让 `InterviewReport` 当顶层对象，也能工作，所以没有用它。

**展开推导。**

1. `InterviewReport` 本身就是 Pydantic 对象，顶层是对象，满足结构化输出要求。
2. `ReportWrapper` 多包一层 `report` 字段；模型输出要变成 `{"report": {...}}`。
3. 正式版 Prompt `GENERATE_REPORT_PROMPT` 的输出结构是直接 `{"dimensions": ..., "overall_score": ...}`，和 `InterviewReport` 对齐。
4. 演示版也用同一个 Prompt，但绑定 `ReportWrapper`；模型需要把整个报告放进 `report` 字段，Prompt 的输出结构其实没有外层 `report`，两者存在错位风险。
5. 如果正式链路改用 `ReportWrapper`，`result.model_dump()` 会得到 `{"report": {...}}`，`report_dict.get("overall_score")` 会取不到，落库的综合分会变成 0。

| 版本 | 绑定 Schema | 取值方式 | Prompt 对齐 |
|---|---|---|---|
| 正式 `nodes.py` | `InterviewReport` | `result.model_dump()` | 直接对齐 |
| 演示版 | `ReportWrapper` | `result.report.model_dump()` | 需要外层 `report`，Prompt 未写 |

**递进追问。**

**追问 1 · 为什么演示版要用 `ReportWrapper`？** 可能是早期模型/Provider 对顶层嵌套对象支持不好，统一包一层；但正式版证明 `InterviewReport` 也能用，所以包装层被保留但未使用。

**追问 2 · `ReportWrapper` 在正式链路里完全没用吗？** 当前没有 import 使用；它只被演示版 import。删除它不会影响正式链路，但会影响演示版。

**常见误答。** “两个模型结构一样，随便用哪个都行。” 取值路径不同，混用会导致报告为空/分数为 0。

### 题 3 · `current_stage` 为什么存字符串而不是 `InterviewStage` 枚举？

**面试官问法。** `InterviewStage` 是 `str, Enum`，但 `InterviewState.current_stage` 的类型写成 `str`。如果写成 `InterviewStage`，会更好吗？在 checkpoint 序列化、API 返回、节点比较三个场景下分别有什么影响？

**口述答案。** 当前用 `str` 是为了简单：直接 JSON 序列化、直接返回给前端、直接和 `.value` 比较。写成枚举在类型上更严格，但 checkpoint 反序列化可能得到字符串而不是枚举，比较时仍要转换；API 返回也需要 `.value`。`str, Enum` 的成员本身也是字符串，所以两种写法在运行时很接近，主要差别是类型检查和可读性。

**展开推导。**

1. `InterviewStage(str, Enum)` 的成员在 `isinstance(x, str)` 上为 True，`json.dumps` 也能序列化。
2. LangGraph checkpoint 用序列化器存 State；枚举成员反序列化后是否恢复成枚举取决于序列化器，不能假设一定是枚举。
3. `check_stage`/路由里用的是 `== InterviewStage.FINISHED.value`，即字符串比较；如果 State 里是枚举成员，`枚举 == "finished"` 在 `str, Enum` 下也为 True（因为成员就是字符串），但仍建议统一。
4. API 返回 `current_stage` 时直接返回字符串，前端不需要再转。
5. 写成枚举的收益是 IDE 补全和类型检查；代价是每次比较/返回都要注意 `.value`。

| 场景 | `str` | `InterviewStage` |
|---|---|---|
| JSON 序列化 | 直接 | 通常可以（str 子类） |
| checkpoint 恢复 | 稳定字符串 | 取决于序列化器 |
| 前端返回 | 直接 | 可能需要 `.value` |
| 类型检查 | 弱 | 强 |

**递进追问。**

**追问 1 · 如果外部传入 `"warmup "`（带空格）会怎样？** 所有比较都失败，`check_stage` 会走默认分支，`_next_stage` 的 `order.index` 抛 `ValueError`，兜底返回 `closing`；这是一处不明显的容错路径。

**追问 2 · 为什么 `AnswerQuality` 也存字符串？** 同样的原因：它要跨 checkpoint/JSON 边界，且节点里用 `.value` 比较。枚举负责定义取值，State 负责传输。

**常见误答。** “枚举不能 JSON 序列化，所以只能用字符串。” `str, Enum` 可以序列化；真正的考虑是跨边界稳定性和比较便利性。
