# scripts/manual_tests/itv_07_02_state.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_02_state.py`，共 78 行。它是第 7 章的第一个验证脚本，**纯离线、不连 DB、不调 LLM**，只验证三件事：

1. `InterviewStage` / `AnswerQuality` 两个枚举的取值；
2. `InterviewState` 的字段数量与关键字段；
3. `DimensionEval` → `InterviewReport` 两层 Pydantic 报告模型能构造、能 `model_dump()`。

前置知识：`backend/agents/interview/state.py` 里枚举继承 `str, Enum`，所以枚举值可以直接和字符串比较；`InterviewState` 是 `TypedDict`，`__annotations__` 是字段名到类型的映射。

运行：`python scripts/manual_tests/itv_07_02_state.py`，cwd 必须是项目根（fixture 的 `sys.path.insert(0, ".")` 依赖它）。

## ① 枚举（L13–19）

```python
def dtest_enums():
    section("① 两个枚举：状态机的取值空间")
    print("InterviewStage（面试阶段）:", [s.value for s in InterviewStage])
    print("AnswerQuality（回答质量）:", [q.value for q in AnswerQuality])
    print("\nInterviewStage.WARMUP == 'warmup' ?",
          InterviewStage.WARMUP == "warmup")
    print("终态判断：FINISHED.value =", InterviewStage.FINISHED.value)
```

执行前：无输入。执行后输出：

| 枚举 | 取值 |
|---|---|
| `InterviewStage` | `warmup / tech_base / project / closing / finished` |
| `AnswerQuality` | `excellent / adequate / weak / no_answer` |

`InterviewStage.WARMUP == "warmup"` 为 `True`，因为 `class InterviewStage(str, Enum)`。这一点对 LangGraph 很重要：State 里存的是**字符串**（`state["current_stage"]`），节点里既可以用 `InterviewStage.FINISHED.value` 比较，也可以直接用字符串；`_next_stage` 返回的也是 `.value`。

这一段没有 `assert`，失败方式只有导入错误（类/枚举改名）。

## ② State 构造（L22–39）

```python
def dtest_state():
    state = base_state(
        current_stage=InterviewStage.TECH_BASE.value,
        stage_turn_count=3,
        total_turn_count=3,
        resume_projects=RESUME_PROJECTS,
        last_answer_quality=AnswerQuality.EXCELLENT.value,
    )
    print("State 字段总数（TypedDict 注解数）:",
          len(InterviewState.__annotations__))
    print("实际构造的字段数:", len(state))
    for k in ("current_stage", "stage_turn_count", "total_turn_count",
              "last_answer_quality", "max_turns"):
        print(f"  {k:20s} = {state[k]}")
```

执行前：`base_state()` 返回 22 字段 dict，`resume_projects` 被覆盖为 2 个项目。执行后应看到：

- `len(InterviewState.__annotations__) == 22`（与 `state.py` L61–99 的字段数一致）；
- `len(state) == 22`，因为 fixture 填满了全部字段；
- `current_stage=tech_base`、`stage_turn_count=3`、`total_turn_count=3`、`last_answer_quality=excellent`、`max_turns=40`；
- `resume_projects` 2 个项目，第一个是“企业知识库 RAG 问答系统”。

**要注意的语义：** 两个数字相等只能说明“fixture 覆盖了所有注解字段”，不能说明 `TypedDict` 在运行时做了校验。把 `current_stage` 传成 `"techbase"`（拼错）也会照常构造，节点要到比较分支时才走错。

这一段同样没有 `assert`；失败方式是 `base_state` 覆盖了不存在的键（不会报错，只会多一个键）或 `resume_projects[0]` 为空导致 `IndexError`。

## ③ 报告模型（L42–71）

第一层单维度：

```python
dim = DimensionEval(
    dimension="技术深度",
    score=82,
    comment="Transformer 与 RAG 原理掌握扎实...",
    highlights=["自注意力公式准确", "RAG 流程完整"],
    weaknesses=["自回归生成原理未答出"],
)
print(dim.model_dump())
```

`DimensionEval` 的 `highlights` / `weaknesses` 有 `default_factory=list`，不传就是空列表；`dimension/score/comment` 必填。

第二层汇总：

```python
report = InterviewReport(
    dimensions=[dim],
    overall_score=78,
    strengths=[...],
    improvements=[...],
    overall_comment="...",
    recommended_topics=[...],
    next_step_advice="...",
)
report_dict = report.model_dump()
print(list(report_dict.keys()))
```

`InterviewReport` 的 7 个顶层键：`dimensions / overall_score / strengths / improvements / overall_comment / recommended_topics / next_step_advice`。这正是 `generate_report_node` 里 `result.model_dump()` 写进 `state["report"]`、再被 `save_report_node` 序列化进 DB 的结构，也是 `GET /sessions/{id}/report` 摊平返回的字段来源。

`score` 是 `int`，Pydantic 会把 `82.0` 转成 `82`（按代码推导）；但 `Field` 没有 `ge/le` 约束，`score=120` 也不会被拒绝——校验只保证类型，不保证业务范围。

## 执行前 → 条件 → 执行后

| 测试 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| ① 枚举 | 无 | 导入成功 | 打印两枚举值；str 比较为 True |
| ② State | `base_state` 22 字段 | 覆盖合法键 | 打印 22/22 与关键值 |
| ③ 报告 | 手写维度/报告参数 | Pydantic 类型匹配 | 构造成功，打印 7 个顶层键 |

脚本末尾没有 `assert`，最后一行打印“全部对象构造与校验通过”。也就是说，只要没抛异常就算通过；它验证的是“模型定义没坏、字段名没改”，不验证业务正确性。

## 面试题

### 题 1 · 枚举为什么要继承 `str, Enum`？State 里到底存枚举还是字符串？

**面试官问法。** `InterviewStage(str, Enum)` 和普通 `Enum` 有什么区别？为什么 07-02 能打印 `InterviewStage.WARMUP == "warmup"` 为 True？LangGraph 的 State 里存的是枚举对象还是字符串，节点里该怎么比较？

**口述答案。** 继承 `str` 后枚举成员本身就是字符串子类，可以直接和 `"warmup"` 比较，也能被 JSON/msgpack 序列化成普通字符串。State 里存的是 `.value` 字符串（fixture、API、`check_stage` 都这么写），不是枚举对象。节点里用 `InterviewStage.FINISHED.value` 或直接 `"finished"` 比较；两种都行，但团队应统一，避免一边存枚举一边存字符串。

**展开推导。**

1. `InterviewStage.WARMUP` 的 `str` 值是 `"InterviewStage.WARMUP"` 还是 `"warmup"`？在 `str, Enum` 下 `str(member)` 在 Python 3.11 前后行为有差异，但 `.value` 永远是 `"warmup"`。
2. `state.py` 的 `current_stage: str` 注解明确是字符串。
3. `check_stage_node` 返回 `{"current_stage": next_stage}`，`_next_stage` 返回 `.value`。
4. API 的 `initial_state["current_stage"] = InterviewStage.WARMUP.value`。
5. 如果往 State 塞枚举对象，checkpoint 序列化可能存成字符串，读回来类型就变了，比较要小心。

| 写法 | 可读性 | 序列化 | 风险 |
|---|---|---|---|
| 存 `.value` 字符串 | 中 | 稳定 | 拼写错误运行时才发现 |
| 存枚举对象 | 高 | 依赖序列化器 | 读回可能变 str |

**递进追问。**

**追问 1 · `AnswerQuality` 为什么要单独一个枚举？** 它是 `last_answer_quality` 的取值空间，驱动 `_respond_tech_base` / `_respond_project` 的追问决策；用枚举避免 `"excellent"`、`"优秀"` 混用。

**追问 2 · 为什么不用 `Literal["warmup", ...]`？** 也可以，`Literal` 更轻；枚举的好处是能遍历、能集中定义、能在代码里引用成员名。

**常见误答。** “继承 str 后枚举就等同于字符串，存哪个都一样。” 运行时比较一样，但序列化和类型注解不同，混用会出现“看起来相等、读回来不是枚举”的问题。

### 题 2 · `DimensionEval` 和 `InterviewReport` 为什么要分两层？`model_dump()` 之后给谁用？

**面试官问法。** 07-02 先构造 `DimensionEval`，再塞进 `InterviewReport`。为什么不直接用一个扁平模型？`InterviewReport` 的 7 个字段分别被谁消费？`score` 有没有范围校验？如果 LLM 返回 `overall_score=120` 会怎样？

**口述答案。** 五个维度结构相同，抽成 `DimensionEval` 可以复用、可以单独校验；`InterviewReport` 负责汇总和顶层字段。`model_dump()` 的结果写进 `state["report"]`，`save_report_node` 把它 JSON 序列化进 `interview_sessions.report`，`GET /report` 再摊平成前端字段。`score` 只有 `int` 类型约束，没有 0–100 范围校验，LLM 返回 120 也会被接受并落库。

**展开推导。**

1. `DimensionEval` 字段：`dimension/score/comment/highlights/weaknesses`，后两个有默认空列表。
2. `InterviewReport.dimensions: list[DimensionEval]`，Pydantic 会递归校验嵌套结构。
3. `generate_report_node` 用 `get_structured_llm("interview", InterviewReport)`，让模型直接产出该结构。
4. `report.model_dump()` 是普通 dict，才能 msgpack 进 checkpoint、JSON 进 DB。
5. 范围校验需要 `Field(ge=0, le=100)`；当前没有，属于可加固点。

| 字段 | 消费方 | 是否必填 |
|---|---|---|
| `dimensions` | 报告接口/前端 | 是 |
| `overall_score` | DB 列、列表页 | 是 |
| `strengths/improvements` | chat 的 `report_summary` | 是 |
| `recommended_topics/next_step_advice` | 报告页 | 是 |

**递进追问。**

**追问 1 · 为什么还要 `ReportWrapper`？** `state.py` L56–58 定义了 `ReportWrapper`，因为某些 `with_structured_output` 实现要求顶层是对象而不是数组；当前 `generate_report_node` 直接用 `InterviewReport`，`ReportWrapper` 是备用/历史结构。

**追问 2 · `model_dump()` 和 `dict()` 有什么区别？** Pydantic v2 推荐 `model_dump()`；`dict()` 已弃用。嵌套模型会被递归转成 dict。

**常见误答。** “Pydantic 会自动把分数限制在 0–100。” 不会，除非显式写 `Field(ge=0, le=100)`。
