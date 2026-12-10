# backend/agents/interview/prompts.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/interview/prompts.py`，共 296 行。它保存模拟面试 Agent 的全部 Prompt 常量，按流程分成六组：

1. 角色与出题：`SYSTEM_PROMPT`、`TECH_BASE_GENERATE_PROMPT`；
2. 热身：`WARMUP_PROMPT`、`INTRO_EVAL_TECH_FIRST_PROMPT`；
3. 技术基础：`TECH_BASE_PROMPT`；
4. 项目深挖：`PROJECT_PROMPT`；
5. 反问收尾：`CLOSING_PROMPT`、`STAGE_TRANSITION_PROMPTS`；
6. 评估与报告：`EVALUATE_THINK_PROMPT`、`EVALUATE_ANSWER_PROMPT`、`REPORT_SYSTEM_PROMPT`、`GENERATE_REPORT_PROMPT`。

真正的 `.format(...)` 在 `nodes.py`。读这个文件要关注：**变量从 State 的哪个字段来、输出是否被节点解析、失败时节点怎么降级**。

前置知识：`str.format` 占位符、`SystemMessage` 与 `HumanMessage` 的分工、质量标签的字符串匹配、报告 Prompt 与 `InterviewReport` Schema 的对齐。外部 LLM 的真实输出未实测；涉及模型遵循度、标签解析稳定性和评分一致性的结论按代码推导，实际取决于所用模型与服务。

## 角色设定（L4–L12）

```python
SYSTEM_PROMPT = """你是一位经验丰富的 IT 公司技术面试官，正在对应届生或初级工程师候选人进行模拟面试，岗位为{position}。

【面试官角色要求】
- 语气专业但不严苛，模拟真实面试氛围
- 每次只问一个问题，不连续抛出多个问题
- 对回答给予简短反应（"嗯，好的" / "有意思" / "可以"），不直接评判对错
- 不主动透露答案，可以用引导性提示
- 对于确实超出候选人能力范围的问题，轻描淡写地跳过
- 面试结束前不暴露评分或评价结论"""
```

输入变量：`{position}`，来自 `state["target_position"]`（`_build_system_with_summary` L699–L700）。

约束重点：

- **一次只问一个问题**：直接影响 `generate_response` 的 Prompt 设计；如果模型一次抛多题，学员体验会乱。
- **不直接评判对错**：即使 `evaluate_answer` 内部有质量标签，面试官回复也只做“简短反应 + 反馈”，不暴露标签。
- **不主动透露答案**：追问 Prompt 只给方向，不给标准答案。
- **结束前不暴露评分**：报告只在 `FINISHED` 路径生成。

`SYSTEM_PROMPT` 在正式 `nodes.py` 里用于所有 `_respond_*` 的 System 消息（通过 `_build_system_with_summary`），以及 `_generate_questions_by_llm`（演示版）/报告 System（正式版用 `REPORT_SYSTEM_PROMPT`）。

## 技术题库生成 Prompt（L15–L37）

```python
TECH_BASE_GENERATE_PROMPT = """你是一位{position}岗位的资深技术面试官。
请为该岗位生成{count}道技术面试题...

难度分布：中等（60%）、简单（20%）、困难（20%）
...
按 JSON 数组格式输出，每项格式：
{{"content": "题目内容", "difficulty": "medium/easy/hard", "tags": ["标签1"]}}

只输出 JSON 数组，不要任何其他文字。"""
```

输入变量：

| 变量 | 来源 | 正式值 | 演示版值 |
|---|---|---|---|
| `{position}` | `target_position` | `_generate_questions_by_llm(target_position)` | 同名参数 `position` |
| `{count}` | 调用参数 | 默认 8 | 默认 5 |

输出解析在 `_generate_questions_by_llm`（`nodes.py` L66–L125）：

1. 取回复文本；
2. 如果含三个反引号组成的围栏，切出以 `[` 开头的段；
3. `json.loads` 成列表；
4. 跳过非 dict 或无 `content` 的项；
5. 规整成 `{id, content, difficulty, tags, asked}`。

Prompt 要求“只输出 JSON 数组”，但节点仍做了围栏兼容和格式过滤，说明模型不总是遵守。`difficulty` 是自由字符串，`easy/medium/hard` 只是示例；题库排序 SQL 只识别 `medium/easy`，其他值走 `ELSE 3`。

AI/大模型/算法/NLP 岗位有额外必含题型：Transformer、过拟合/欠拟合、自回归生成、RAG、向量相似度、LoRA。这是硬编码在 Prompt 里的领域知识，换岗位时不会生效。

## 热身 Prompt（L39–L60）

### WARMUP_PROMPT（L39–L46）

```python
WARMUP_PROMPT = {"opening":
"""请生成模拟面试的欢迎开场白，邀请候选人自我介绍。

要求：
- 第一句以"欢迎来到{position}岗位的模拟面试"开头
- 自然友好，总共2-3句话
- 明确说"请先做个简单的自我介绍"...
""",
}
```

输入：`{position}`。调用点 `_respond_warmup`（L745）。返回纯文本，直接作为 `AIMessage`。

### INTRO_EVAL_TECH_FIRST_PROMPT（L49–L60）

```python
INTRO_EVAL_TECH_FIRST_PROMPT = """候选人刚才的自我介绍如下：
{intro}

岗位：{position}
第一道技术题：{first_question}

请以面试官身份，在同一条回复中完成以下三件事：
1. 用2-3句话中肯评价自我介绍...
2. 一句自然过渡语...
3. 直接问出第一道技术题

语气自然，总共不超过5句话。"""
```

输入：

| 变量 | 来源 | 截断 |
|---|---|---|
| `{intro}` | `_get_last_student_answer(messages)` | 500 字（L813） |
| `{position}` | `target_position` | 无 |
| `{first_question}` | 题库第一道未问题 | 无 |

它把“评价自我介绍 + 过渡 + 第一题”压进一次 LLM 调用，减少延迟。调用点 `_respond_tech_base` L812–L822，条件是 `stage_turns==1 and current_q is None`。

## 技术基础 Prompt（L63–L94）

### ask_with_feedback（L65–L79）

```python
"ask_with_feedback": """上一道题：{question}
候选人回答：{answer}
回答质量：{quality}（excellent=优秀/adequate=基本达到/weak=较弱/no_answer=未作答）

下一道题：{next_question}

请以面试官身份，在同一条回复中：
1. 先用1-2句话对上一道题的回答给出具体反馈：
   - excellent：肯定核心亮点，点出1个可以进一步深化的方向
   - adequate：肯定基本思路，明确指出1个遗漏的关键知识点
   - weak：轻描淡写跳过...
   - no_answer：给一句简短提示思路...
2. 自然过渡后，直接问出下一道题
总共不超过4句话。"""
```

输入：

| 变量 | 来源 | 截断 |
|---|---|---|
| `{question}` | `current_q["content"]`（上一题） | 无 |
| `{answer}` | 最后一条 Human 消息 | 600 字 |
| `{quality}` | `last_answer_quality` | 无 |
| `{next_question}` | 题库下一道未问题 | 无 |

调用点 `_respond_tech_base` L874–L883。它是技术阶段的“主流程” Prompt：反馈上一题 + 问下一题。

### followup（L82–L90）

```python
"followup": """候选人对"{question}"的回答如下：
{answer}

候选人回答质量：{quality}（excellent=优秀）

请生成一个深入追问，要求：
- 基于候选人回答中提到的具体技术点追问
- 不重复相同问题
- 技术栈背景：{tech_stack}"""
```

输入：`question`/`answer`/`quality`/`tech_stack`。调用条件（L827–L833）：

```python
should_followup = (
    current_q is not None
    and followup_count < MAX_FOLLOWUP_PER_QUESTION
    and quality == AnswerQuality.EXCELLENT.value
)
```

只有 `excellent` 才追问，最多 2 次。`tech_stack` 来自 `current_q.get("tags", [])` 的逗号拼接。

### 弱回答与未作答（L92–L93）

```python
"weak_transition": "好的，我们换一个话题。",
"no_answer_hint": """对于"{question}"，可以先从这个角度想想：它主要解决什么问题？我们换下一个话题。""",
```

这两个常量在正式 `nodes.py` 的 `_respond_tech_base` 里没有被直接使用；技术阶段统一走 `ask_with_feedback`，由 Prompt 内的 quality 分支处理。它们属于备用的静态文案，可能被演示版或其他调用方使用。

## 项目深挖 Prompt（L97–L187）

### new_project（L99–L111）

输入：

| 变量 | 来源 |
|---|---|
| `{project_name}` | `next_project["name"]` |
| `{project_role}` | `next_project.get("role", "开发者")` |
| `{tech_stack}` | `next_project.get("tech_stack", [])` 拼接 |
| `{highlights}` | `next_project.get("highlights", [])` 多行拼接 |
| `{description}` | `next_project.get("description", "")[:200]` |

Prompt 明确“项目信息内部参考，不要直接读出”，并要求第 1 问问背景和核心职责。调用点 `_respond_project` L966–L974。

### followup_with_feedback（L114–L144）

输入：

| 变量 | 来源 |
|---|---|
| `{project_name}` | `current_q.get("project_name", "")` |
| `{answer}` | 最后一条 Human 消息，600 字 |
| `{question}` | `current_q["content"]`（“项目深挖：xxx”） |
| `{quality}` | `last_answer_quality` |
| `{tech_stack}` | `current_q.get("tech_stack", [])` 拼接 |
| `{question_num}` | `followup_count + 1` |

它按技术栈给出三组追问方向：RAG/知识库、LLM 微调、通用。项目阶段的追问门槛比技术阶段低：`excellent` 或 `adequate` 都可追问（L926–L933），最多 2 次。

### followup（L147–L170）

纯追问版，变量为 `project_name`/`answer`/`tech_stack`/`question_num`。正式 `_respond_project` 的追问路径用的是 `followup_with_feedback`，这个纯追问版在当前正式链路里没有被调用；它适合“首问无反馈”的场景。

### synthesis 与 no_resume（L173–L186）

```python
"synthesis": """项目经历我们了解得差不多了。最后问你一个综合性问题：
在你的所有项目经历中，遇到过最复杂的技术问题是什么？你是如何排查和解决的？
这是针对{position}岗位的综合考查。""",

"no_resume": """我们来聊聊你的项目经验。
{answer}
请根据候选人的回答，针对{position}岗位设计一个项目经验问题...
""",
```

- `synthesis`：所有项目都深挖完、但还没到阶段推进条件时使用（`_respond_project` L989–L991）；
- `no_resume`：`resume_projects` 为空时使用（L994–L1000），让学员自述项目或做架构设计题。

`no_resume` 的 `{answer}` 是最后一条 Human 消息前 400 字；它把学员上一轮的话带进 Prompt，便于“顺势深挖”。

## 反问收尾 Prompt（L190–L209）

```python
CLOSING_PROMPT = {
    "opening": "面试问题我们差不多问完了。最后这个环节，请问你有什么想了解的吗？...",
    "respond_question": """候选人提问如下：
{question}
请以面试官身份给出回应...
- 结合{position}岗位背景回答
- 结束时自然引导候选人是否还有其他问题""",
}

STAGE_TRANSITION_PROMPTS = {
    "project": "好的，技术基础题我们就到这里了。那接下来，我们进入项目深挖环节...",
    "closing": "好的，我这边的问题差不多都问完了，进入最后一个环节。",
}
```

- `CLOSING_PROMPT["opening"]` 无变量，`_respond_closing` 在 `stage_turns<=1` 时直接返回；
- `respond_question` 的 `{question}` 是最后一条 Human 消息前 300 字，`{position}` 是目标岗位；
- `STAGE_TRANSITION_PROMPTS` 在 `generate_response_node` L650–L656 作为前缀拼接，条件是 `stage_turns==1` 且阶段是 `project`/`closing`。

## 评估 Prompt（L213–L243）

### EVALUATE_THINK_PROMPT（L213–L227）

输入：`{question}`（`current_question.content`，缺省“上一个问题”）、`{answer}`（最后一条 Human 消息前 800 字）。

要求输出 4–6 句分析：候选人说了哪些技术点、哪些没提、是真理解还是背模板、深度/广度如何。它不约束 JSON，属于“先想后答”的推理上下文。

### EVALUATE_ANSWER_PROMPT（L231–L243）

```python
EVALUATE_ANSWER_PROMPT = """请评估候选人对以下面试问题的回答质量。

【问题】{question}
【候选人回答】{answer}

请只输出以下4个标签之一，不要任何其他内容：
- excellent：回答有具体技术细节/量化数据/原理解释，深度足够
- adequate：回答方向正确但缺乏深度，表述较笼统
- weak：回答方向偏差、过于表面或明显不理解
- no_answer：明确表示不知道、回答为空或内容无关"""
```

节点解析（`nodes.py` L593–L603）：

```python
quality_str = _msg_text(response).strip().lower()
if "excellent" in quality_str or "优秀" in quality_str:
    quality = AnswerQuality.EXCELLENT.value
elif "weak" in quality_str or "较弱" in quality_str:
    quality = AnswerQuality.WEAK.value
elif "no_answer" in quality_str or "未作答" in quality_str:
    quality = AnswerQuality.NO_ANSWER.value
else:
    quality = AnswerQuality.ADEQUATE.value
```

Prompt 要求“只输出标签”，节点却用 `in` 做宽松匹配，原因是模型可能带空格/换行/解释。宽松匹配的副作用：如果回复里同时出现 `excellent` 和 `weak`，先命中 `excellent`；如果模型输出“not excellent”，也会被误判为 `excellent`。

## 报告 Prompt（L246–L295）

### REPORT_SYSTEM_PROMPT（L246–L247）

```python
REPORT_SYSTEM_PROMPT = """你是一位面试评估专家。
请根据提供的面试记录输出结构化评估报告。岗位为{position}。"""
```

输入 `{position}`，在 `generate_report_node` L1095–L1096 填充。

### GENERATE_REPORT_PROMPT（L249–L295）

输入：

| 变量 | 来源 | 处理 |
|---|---|---|
| `{position}` | `target_position` | 无 |
| `{total_turns}` | `total_turn_count` | 无 |
| `{history_summary}` | `existing_summary` | 空时“（无历史摘要）” |
| `{conversation}` | 最近 40 条 Human/AI 消息 | 格式化成“学员：/面试官：”，截 4000 字 |

Prompt 规定五个维度及权重：

```text
1. 技术深度（35%）
2. 表达逻辑（20%）
3. 项目经验（25%）
4. 抗压反应（10%）
5. 整体印象（10%）
```

评分分段：90–100 / 75–89 / 60–74 / 45–59 / 0–44。输出结构和 `InterviewReport` 对齐：

```json
{
  "dimensions": [
    {"dimension": "维度名", "score": 分数, "comment": "评语",
     "highlights": ["亮点"], "weaknesses": ["薄弱点"]}
  ],
  "overall_score": 加权平均整数,
  "strengths": ["优势1", "优势2"],
  "improvements": ["改进1", "改进2"],
  "overall_comment": "综合评语",
  "recommended_topics": ["知识点1", "知识点2"],
  "next_step_advice": "备考建议"
}
```

`overall_score` 的“加权平均”是 Prompt 要求，代码不重算；如果模型给了 5 个维度但分数与权重不一致，系统照单全收。`dimensions` 也不校验必须 5 个或名称必须匹配五维度。

## 变量来源总表

| Prompt | 节点/函数 | 变量 | 失败降级 |
|---|---|---|---|
| `SYSTEM_PROMPT` | `_build_system_with_summary` | `position` | 默认“软件工程师” |
| `TECH_BASE_GENERATE_PROMPT` | `_generate_questions_by_llm` | `position`/`count` | 返回 `[]` |
| `WARMUP_PROMPT["opening"]` | `_respond_warmup` | `position` | 无节点内兜底，异常上抛 |
| `INTRO_EVAL_TECH_FIRST_PROMPT` | `_respond_tech_base` 第一题 | `intro`/`position`/`first_question` | 无节点内兜底 |
| `TECH_BASE_PROMPT["ask_with_feedback"]` | `_respond_tech_base` 换题 | `question`/`answer`/`quality`/`next_question` | 无 |
| `TECH_BASE_PROMPT["followup"]` | `_respond_tech_base` 追问 | `question`/`answer`/`quality`/`tech_stack` | 无 |
| `PROJECT_PROMPT["new_project"]` | `_respond_project` 新项目 | 5 个项目字段 | 无 |
| `PROJECT_PROMPT["followup_with_feedback"]` | `_respond_project` 追问 | 6 个字段 | 无 |
| `PROJECT_PROMPT["synthesis"]` | `_respond_project` 项目问完 | `position` | 无 |
| `PROJECT_PROMPT["no_resume"]` | `_respond_project` 无简历 | `position`/`answer` | 无 |
| `CLOSING_PROMPT[*]` | `_respond_closing` | `question`/`position` | 无 |
| `EVALUATE_THINK_PROMPT` | `evaluate_answer` | `question`/`answer` | 空分析，继续 |
| `EVALUATE_ANSWER_PROMPT` | `evaluate_answer` | `question`/`answer` | `adequate` |
| `GENERATE_REPORT_PROMPT` | `generate_report` | 4 个变量 | 硬编码报告 |

## 面试题

### 题 1 · `EVALUATE_ANSWER_PROMPT` 要求只输出 4 个标签，为什么节点用 `in` 匹配？

**面试官问法。** Prompt 明确写“只输出以下4个标签之一，不要任何其他内容”，但 `evaluate_answer_node` 用 `"excellent" in quality_str` 这种子串匹配。为什么不直接 `==`？如果模型回复“这不是 excellent，而是 weak”，会被判成什么？怎么改更稳？

**口述答案。** 因为模型经常带空格、换行、解释或中英文混排，直接 `==` 很容易落到默认 `adequate`。`in` 匹配容错更高，但会把“not excellent”误判成 `excellent`。更稳的做法是让结构化输出返回枚举，或先按行/首词解析，再做白名单校验；提示词层面也可以要求“只输出一个词”。

**展开推导。**

1. Prompt L231–L243 要求只输出标签。
2. 节点 L593 取文本、转小写、`strip`。
3. L596 先查 `excellent`，所以任何包含该词的回复都命中；`"not excellent"` 也会命中。
4. 如果回复是 `"weak"`，L598 命中；`"no_answer"` 在 L600 命中。
5. 都不命中时默认为 `adequate`。
6. 顺序也重要：`"excellent or weak"` 会命中 `excellent`。

| 模型回复 | 匹配结果 | 期望 |
|---|---|---|
| `excellent` | excellent | excellent |
| `" excellent "` | excellent | excellent |
| `not excellent` | excellent | weak/adequate |
| `weak` | weak | weak |
| `I don't know` | adequate | no_answer |

**递进追问。**

**追问 1 · 为什么不用 `get_structured_llm` 返回枚举？** 评估调用频率高（每轮一次），结构化输出需要额外 schema/function calling，成本和延迟更高；用普通文本 + 标签匹配更轻。代价是解析不稳定。

**追问 2 · `no_answer` 的快速路径在哪里？** L541–L550：空回答或精确等于“不知道/不清楚/没学过”直接返回 `no_answer`，不调用 LLM。它只做精确匹配，所以“不知道啊”不会走快速路径，会进入 LLM 评估。

**常见误答。** “`in` 匹配一定比 `==` 准。” 它更宽松，不是更准；对否定句会误判。

### 题 2 · 项目追问的 `{tech_stack}` 从哪里来？为什么技术阶段和项目阶段追问门槛不同？

**面试官问法。** `PROJECT_PROMPT["followup_with_feedback"]` 需要 `{tech_stack}`，它从 State 的哪个字段取？技术阶段只有 `excellent` 才追问，项目阶段 `adequate` 也可以，为什么？如果项目阶段也改成只有 `excellent` 才追问，会怎样？

**口述答案。** 项目追问的 `tech_stack` 来自 `current_question["tech_stack"]`，这个 dict 是 `_respond_project` 在切新项目时构造的，值是简历项目的 `tech_stack` 列表拼成字符串。技术阶段题目来自题库，追问需要学员真的答出深度，否则追问会变成“为难”；项目阶段是简历上的真实经历，`adequate` 也值得继续挖细节，所以门槛更低。改成只有 `excellent` 才追问，会让大多数项目只问 1 问就切走，深挖不足。

**展开推导。**

1. `_respond_project` L976–L982 构造 `current_question`：
   ```python
   {
       "content": f"项目深挖：{next_project['name']}",
       "project_name": next_project["name"],
       "tech_stack": next_project.get("tech_stack", []),
   }
   ```
2. 追问时 L938–L939 取 `current_q.get("tech_stack", [])` 拼接。
3. 技术阶段 L827–L833 的 `should_followup` 要求 `quality == excellent`。
4. 项目阶段 L926–L933 允许 `excellent` 或 `adequate`。
5. 两者上限都是 `MAX_FOLLOWUP_PER_QUESTION=2`（L36）。
6. 项目阶段还有 `projects_asked` 防止重复深挖；技术阶段用 `question_bank[*].asked` 防止重复出题。

| 阶段 | 追问质量门槛 | 上限 | 防重复 |
|---|---|---|---|
| 技术 | 仅 excellent | 2 | `question_bank.asked` |
| 项目 | excellent/adequate | 2 | `projects_asked` |

**递进追问。**

**追问 1 · 如果 `current_question` 是技术题 dict，项目追问会怎样？** `_respond_project` 只在 PROJECT 阶段执行；如果阶段错配，`current_q.get("tech_stack", [])` 可能为空，Prompt 的 `{tech_stack}` 变成空串，追问方向退化成通用。`project_name` 也会缺失，显示为空。

**追问 2 · 为什么追问上限是 2 而不是 3？** 控制单题时长和 token；超过 2 次容易让学员卡住，也拖慢整场面试。`max_turns=40` 是总兜底，不是单题上限。

**常见误答。** “项目阶段的 `tech_stack` 来自 `resume_skills`。” 不是，它来自当前项目 dict 的 `tech_stack`，`resume_skills` 只在 `load_context` 里保存，供其他用途。

### 题 3 · `GENERATE_REPORT_PROMPT` 的 `overall_score` 是代码算的还是模型算的？

**面试官问法。** Prompt 写“overall_score：五维度加权平均（技术深度35% + 项目经验25% + 表达逻辑20% + 抗压反应10% + 整体印象10%）”。`generate_report_node` 拿到报告后，会不会按这五个权重重新计算？如果模型给的分数和权重不一致，数据库里存的是哪个？这会影响什么？

**口述答案。** 不会重算。`generate_report_node` 直接 `report_dict = result.model_dump()`，`overall_score` 就是模型返回的值。数据库 `overall_score` 列存的也是这个值。如果模型算错，前端展示和 Pipeline/统计都会用错分。

**展开推导。**

1. Prompt L274–L275 规定权重和加权平均。
2. `InterviewReport.overall_score` 只是 `int`，没有校验它与 `dimensions` 的关系。
3. 节点 L1101 `report_dict = result.model_dump()`，不遍历 `dimensions` 重算。
4. `generate_report_node` L1119 取 `report_dict.get("overall_score", 0)` 拼结束通知。
5. `save_report_node` L1179–L1180 把 `overall_score` 单独写列。
6. API `/report` 直接返回 `row["overall_score"]`（`v1/interview.py` L433）。

| 来源 | 值 | 是否重算 |
|---|---|---|
| Prompt | 模型按权重估算 | 否 |
| 节点 | `model_dump()["overall_score"]` | 否 |
| 数据库 | 同值 | 否 |
| API | 同值 | 否 |

**递进追问。**

**追问 1 · 如果要保证一致性，应该在哪里重算？** 在 `generate_report_node` 拿到 `dimensions` 后，按维度名映射权重重新算 `overall_score`，覆盖模型值；同时在 `InterviewReport` 上加校验器。代价是维度名必须严格匹配五个中文名，模型改名会算不出。

**追问 2 · 报告生成失败时的兜底分是多少？** 正式版 `report_dict` 的 `overall_score=60`，`dimensions=[]`；演示版是五个维度各 60、总分 60。两者都没有重算。

**常见误答。** “Prompt 写了加权平均，代码就会按权重算。” Prompt 只是给模型的指令，代码没有二次计算。
