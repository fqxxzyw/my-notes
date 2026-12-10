# backend/agents/resume/prompts.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/resume/prompts.py`，共 313 行。它只保存字符串常量，不执行任何逻辑；真正的 `.format(...)` 填充发生在 `nodes.py`。读这个文件要关注三件事：

1. 每个 Prompt 的**输入变量**是什么，变量值从哪里来；
2. 每个 Prompt 的**输出结构**是否和 Pydantic Schema 对齐；
3. Prompt 里的**硬约束**（截断、评分区间、优先级、 JSON 引号规则）如何影响节点行为。

前置知识：Python `str.format` 的花括号转义、`SystemMessage`/`HumanMessage` 的角色分工、`with_structured_output` 对 Prompt 输出格式的配合要求。

## 角色设定（L4–L5）

```python
SYSTEM_PROMPT = """你是一位经验丰富的 IT 行业职业顾问，专门为应届毕业生和初/中级工程师审查简历。
你的评审严格、客观、可操作，不给出模糊的夸奖，只给出具体的问题定位和修改建议。"""
```

`SYSTEM_PROMPT` 在 `nodes.py` 里被用于四个地方：

- `extract_structured`（L147–L150）
- `run_six_dimensions` 的每个维度（L230–L233）
- `diagnose_issues`（L408–L411）
- `generate_summary`（L484–L487）

它没有占位符，不参与 `.format`。作用是给所有结构化任务一个统一的“严格职业顾问”人设，避免模型在提取、评分、诊断时给出空泛夸奖。

注意：六维度评审和诊断的 Prompt 本身已经写得很具体，System Prompt 更像“语气/立场约束”；真正决定输出结构的是各 Prompt 末尾的 JSON 示例和 Pydantic Schema。

## 结构化提取 Prompt（L13–L47）

### 输入变量

| 变量 | 来源 | 处理 |
|---|---|---|
| `{resume_text}` | `extract_structured_node` 的 `state["raw_text"]` | 超过 4000 字截断（`nodes.py` L134–L135） |

### 关键约束

```text
- 工作经历、教育培训经历、项目经历可能会重合或交叉，需要分别提取
- 完整保留项目描述的原始文字，不要改写或压缩
- 技术栈列表每项单独一个（如 Spring Boot、MySQL，不合并）
- 时间格式统一为 YYYY.MM - YYYY.MM（如写"至今"则保留"至今"）
- 无法提取的字段填空字符串，不要填"未知"或"无"
- 量化亮点：只提取含数字的句子（如"提升30%"、"10万DAU"）
```

这些约束分别对应 Schema 里的字段：

| 约束 | 对应字段 | 影响 |
|---|---|---|
| 项目/工作分开 | `projects` / `work_experience` | 两者可以重复，不互斥 |
| 保留原文 | `ProjectItem.description` | 后续诊断能定位原句 |
| 技术栈拆分 | `tech_stack` / `skills_list` | 六维度“技术匹配度”依赖标签 |
| 时间格式 | `duration` | 真实可信度维度看时间线 |
| 空串而非“未知” | 各可选字段 | 避免把“未知”当成真实内容 |
| 只提含数字句子 | `ProjectItem.highlights` | 量化程度维度的输入 |

### 输出结构

```json
{
  "name": "姓名", "phone": "手机号", "email": "邮箱", "target_position": "求职意向",
  "education": [{"school": "学校", "major": "专业", "degree": "学历", "duration": "时间", "gpa": ""}],
  "skills_raw": "技能栏原文", "skills_list": ["技术1", "技术2"],
  "projects": [{"name": "项目名", "role": "角色", "duration": "时间", "tech_stack": ["技术1"], "description": "描述原文", "highlights": ["含量化数据的句子"]}],
  "work_experience": [{"company": "公司", "position": "职位", "duration": "时间", "tech_stack": [], "description": "工作内容"}],
  "certificates": ["证书"], "self_intro": "自我评价原文"
}
```

注意 Prompt 里的 `{{`/`}}` 是给 `.format` 转义用的，最终发给模型的是单层 `{}`。输出结构和 `ResumeStructured`（`state.py` L56–L82）一一对应；但 Prompt 没有写 `gpa` 之外的默认值规则，模型漏字段时靠 Pydantic 默认值兜底。

### 引号约束

```text
注意：JSON 字符串值必须用双引号包裹；内容中如需引用请改用中文引号「」，
不要在值内部嵌套英文双引号。
```

这是为了减少“项目描述里本身带英文双引号”导致的 JSON 解析失败。它不能完全杜绝，因为模型仍可能在长文本里输出未转义的引号；`extract_structured_node` 的两次重试和最终降级就是为此准备的。

## 六维度评审 Prompt（L55–L193）

### 维度键与变量

`DIMENSION_REVIEW_PROMPTS` 是一个 dict，键必须和 `nodes.py` 的 `SIX_DIMENSIONS`（L183–L196）一致：

| key | 中文名 | 权重 | Prompt 里的评审重点来源 |
|---|---|---|---|
| `project_depth` | 项目深度 | 0.30 | `SIX_DIMENSIONS[i]["focus"]` |
| `tech_match` | 技术匹配度 | 0.25 | 同上 |
| `expression` | 表达规范性 | 0.15 | 同上 |
| `structure` | 简历结构 | 0.15 | 同上 |
| `quantification` | 量化程度 | 0.10 | 同上 |
| `authenticity` | 描述一致性/真实可信度 | 0.05 | 同上 |

每个 Prompt 都有三个占位符：

| 变量 | 来源 | 截断 |
|---|---|---|
| `{focus}` | `SIX_DIMENSIONS` 的 `focus` | 无 |
| `{structured_summary}` | `_build_structured_summary(structured)` | 无（本身已精简） |
| `{resume_text}` | `state["raw_text"]` | 前 3000 字（`nodes.py` L220） |

### 评分分段

六个维度的分段不完全一样，但结构一致：90–100、70–89、50–69、30–49、0–29。以项目深度为例：

```text
- 90-100：每个项目都有量化指标、明确的技术选型理由、清晰的个人贡献和难点解决
- 70-89： 大部分项目有量化数据，个人贡献基本清晰
- 50-69： 项目描述偏泛，缺少量化数据，个人贡献不明确
- 30-49： 项目描述流水账，看不出技术深度
- 0-29：  项目描述极度简陋或与岗位完全不相关
```

`authenticity` 的分段措辞不同：它评的是“技术描述与经验年限的内在一致性”，不是“真实性检测”。Prompt 没有要求模型去联网核实，也没有给出“造假”判定标准；它只能基于文本内部矛盾打分。这一点按代码推导，实际效果取决于模型。

### 输出结构

```json
{"score": 0到100整数, "issues": ["问题1", "问题2"], "suggestions": ["建议1", "建议2"]}
```

它对应 `DimensionScore` 的 `score/issues/suggestions`；`dimension`/`weight` 由代码覆盖，Prompt 不要求模型填。`nodes.py` L237–L241 在拿到结果后会补上 `dimension`、`weight`、`key`。

## 问题诊断 Prompt（L201–L289）

### 主诊断 Prompt（L201–L229）

输入变量：

| 变量 | 来源 | 处理 |
|---|---|---|
| `{structured_summary}` | `_build_structured_summary` | 无 |
| `{resume_text}` | `state["raw_text"]` | 前 3000 字 |
| `{raw_issues}` | 六维度 `issues` 汇总 | 每条形如 `- [维度名] 问题` |

硬约束：

```text
1. 每条问题必须定位到简历的具体位置（如"项目经历-电商系统-第2句"）
2. 优先级判断标准：
   - high：严重影响 HR 通过率，如：无量化数据/项目描述空洞/关键技术缺失
   - medium：影响竞争力，如：表达不规范/技能描述层次不清
   - low：锦上添花，如：证书未列出/格式细节
3. 建议必须具体可操作（给出修改示例或明确指导）
4. 去除重复问题，合并相似问题
5. 总数控制在 5-15 条
```

输出结构和 `IssueList` 对齐：

```json
{
  "items": [
    {"priority": "high/medium/low", "dimension": "所属维度", "description": "问题描述", "location": "简历定位", "suggestion": "修改建议"}
  ]
}
```

Prompt 说“总数控制在 5-15 条”，但 Schema 没有 `min_length/max_length`，节点也没有校验数量。模型返回 3 条或 20 条都能通过；数量约束只是软约束。

### Think Prompt（L275–L289）

输入变量：

| 变量 | 来源 |
|---|---|
| `{dimension_scores_summary}` | 六维度得分 + 每维前 2 条问题 |
| `{raw_issues}` | 同上，全部维度问题 |

它要求模型输出 5–8 句宏观分析，不约束 JSON。`diagnose_issues_node` 把这段文本拼到主诊断 Prompt 末尾（`nodes.py` L397–L404），作为“先想后答”的额外上下文。Think 失败不会影响主流程，只是少了这段上下文。

Think Prompt 的四个问题分别是：核心短板、问题之间的共同模式、技能声称与项目经历的落差、最影响第一印象的问题。它们对应主诊断里的“优先级”和“合并相似问题”，但两者没有强绑定，模型仍可能给出与 Think 不一致的清单。

## 整体评价 Prompt（L238–L267）

输入变量：

| 变量 | 来源 | 默认/处理 |
|---|---|---|
| `{structured_summary}` | `_build_structured_summary` | 无 |
| `{scores_summary}` | 六维度得分 + 权重 | 每行 `- 维度：X分（权重Y%）` |
| `{weighted_score}` | `state["weighted_score"]` | `round(..., 1)` |
| `{high_issues}` | `priority=="high"` 的前 5 条 | 没有则“（无高优先级问题）” |
| `{target_position}` | `structured["target_position"]` | 缺失时默认“后端开发” |

输出结构和 `ResumeSummary` 对齐：

```json
{
  "highlights": ["亮点1", "亮点2"],
  "core_improvements": ["改进1", "改进2"],
  "overall_comment": "综合评语",
  "fit_assessment": "匹配度评估"
}
```

Prompt 要求亮点“真实存在、有数据支撑更好”，改进“优先 high 问题”，评语“不过度夸奖也不打击”。这些是语气约束，不是可验证的规则；实际输出质量取决于模型，按代码推导。

`target_position` 同时出现在“【目标岗位】”和“匹配度”两处，节点用同一个变量填充。如果结构化提取没拿到求职意向，会统一用“后端开发”，这会让非后端岗位的匹配度评估偏题。

## Prompt 与节点的参数来源总表

| Prompt | 节点 | 变量来源 | 失败降级 |
|---|---|---|---|
| `SYSTEM_PROMPT` | 四个节点 | 无变量 | 无 |
| `EXTRACT_STRUCTURED_PROMPT` | `extract_structured` | `raw_text[:4000]` | 空简历 dict |
| `DIMENSION_REVIEW_PROMPTS[*]` | `run_six_dimensions` | `raw_text[:3000]`、摘要、focus | 单维度 50 分 |
| `DIAGNOSE_ISSUES_PROMPT` | `diagnose_issues` | `raw_text[:3000]`、摘要、维度问题 | 维度问题转 medium |
| `DIAGNOSE_THINK_PROMPT` | `diagnose_issues` | 维度得分摘要、维度问题 | 空分析，继续主诊断 |
| `GENERATE_SUMMARY_PROMPT` | `generate_summary` | 摘要、分数、总分、high 问题、岗位 | 固定评价 dict |

## 模块自测（L295–L312）

```python
print("六维度数量:", len(DIMENSION_REVIEW_PROMPTS))
p1 = EXTRACT_STRUCTURED_PROMPT.format(resume_text="张三，后端开发")
p2 = DIMENSION_REVIEW_PROMPTS["project_depth"].format(
    focus="项目是否有量化数据",
    structured_summary="姓名：张三",
    resume_text="项目：电商系统",
)
```

它只验证“占位符能填、维度数对、关键文本存在”，不调用模型。改 Prompt 后可以快速发现漏占位符导致的 `KeyError`，但发现不了输出结构/Schema 不一致。

## 面试题

### 题 1 · Prompt 里的 `{{` 和 `}}` 为什么要双写？少写一个会怎样？

**面试官问法。** `EXTRACT_STRUCTURED_PROMPT` 的输出结构里写的是 `{{`、`}}`，但发给模型的 JSON 是单层花括号。为什么？如果某个 Prompt 里写了一个未转义的 `{score}`，但 `.format` 没传 `score`，会发生什么？如果传了多余的变量呢？

**口述答案。** 因为这些字符串要经过 `str.format`，单层 `{}` 会被当成占位符；双写 `{{`/`}}` 才会在结果里变成单层 `{}`。未转义且未传值的 `{score}` 会抛 `KeyError`；传了多余变量不会报错，`.format` 会忽略它。

**展开推导。**

1. `EXTRACT_STRUCTURED_PROMPT` 在 `nodes.py` L137–L138 用 `.format(resume_text=...)`。
2. 输出结构里的 `{{` 在格式化后变成 `{`，所以模型看到的是合法 JSON 示例。
3. 如果写成 `{"name": ...}` 单层，`.format` 会把 `"name"` 当字段名，尝试从 kwargs 取 `name`，抛 `KeyError: 'name'`。
4. 如果写成 `{score}` 但调用时只传 `resume_text`，同样 `KeyError`。
5. 如果调用时多传一个 `foo=1`，`.format` 不会报错，只是没用上。

| 写法 | `.format` 结果 | 是否报错 |
|---|---|---|
| `{{"name": "x"}}` | `{"name": "x"}` | 否 |
| `{"name": "x"}` | 尝试取变量 `"name"` | 是（KeyError） |
| `{score}` 未传 | — | 是（KeyError） |
| 多传变量 | 忽略 | 否 |

**递进追问。**

**追问 1 · 为什么维度 Prompt 里的 JSON 示例也用双写？** 因为它们同样经过 `.format(focus=..., structured_summary=..., resume_text=...)`；不双写就会被当成占位符。

**追问 2 · 有没有不用转义的办法？** 可以用 `string.Template`、`f-string` 预拼接，或把 JSON 示例放在单独常量里不参与 `.format`。当前实现选择了双写，简单但容易漏。

**常见误答。** “双写是 JSON 的语法要求。” 不是，JSON 本身不需要双花括号；这是 Python 格式化语法的要求。

### 题 2 · 为什么六维度评审只给模型看简历前 3000 字，而结构化提取看前 4000 字？

**面试官问法。** `extract_structured` 截 4000 字，`run_six_dimensions` 和 `diagnose_issues` 截 3000 字。为什么不一样？如果简历有 6000 字，后面的内容会怎样影响评分？把 3000 改成 6000，会带来什么收益和风险？

**口述答案。** 提取阶段需要尽量完整地抽字段，所以给 4000；评审阶段要控制 6 个并行请求的 token 成本，所以只给 3000。6000 字的简历，后 3000 字不会进入六维度和诊断的 Prompt，但仍会进入结构化摘要（如果字段被提取到）。改成 6000 会让评审看到更多原文，但 6 个并发请求的输入 token 翻倍，成本和延迟上升，也可能超出模型上下文。

**展开推导。**

1. `extract_structured_node` L134–L135：`raw_text[:4000]`。
2. `run_six_dimensions_node` L220：`state["raw_text"][:3000]`。
3. `diagnose_issues_node` L401：`raw_text[:3000]`。
4. `_build_structured_summary` 不直接截原文，它只取结构化字段（姓名、学历、前 10 技能、前 3 项目名、工作段数）。
5. 因此，简历后段如果包含项目细节，但结构化提取没抽到，六维度评审就完全看不到。

| 阶段 | 截断 | 目的 |
|---|---|---|
| 结构化提取 | 4000 | 尽量抽全字段 |
| 六维度评审 | 3000 | 控制 6 路并发 token |
| 问题诊断 | 3000 | 控制单次诊断 token |

**递进追问。**

**追问 1 · 截断会不会把项目经历截掉？** 会，尤其是教育/技能写得很长、项目放在后面的简历。缓解办法是调整简历模板顺序，或把截断改成“按结构化字段拼接重点段落”，而不是简单取前 N 字。

**追问 2 · 为什么六维度是 6 个并发请求，而不是一次请求评 6 维？** 并发能降低总延迟，每个维度 Prompt 更聚焦；代价是 6 倍输入 token 和 6 次失败/重试的复杂度。当前实现用 `asyncio.gather`，单维度失败互不影响。

**常见误答。** “截断只影响速度，不影响评分。” 截断会直接改变模型看到的证据，进而影响评分和问题定位。

### 题 3 · 诊断 Prompt 说“5–15 条”，但代码没有校验，会造成什么后果？

**面试官问法。** `DIAGNOSE_ISSUES_PROMPT` 要求总数 5–15 条，`IssueList` 的 `items` 没有长度约束，节点也没有检查。如果模型返回 2 条或 30 条，系统会怎样？总结节点会受影响吗？怎么加约束最合适？

**口述答案。** 系统会照单全收：2 条就只展示 2 条，30 条就全部存库并排序。`generate_summary` 只取 `priority=="high"` 的前 5 条，所以 30 条里高优先级很多时，总结只看前 5 条；低优先级过多会稀释报告。最合适的约束是在 Pydantic 的 `items` 上加 `min_length=5, max_length=15`，或在节点里截断/补足，并在 Prompt 之外做校验。

**展开推导。**

1. Prompt 的“5–15 条”只是自然语言要求，模型可能不遵守。
2. `IssueList` 定义（`state.py` L113–L118）没有 `Field(min_length=..., max_length=...)`。
3. `diagnose_issues_node` L416 直接 `[item.model_dump() for item in result.items]`，不检查数量。
4. `generate_summary_node` L456–L460 只取 high 的前 5 条，数量多不会让总结变长，但可能让真正重要的 high 问题被排序/截断影响。
5. 落库的 `issues` 是完整列表，前端可能展示 30 条。

| 模型返回 | 节点行为 | 总结影响 |
|---|---|---|
| 2 条 | 全部保留 | high 可能不足 |
| 10 条 | 全部保留 | 正常 |
| 30 条 | 全部保留并排序 | 取 high 前 5，其余落库 |

**递进追问。**

**追问 1 · 加 `max_length` 后，模型返回 30 条会怎样？** Pydantic 校验失败，`diagnose_issues_node` 的 `except` 会走兜底，把所有维度问题转成 medium；这比“截断到 15 条”更激烈。更温和的做法是在节点里 `issues[:15]`，或在 Prompt 里强调并做二次调用。

**追问 2 · 为什么总结只取 high 的前 5 条？** `generate_summary` 的 Prompt 只需要“最重要的 2–3 个改进方向”，给 5 条 high 是留余量；太多会分散模型注意力，也增加 token。

**常见误答。** “Prompt 写了 5–15 条，模型就会严格遵守。” 自然语言约束不是硬约束，结构化输出只保证类型/字段，不保证数量。
