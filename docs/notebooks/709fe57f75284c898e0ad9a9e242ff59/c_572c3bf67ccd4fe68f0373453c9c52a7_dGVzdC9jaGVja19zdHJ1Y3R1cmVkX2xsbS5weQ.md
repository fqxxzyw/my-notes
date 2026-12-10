# test/check_structured_llm.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_structured_llm.py`，共 269 行。它分级验证 `LLMFactory.get_structured_llm` 的结构化输出能力，从最简平字段到项目真实 Pydantic Schema，共 5 级：

1. `StudentBasic`：平字段；
2. `StudentSkills`：`list[嵌套对象]`；
3. `ResumeStructured`：项目真实简历 Schema；
4. `SubjectiveReviewResult`：试卷简答批改；
5. `WeakPointsReport`：薄弱点分析。

前置知识：

- `get_structured_llm` 在 `backend/core/llm_factory.py` L163–184：先取 `thinking="disabled"` 的模型，再 `with_structured_output(schema, method="json_schema")`；
- 当前配置用阿里云百炼兼容接口，Key 来自系统环境变量 `AliApiKey`（`settings.deepseek_api_key = os.getenv('AliApiKey')`），模型名 `qwen3.8-max-0902`；
- 文件头注释写“Qwen3.7-plus / function_calling”，与当前代码（`json_schema`、qwen3.8-max）不一致，属于历史注释。

依赖：`AliApiKey` 可用、网络可达 `deepseek_base_url`、Pydantic 版本匹配。

## 测试 Schema（L22–50）

```python
class StudentBasic(BaseModel):
    name: str = Field(description="学生姓名")
    age: int = Field(description="学生年龄")
    major: str = Field(description="专业方向")

class SkillItem(BaseModel):
    skill_name: str
    level: str
    years: float

class StudentSkills(BaseModel):
    name: str
    skills: list[SkillItem]
    summary: str
```

Level 3 直接复用项目真实 Schema：

```python
from backend.agents.resume.state import ResumeStructured, EducationItem, ProjectItem
from backend.agents.exam.state import WeakPoint, WeakPointsReport, ScoringPointResult, SubjectiveReviewResult
```

**为什么从简到繁。** 平字段验证 function calling/json schema 基本通路；嵌套列表验证数组元素建模；真实 Schema 验证字段多、描述长、默认值/嵌套组合时的稳定性。

## 五个检查

### check_1_simple（L57–77）

```python
structured_llm = LLMFactory.get_structured_llm("resume", StudentBasic)
result = await structured_llm.ainvoke([
    {"role": "user", "content": "李明，22岁，计算机科学与技术专业"}
])
assert isinstance(result.name, str) and len(result.name) > 0
assert isinstance(result.age, int)
assert isinstance(result.major, str) and len(result.major) > 0
```

**输入。** 一句自然语言。
**断言。** 姓名/专业非空字符串，年龄是 int。它不校验年龄是否等于 22，只看类型/非空，避免模型措辞差异导致误失败。

### check_2_nested_list（L80–104）

```python
result = await structured_llm.ainvoke([{"role": "user", "content":
    "王强，5年开发经验。精通Java（5年）、熟练使用Spring Boot（4年）、了解Redis（1年）..."}])
assert isinstance(result.skills, list) and len(result.skills) > 0
assert isinstance(result.skills[0], SkillItem)
assert isinstance(result.summary, str) and len(result.summary) > 0
```

**验证点。** `list[SkillItem]` 能被解析成 Pydantic 对象列表，而不是原始 dict；`years: float` 能被模型输出成数字（或 Pydantic 从字符串/整数转换）。

### check_3_resume_real_schema（L107–147）

输入是一段中文简历文本，要求提取姓名、手机、邮箱、求职意向、教育、技能、项目、证书、自我评价。
断言：

```python
assert isinstance(result.name, str) and len(result.name) > 0
assert isinstance(result.education, list) and len(result.education) > 0
assert isinstance(result.projects, list) and len(result.projects) > 0
assert isinstance(result.skills_list, list) and len(result.skills_list) > 0
```

**风险。** 它要求教育/项目/技能都非空；如果模型认为输入信息不足而返回空列表，断言失败。这是“真实 Schema”测试的预期强度，但也带来模型波动导致的假失败。

### check_4_exam_review（L150–188）

```python
structured_llm = LLMFactory.get_structured_llm("exam_subjective", SubjectiveReviewResult)
...
assert isinstance(result.total_score, int)
assert isinstance(result.full_score, int)
assert isinstance(result.point_results, list) and len(result.point_results) > 0
assert isinstance(result.confidence, float)
```

**输入。** 题目 ID、题目、满分、三个得分点、学员答案。
**验证点。** 嵌套 `ScoringPointResult` 列表、布尔 `earned`、float `confidence`。Pydantic 会把整数 confidence 转成 float，所以 `isinstance(..., float)` 通常成立。
**不校验分数是否合理**（例如 total_score 是否等于各得分点之和）。

### check_5_weak_points（L191–219）

```python
structured_llm = LLMFactory.get_structured_llm("exam_subjective", WeakPointsReport)
...
assert isinstance(result.weak_points, list)
assert isinstance(result.overall_summary, str) and len(result.overall_summary) > 0
```

**输入。** 一段批改统计数据，要求分析薄弱点。
**验证点。** `weak_points` 可空（只断言是 list），但 `overall_summary` 必须非空。`WeakPoint` 的 `tag/wrong_count/total_count/question_nos/suggestion` 被打印，不逐项断言。

## 主流程（L226–264）

```python
LLMFactory.clear_cache()
for name, check_fn in tests:
    try:
        results[name] = await check_fn()
    except Exception as e:
        print(f"❌ 失败: {type(e).__name__}: {e}")
        results[name] = False
...
passed_count = sum(1 for v in results.values() if v)
print(f"总计: {passed_count}/{total} 通过")
LLMFactory.clear_cache()
```

**逐项隔离。** 一个 Schema 失败不影响后面的检查；异常被捕获成 `False`。
**缓存。** 开始和结束都 `clear_cache()`，确保用最新配置创建模型。
**关键事实：没有 `sys.exit(1)`。** 即使 0/5 通过，进程仍以 0 退出，只打印汇总。作为 CI 门禁需要在末尾根据 `passed_count` 设置退出码。

## 执行前状态 → 条件命中 → 执行后断言

| 级别 | 输入 | Schema | 断言 |
|---|---|---|---|
| 1 | 一句学生信息 | 平字段 | 类型 + 非空 |
| 2 | 技能描述 | 嵌套列表 | skills 非空、元素是 SkillItem、summary 非空 |
| 3 | 简历文本 | `ResumeStructured` | 姓名/教育/项目/技能非空 |
| 4 | 题目+答案 | `SubjectiveReviewResult` | 分数 int、point_results 非空、confidence float |
| 5 | 批改统计 | `WeakPointsReport` | weak_points 是 list、summary 非空 |

## 面试题

### 题 1 · `with_structured_output` 是怎么把文本变成 Pydantic 对象的？

**面试官问法。** `get_structured_llm` 做了什么？为什么结构化输出要关闭 thinking？`method="json_schema"` 和 `function_calling` 有什么区别？模型返回的还是文本吗？Pydantic 在这里承担什么角色？

**口述答案。** 它先按 Agent 类型取模型（`thinking="disabled"`），再绑定 `output_schema`，返回一个 Runnable；调用 `ainvoke` 时，框架把 Schema 转成模型可理解的 JSON Schema/工具定义，要求模型按结构输出，再把结果解析成 Pydantic 对象。关闭 thinking 是因为部分模型在思考模式下不支持结构化输出/工具调用。`json_schema` 让模型直接按 JSON Schema 约束输出；`function_calling` 走工具调用通道，兼容性不同。模型底层仍输出文本/结构化 JSON，Pydantic 负责校验和类型转换。

**展开推导。**

1. `get_llm(agent_type, temperature, thinking="disabled")` 拿基础模型。
2. `llm.with_structured_output(schema, method="json_schema")` 包一层 Runnable。
3. 调用时框架注入 Schema 约束。
4. 响应被解析/校验成 `schema` 实例。
5. 校验失败通常抛异常，而不是返回半成品。

| 方式 | 通道 | 兼容性 |
|---|---|---|
| `json_schema` | 模型 JSON Schema 约束 | 新模型/供应商支持不一 |
| `function_calling` | 工具调用 | 老模型更常见 |
| 纯 prompt 解析 | 文本 | 最不稳 |

**递进追问。**

**追问 1 · 为什么不能让模型自由输出 JSON 再手动 `json.loads`？** 模型可能加解释、漏引号、字段名漂移；结构化输出把约束前移，降低解析失败率。Pydantic 再做一次类型校验。

**追问 2 · 结构化输出一定成功吗？** 不一定。模型可能拒绝、字段缺失、类型不符；框架/Pydantic 会抛异常。调用方要有重试/降级。

**常见误答。** “绑定了 Schema，模型就绝不会输出错。” 约束降低概率，不保证 100%。

### 题 2 · 这个测试为什么可能全部失败却仍然“成功退出”？

**面试官问法。** 五个检查失败时 `main` 怎么处理？最后打印什么？进程退出码是多少？`clear_cache` 有什么用？如果要放进 CI，应该改什么？

**口述答案。** 每个检查的异常被 `except Exception` 捕获，记为 `False`，循环继续；最后打印 `x/5 通过`，但没有 `sys.exit(1)`，所以进程退出码仍是 0。`clear_cache` 清空模型实例缓存，确保测试用的是最新配置/温度/thinking 组合。CI 化应统计失败数并在末尾 `sys.exit(1 if passed_count < total else 0)`，或直接改成 pytest 断言。

**展开推导。**

1. `results[name] = False` 只记录，不抛出。
2. 汇总只 `print`。
3. Python 脚本正常结束 → 退出码 0。
4. CI 只看退出码，会误判为通过。
5. `clear_cache` 影响 `LLMFactory._instances`，避免旧模型对象复用。

| 结果 | 输出 | 退出码 |
|---|---|---|
| 5/5 | 全部通过 | 0 |
| 0/5 | 0/5 通过 | 0 |
| 导入失败 | traceback | 非 0 |
| 配置缺失 | 每项失败 | 0 |

**递进追问。**

**追问 1 · 为什么每项要独立 try/except？** 一个 Schema 不兼容不应阻断其他 Schema 的验证；这样能一次看到全部问题。代价是要自己维护失败汇总和退出码。

**追问 2 · 真实 Schema 测试和生产调用有什么区别？** 生产调用有重试/降级/业务校验；这里只验证“模型 + 框架 + Schema”能否产出合法对象，不验证分数合理性。

**常见误答。** “打印了 0/5 就是失败退出。” 没有显式退出码，进程仍可能返回 0。
