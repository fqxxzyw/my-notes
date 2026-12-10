# backend/agents/resume/state.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/resume/state.py`，共 243 行。这个文件只做三件事：

1. 用 Pydantic 定义 LLM 结构化输出的目标 Schema；
2. 用 `TypedDict` 定义贯穿 8 个节点的 `ResumeState`；
3. 在 `__main__` 里做不依赖大模型和数据库的离线自测。

它不发起任何 I/O，也不调用 LLM。真正的执行在 `nodes.py`，拓扑在 `graph.py`。读这个文件时要把两类模型分开：

- **Pydantic 模型**：约束“LLM 应该返回什么”，由 `get_structured_llm(..., Schema)` 绑定；
- **TypedDict State**：约束“LangGraph 在节点之间传什么”，由节点返回的 dict 增量合并。

前置知识：Pydantic v2 的 `Field`/`default_factory`/`ValidationError`，LangGraph 的 `StateGraph` 状态合并，以及 `Annotated[list[BaseMessage], add_messages]` 的“追加而不是覆盖”语义。

## 结构化提取模型（L15–L82）

### 单条经历模型（L15–L53）

```python
class EducationItem(BaseModel):
    school: str = Field(description="学校名称")
    major: str = Field(description="专业名称")
    degree: str = Field(description="学历：本科/专科/硕士等")
    duration: str = Field(description="在校时间，如2020.09-2024.06")
    gpa: str = Field(default="", description="GPA 或成绩（可选）")

class ProjectItem(BaseModel):
    name: str = Field(description="项目名称")
    role: str = Field(description="担任角色，如：后端开发/全栈/负责人")
    duration: str = Field(description="项目时间")
    tech_stack: list[str] = Field(description="使用的技术栈列表")
    description: str = Field(description="项目描述原文（保留原始表述）")
    highlights: list[str] = Field(
        default_factory=list,
        description="量化亮点句子列表（含数字的句子）")
```

`EducationItem` 的 `gpa` 是可选字段，默认空串；`ProjectItem` 的 `highlights` 用 `default_factory=list`，不能写成 `default=[]`。后者会让所有实例共享同一个列表对象，是 Python 的经典可变默认值坑。`WorkItem`（L46–L53）结构类似，`tech_stack` 也用工厂函数。

这些 `description` 不只是注释。`get_structured_llm` 会把 Pydantic 模型转成 JSON Schema/函数参数，字段描述会进入给模型的约束里；所以描述写得越具体，提取结果越稳定。

### 完整简历模型（L56–L82）

```python
class ResumeStructured(BaseModel):
    name: str
    phone: str = Field(default="")
    email: str = Field(default="")
    target_position: str = Field(default="")
    education: list[EducationItem] = Field(default_factory=list)
    skills_raw: str = Field(default="")
    skills_list: list[str] = Field(default_factory=list)
    projects: list[ProjectItem] = Field(default_factory=list)
    work_experience: list[WorkItem] = Field(default_factory=list)
    certificates: list[str] = Field(default_factory=list)
    self_intro: str = Field(default="")
```

`ResumeStructured` 是 `extract_structured_node` 的输出目标（`nodes.py` L141–L142）。只有 `name` 是必填，其余字段都有默认值。这意味着：模型就算只识别出姓名，也能通过校验，节点不会因为“简历太空”而抛异常；后续评审会拿到大量空字段，由 Prompt 和降级逻辑兜底。

`skills_raw` 和 `skills_list` 并存：前者保留技能栏原文，后者是拆分后的标签列表。`_build_structured_summary` 只取 `skills_list[:10]`，所以拆分质量会直接影响六维度评审看到的摘要。

## 六维度评审与诊断模型（L89–L128）

### DimensionScore（L89–L100）

```python
class DimensionScore(BaseModel):
    dimension: str = Field(default="", description="维度名称（代码层覆盖）")
    score: int = Field(description="得分 0-100")
    weight: float = Field(default=0.0, description="权重（代码层覆盖）")
    issues: list[str] = Field(default_factory=list)
    suggestions: list[str] = Field(default_factory=list)
```

真正必填的只有 `score`。`dimension` 和 `weight` 虽然模型里有默认值，但节点在 `nodes.py` L238–L240 会用 `SIX_DIMENSIONS` 里的中文名、权重和 key 覆盖 LLM 的返回值。这样设计是为了让 LLM 只专注打分和列问题，避免它自己编权重。

`score` 的类型是 `int`，但 Pydantic 默认会做宽松转换；如果模型返回 `"85"` 这类字符串，通常能转成整数；返回 `null` 或在 0–100 之外，是否报错取决于 Pydantic 配置（这里没有加 `ge/le` 约束，所以 120 分也能通过校验）。这一点按代码推导，未对具体模型实测。

### IssueItem 与 IssueList（L103–L118）

```python
class IssueItem(BaseModel):
    priority: str
    dimension: str
    description: str
    location: str
    suggestion: str

class IssueList(BaseModel):
    items: list[IssueItem]
```

`IssueList` 外面包一层不是多余。`with_structured_output` 要求顶层是一个对象，直接传 `list[IssueItem]` 在许多模型/Provider 上不稳定。包成 `{"items": [...]}` 后，顶层是对象，列表在字段里。

`priority` 只是普通 `str`，没有用 `Literal["high","medium","low"]` 或枚举约束。因此 LLM 返回 `"HIGH"`、`"高"` 或空串时，Pydantic 不会拦截，后续 `diagnose_issues_node` 的排序逻辑可能拿不到预期序号（`priority_order.get(...)` 返回 `None`），多元素排序时存在 `TypeError` 风险。这是“Schema 宽松 + 下游假设严格”的典型缝隙。

### ResumeSummary（L121–L128）

```python
class ResumeSummary(BaseModel):
    highlights: list[str]
    core_improvements: list[str]
    overall_comment: str
    fit_assessment: str
```

四个字段都必填。`generate_summary_node` 用它作为结构化输出目标；两次调用都失败时，节点会手工构造一个同结构的 dict 兜底（`nodes.py` L500–L508），不再经过 Pydantic 校验。

## 主 State（L135–L172）

```python
class ResumeState(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]
    student_id: str
    tenant_id: str
    review_id: str
    pdf_minio_path: str
    pdf_local_path: str

    raw_text: str
    page_count: int

    structured: Optional[dict]
    dimension_scores: list[dict]
    weighted_score: float
    issues: list[dict]
    summary: Optional[dict]

    fallback_used: bool
    structured_output: Optional[dict]
```

字段按数据流阶段分组，实际生产者和消费者如下：

| 字段 | 谁写入 | 谁读取 | 说明 |
|---|---|---|---|
| `messages` | API/Orchestrator 初始值 | 图外调用方 | `add_messages` 追加；resume 节点本身不写消息 |
| `student_id`/`tenant_id` | API/Orchestrator | `save_results` | 落库与多租户 |
| `review_id` | API 生成 | `save_results` 的 UPDATE 条件 | `resume_reviews` 主键 |
| `pdf_minio_path` | API 初始为空 | 无 | 预留对象存储字段 |
| `pdf_local_path` | API 写入临时路径 | `extract_text`、`save_results` | 真正读取/清理的 PDF |
| `raw_text`/`page_count` | `extract_text` | 结构化提取、六维度、诊断 | PDF 全文与页数 |
| `structured` | `extract_structured` | 六维度、诊断、总结、落库 | `ResumeStructured.model_dump()` |
| `dimension_scores` | `run_six_dimensions` | 诊断、总结、落库 | 六个 dict，每个含 key/name/score/weight/issues |
| `weighted_score` | `run_six_dimensions` | 总结、落库、Pipeline 门槛 | 加权综合分 |
| `issues` | `diagnose_issues` | 总结、落库 | 已按 high→medium→low 排序 |
| `summary` | `generate_summary` | 落库 | `ResumeSummary.model_dump()` |
| `fallback_used` | `save_results` 固定写 False | Orchestrator/API | 实际没有标记过降级 |
| `structured_output` | `save_results` | Orchestrator/API | 汇总后的直接可读结果 |

几个容易忽略的点：

1. `TypedDict` 在运行时不会强制字段齐全。API 的初始 State 只传了全部字段（`v1/resume.py` L99–L105），但节点仍大量使用 `state["raw_text"]`、`state["review_id"]` 这种直接下标，字段缺失会 `KeyError`。真正的“必填”是节点约定，不是类型系统保证的。
2. `messages` 虽然是 `Annotated[..., add_messages]`，但 resume 图的所有节点都不返回 `messages`。它主要是为了让 `Orchestrator._run_single_agent` 能在最终 State 里取到 `messages[-1]`；API 路径则完全不读最终 State，只查数据库。
3. `fallback_used` 只在 `save_results_node` 返回 `{"fallback_used": False, ...}`。即使六维度全部降级成 50 分、总结用了兜底文案，这个字段仍然是 False。要让上层知道“发生过降级”，需要节点自己写 True，当前没有。
4. `structured` 和 `summary` 是 `Optional[dict]`，但下游用 `state.get("structured") or {}` 兼容 None；`weighted_score` 用 `.get(..., 0.0)`；`issues` 用 `.get(..., [])`。只有 `raw_text`、`review_id`、`pdf_local_path` 是硬下标。

## 与上下游的契约

### 入口（`v1/resume.py`）

API 在 L99–L105 构造初始 State，包含 15 个字段；`messages` 为空列表，`structured`/`summary` 为 None，计数字段为 0。随后把 `graph.ainvoke(initial_state, config)` 放进后台任务（L148）。图没有 checkpointer，`config` 里的 `thread_id` 只用于 Langfuse 元数据，不会产生断点。

### 出口（`save_results_node`）

`save_results_node` 不返回 `messages`，只返回：

```python
return {"fallback_used": False, "structured_output": structured_output}
```

所以：

- API 路径：不读图结果，靠轮询 `resume_reviews` 表；
- Orchestrator 路径：读 `result_state["messages"][-1]`。由于 Orchestrator 初始 State 一定带一条 `HumanMessage`，`messages` 非空，能取到用户原话，而不是审查报告；
- Pipeline 路径：Orchestrator 读 `structured_output` 拿 `review_id` 和 `weighted_score`，这是 resume 结果真正被下游消费的字段。

## 模块自测（L178–L243）

`__main__` 里做了四组离线检查：

1. 构造嵌套 `ResumeStructured` 并 `model_dump()`，验证项目数、技术栈；
2. 构造 `DimensionScore`，验证 `dimension`/`weight` 的默认值；
3. 构造 `IssueList`，验证包装类和优先级字段；
4. 故意只传 `school`，触发 `ValidationError`，验证 `major/degree/duration` 必填。

这组自测不访问 LLM/DB，适合改 Schema 后快速回归。但它不验证 `score` 范围、`priority` 取值、`weight` 加总，这些约束当前都不在模型里。

## 面试题

### 题 1 · 为什么诊断结果要包成 `IssueList`，不能直接让 LLM 返回 `list[IssueItem]`？

**面试官问法。** `diagnose_issues_node` 用 `get_structured_llm("resume", IssueList)`，而 `IssueList` 只有一个 `items` 字段。为什么不直接绑定 `list[IssueItem]`？如果改成裸列表，可能在哪个环节出问题？上游 Prompt 的输出结构又为什么要写成 `{"items": [...]}`？

**口述答案。** `with_structured_output` 要求顶层是对象；裸列表在函数调用/JSON Schema 模式下不稳定。包成 `IssueList` 后顶层是 `{"items": [...]}`，模型有明确的字段名可填。Prompt 里的输出结构也必须和 Schema 对齐，否则模型可能返回裸数组，解析失败后走降级。

**展开推导。**

1. `IssueList` 定义在 L113–L118，唯一字段 `items: list[IssueItem]`。
2. `diagnose_issues_node` 在 `nodes.py` L407 绑定 `IssueList`，L416 用 `result.items` 逐条 `model_dump()`。
3. Prompt `DIAGNOSE_ISSUES_PROMPT` 的输出结构（`prompts.py` L222–L227）也是 `{"items": [...]}`。
4. 若 Schema 改成 `list[IssueItem]`，模型可能返回 `[...]`；`get_structured_llm` 的解析层是否接受取决于 Provider 和 LangChain 版本，不能假设一定失败，但这是已知的不稳定点。
5. 若 Prompt 仍写 `{"items": ...}` 而 Schema 是裸列表，模型输出与解析目标错位，异常会被 L417 捕获，降级成“每个维度问题一条、统一 medium”。

| 方案 | 顶层类型 | 稳定性 | 下游读取 |
|---|---|---|---|
| `IssueList` | 对象 | 高 | `result.items` |
| `list[IssueItem]` | 数组 | 取决于 Provider | 直接迭代 |
| `dict` | 对象 | 高但无校验 | 手工取键 |

**递进追问。**

**追问 1 · 包一层后，Prompt 需要改吗？** 需要。Prompt 的输出结构必须和 Schema 一致；当前 `prompts.py` L222–L227 已经写成 `{"items": [...]}`，这是正确配对。

**追问 2 · 如果 LLM 返回了 `items` 以外的字段会怎样？** Pydantic 默认忽略额外字段（未配置 `extra="forbid"`），不会报错；这些字段也不会进入 `model_dump()`。

**常见误答。** “包一层只是为了好看。” 不是，是为了满足结构化输出的顶层对象约束，并让 Prompt/Schema/解析三方对齐。

### 题 2 · `ProjectItem.highlights` 为什么必须用 `default_factory=list`？

**面试官问法。** `ProjectItem` 的 `highlights` 写成 `default_factory=list`，`tech_stack` 却是必填。如果 `highlights` 改成 `default=[]`，会发生什么？如果改成必填，`extract_structured_node` 在模型漏提亮点时会怎样？

**口述答案。** `default=[]` 会让所有 `ProjectItem` 实例共享同一个列表，一个实例 append 会影响其他实例，这是可变默认值坑。改成必填后，模型漏给 `highlights` 会触发 `ValidationError`；`extract_structured_node` 的两次尝试都会失败，最终降级成 `ResumeStructured(name="未能提取")`，整份简历的结构化结果丢失。

**展开推导。**

1. Python 默认参数/类字段在定义时求值，`[]` 只创建一次；Pydantic 对可变默认值有保护/深拷贝行为，但显式用 `default_factory` 才是正确写法。
2. 当前 `ProjectItem` L42–L44 用工厂函数，漏字段时每个实例得到独立空列表。
3. 若改为必填，`ResumeStructured` 的 `projects` 里每个元素都必须带 `highlights`；LLM 少给一个字段，整个 `ResumeStructured` 校验失败。
4. `extract_structured_node`（`nodes.py` L145–L167）捕获异常后重试一次；第二次仍失败就把 `structured_dict` 置为 `ResumeStructured(name="未能提取").model_dump()`。
5. 后续六维度仍能跑，但摘要里没有项目/技能，评分和诊断质量显著下降。

| 配置 | 漏字段时 | 风险 |
|---|---|---|
| `default_factory=list` | 空列表 | 低 |
| `default=[]` | 可能共享 | 中 |
| 必填 | 校验失败 | 高 |

**递进追问。**

**追问 1 · 为什么 `tech_stack` 反而可以必填？** 它是项目评审的关键信息，缺了会影响“技术匹配度”和项目追问；设计上宁可让模型补全，也不默认空。`highlights` 是增强项，允许为空。

**追问 2 · 降级成 `name="未能提取"` 后，`weighted_score` 会怎样？** 六维度仍会基于原文前 3000 字评审，不直接归零；`_build_structured_summary` 会退化成“（结构化提取失败，请基于原文评审）”，评分取决于 LLM，按代码推导不是固定值。

**常见误答。** “Pydantic 会自动处理 `default=[]`，所以无所谓。” 即使框架做了拷贝，显式工厂函数仍是更清晰、可移植的写法；依赖隐式拷贝容易在换版本时出问题。

### 题 3 · `ResumeState` 里 `fallback_used` 为什么可能永远是 False？

**面试官问法。** 六维度评审失败会给 50 分，诊断失败会统一标 medium，总结失败会用兜底文案。这些情况 `fallback_used` 会变成 True 吗？Orchestrator 看到的 `fallback_used` 是什么？如果产品要求“降级必须让前端知道”，应该改哪里？

**口述答案。** 不会。`fallback_used` 只在 `save_results_node` 返回时被写成 False（L581），六维度、诊断、总结的降级都没有写这个字段。Orchestrator 读 `result_state.get("fallback_used", False)`，结果仍是 False。要让前端知道，需要各降级分支写 `fallback_used=True`，或者在 `save_results` 汇总时根据维度/诊断/总结的降级标记计算。

**展开推导。**

1. `_empty_dimension_score`（L298–L306）只返回分数和 issues，没有降级标记。
2. `diagnose_issues_node` 的异常分支（L417–L428）只生成 issues 列表，不写 `fallback_used`。
3. `generate_summary_node` 的兜底（L500–L508）只写 `summary`。
4. `save_results_node` 固定返回 `{"fallback_used": False, ...}`，覆盖了任何潜在值。
5. Orchestrator 的 `_run_single_agent` 读 `result_state.get("fallback_used", False)`，因此始终 False。

| 降级点 | 是否标记 | 上层能否感知 |
|---|---|---|
| 单维度 LLM 失败 | 否 | 只能看 score=50/issues |
| 诊断失败 | 否 | 只能看 priority 全 medium |
| 总结失败 | 否 | 只能看固定文案 |
| 落库失败 | 抛异常 | 图失败，API 回调标 failed |

**递进追问。**

**追问 1 · 为什么不直接在 `_empty_dimension_score` 返回 `fallback_used`？** 节点返回的是 State 增量，`run_six_dimensions_node` 只 merge `dimension_scores` 和 `weighted_score`；子函数的返回值不会自动变成 State 字段，需要在节点汇总时显式写。

**追问 2 · 落库失败为什么反而能被感知？** `save_results_node` 在 L570–L573 `rollback` 后 `raise`，异常冒泡到图；API 的后台任务回调 `_on_task_done` 会把记录标成 failed。它和“评审降级”不是同一类问题：前者是任务失败，后者是结果质量下降。

**常见误答。** “只要用了兜底文案，`fallback_used` 就会自动变 True。” 这个字段没有任何自动机制，完全靠节点显式写入。
