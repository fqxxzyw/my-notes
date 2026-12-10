# scripts/manual_tests/itv_07_03_prompts.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_03_prompts.py`，共 82 行。它把 `backend/agents/interview/prompts.py` 里的每个 Prompt 用真实简历、真实题目、真实回答 `.format()` 渲染一遍，让人直接看到“最终送进 LLM 的文本长什么样”。

**纯离线**：不连 DB、不调 LLM、不写文件。它验证的是模板占位符和实参名是否对得上——占位符写错会 `KeyError`，花括号转义漏了会 `ValueError`。

前置知识：

- Prompt 是普通字符串，`{position}` 等是 `str.format` 占位符；
- 真实 JSON 示例里的字面花括号必须写成 `{{ }}`，否则 `format` 会把它当占位符；
- `STAGE_TRANSITION_PROMPTS` 是静态文案，不做 `format`。

## 导入与工具（L6–21）

```python
from itv_fixtures import (section, TARGET_POSITION, RESUME_PROJECTS, ANSWER_SCRIPT)

from backend.agents.interview.prompts import (
    SYSTEM_PROMPT, TECH_BASE_GENERATE_PROMPT, WARMUP_PROMPT,
    INTRO_EVAL_TECH_FIRST_PROMPT, TECH_BASE_PROMPT, PROJECT_PROMPT,
    CLOSING_PROMPT, STAGE_TRANSITION_PROMPTS,
    EVALUATE_THINK_PROMPT, EVALUATE_ANSWER_PROMPT, GENERATE_REPORT_PROMPT,
)

Q_TRANSFORMER = "请解释 Transformer 中自注意力机制的计算过程。"

def show(name: str, rendered: str):
    print(f"\n----- {name} -----")
    print(rendered.strip())
```

`show` 只打印，不做断言。所有期望都体现在“渲染不抛异常 + 文本里能看到对应数据”。

## ①–② 系统提示与动态出题（L25–29）

```python
show("SYSTEM_PROMPT", SYSTEM_PROMPT.format(position=TARGET_POSITION))
show("动态出题", TECH_BASE_GENERATE_PROMPT.format(
    position=TARGET_POSITION, count=8))
```

`SYSTEM_PROMPT` 只有一个 `{position}`，渲染后是“岗位为 AI大模型开发工程师”的面试官角色设定，包含“每次只问一个问题”“不主动透露答案”“结束前不暴露评分”等约束。这段会作为 `SystemMessage` 注入每次 LLM 调用（`_build_messages`）。

`TECH_BASE_GENERATE_PROMPT` 需要 `position` 和 `count`；内部 JSON 示例写成 `{{"content": ...}}`，双花括号在 `format` 后变成单花括号。如果这里写成单花括号，`format` 会把 `"content"` 当字段名，抛 `KeyError: '"content"'`。

## ③ WARMUP 开场白（L31–32）

```python
show("WARMUP[opening]", WARMUP_PROMPT["opening"].format(position=TARGET_POSITION))
```

`WARMUP_PROMPT` 是 dict，只有一个 `opening` 键。渲染后要求第一句以“欢迎来到{position}岗位的模拟面试”开头，2–3 句，明确邀请自我介绍。`_respond_warmup` 用 `temperature=0.7`，所以同样的 prompt 每次措辞会略有不同。

## ④ 自我介绍评价 + 第一题（L34–39）

```python
show("过渡专用", INTRO_EVAL_TECH_FIRST_PROMPT.format(
    intro=ANSWER_SCRIPT[0],
    position=TARGET_POSITION,
    first_question=Q_TRANSFORMER,
))
```

三个占位符对应 `_respond_tech_base` 首轮路径（L812–816）：`intro` 是学员最后一条 Human 消息（截 500 字）、`position` 是目标岗位、`first_question` 是从题库取的 `unasked[0]`。输出要求“评价 + 过渡 + 直接问第一题”，总共不超过 5 句。

## ⑤ 技术环节换题（L41–47）

```python
show("ask_with_feedback", TECH_BASE_PROMPT["ask_with_feedback"].format(
    question=Q_TRANSFORMER,
    answer=ANSWER_SCRIPT[1],
    quality="excellent",
    next_question="过拟合和欠拟合分别是什么？如何缓解过拟合？",
))
```

四个占位符：上一题、上一题回答、质量标签、下一题。渲染后能看到按 `excellent/adequate/weak/no_answer` 分支的反馈要求。`_respond_tech_base` 走“换题”路径时用 `temperature=0.4`。

`TECH_BASE_PROMPT` 还有 `followup`（追问）、`weak_transition`、`no_answer_hint` 三个键，本脚本没渲染 `followup`；07-07 的 `make_state_tech_followup` 才会触发它。

## ⑥ PROJECT 新项目（L49–57）

```python
proj = RESUME_PROJECTS[0]
show("new_project", PROJECT_PROMPT["new_project"].format(
    project_name=proj["name"],
    project_role=proj["role"],
    tech_stack=", ".join(proj["tech_stack"]),
    highlights="\n".join(f"- {h}" for h in proj["highlights"]),
    description=proj["description"][:200],
))
```

五个占位符来自简历项目：名称、角色、技术栈、亮点、描述。这与 `_respond_project` 的路径 2 完全一致（L966–974）。`highlights` 用 `- ` 列表拼接；`description` 截 200 字。Prompt 明确写“内部参考，不要直接读出”，防止面试官把简历原文念给候选人。

## ⑦ 静态过渡语（L59–62）

```python
print("可用的过渡键：", list(STAGE_TRANSITION_PROMPTS.keys()))
for k, v in STAGE_TRANSITION_PROMPTS.items():
    print(f"  [{k}] {v}")
```

两个键：`project` 和 `closing`。它们**不调用 LLM**，由 `generate_response_node` 在 `stage_turns == 1` 且阶段不是 WARMUP/TECH_BASE 时，直接拼到回复开头（L652–656、L678–679）。所以这里只打印，不 `format`。

## ⑧ Think Tool 两步（L64–68）

```python
show("第一步 EVALUATE_THINK", EVALUATE_THINK_PROMPT.format(
    question=Q_TRANSFORMER, answer=ANSWER_SCRIPT[1]))
show("第二步 EVALUATE_ANSWER", EVALUATE_ANSWER_PROMPT.format(
    question=Q_TRANSFORMER, answer=ANSWER_SCRIPT[1]))
```

`EVALUATE_THINK_PROMPT` 让 LLM 用 4–6 句分析“答了哪些点、漏了哪些点、是真理解还是背模板、深度广度如何”，不约束输出格式。`EVALUATE_ANSWER_PROMPT` 只要求输出 4 个标签之一。`evaluate_answer_node` 先调前者拿 `reasoning_trace`，再把推理拼到后者末尾（`think_context`），最后用 `in` 匹配标签。

## ⑨ 报告 Prompt（L70–76）

```python
show("GENERATE_REPORT（节选前 400 字）", GENERATE_REPORT_PROMPT.format(
    position=TARGET_POSITION,
    total_turns=13,
    history_summary="（无历史摘要）",
    conversation="面试官：... \n学员：...",
)[:400])
```

四个占位符：岗位、总轮数、历史摘要、近期对话。真实调用时 `conversation` 最多 4000 字、`messages[-40:]`，`summary` 为空则替换成“（无历史摘要）”。脚本只截前 400 字打印，避免刷屏。

注意 `GENERATE_REPORT_PROMPT` 里也有 JSON 输出示例（`{{ ... }}`），以及“文本字段必须用双引号、引用改用中文引号「」”的约束——这是为了降低结构化输出解析失败率。

## 执行前 → 条件 → 执行后

| 段落 | 占位符来源 | 失败方式 | 成功后可见 |
|---|---|---|---|
| ① SYSTEM | `TARGET_POSITION` | KeyError | 面试官角色设定 |
| ② 出题 | position/count | KeyError/ValueError | 8 题要求 + JSON 格式 |
| ③ WARMUP | position | KeyError | 开场白要求 |
| ④ 过渡 | intro/position/first_question | KeyError | 评价+过渡+第一题 |
| ⑤ 换题 | 4 个字段 | KeyError | 分质量反馈要求 |
| ⑥ 项目 | 5 个字段 | KeyError/IndexError | 项目内部参考 |
| ⑦ 过渡语 | 无 | — | 两条静态文案 |
| ⑧ 评估 | question/answer | KeyError | 分析 + 标签 |
| ⑨ 报告 | 4 个字段 | KeyError | 五维度评分要求 |

脚本没有 `assert`，最后打印“全部 Prompt 渲染成功”。它不能证明 LLM 会按 Prompt 执行，只能证明模板没有语法/字段错误。

## 面试题

### 题 1 · 为什么 Prompt 里的 JSON 示例要写双花括号？漏了会怎样？

**面试官问法。** `TECH_BASE_GENERATE_PROMPT` 里有 `{{"content": ...}}`，为什么不是单花括号？`str.format()` 遇到单花括号会怎么处理？除了 JSON 示例，还有哪些地方容易踩这个坑？

**口述答案。** `str.format()` 把 `{}` 当占位符，JSON 示例里的 `{"content": ...}` 会被解析成字段名 `"content"`，直接 `KeyError`。所以字面花括号必须双写 `{{ }}`，格式化后还原成单花括号。除了 JSON 示例，代码片段、数学公式、模板里嵌套的 `{}` 都要双写。

**展开推导。**

1. `"{{".format()` → `"{"`，`"{{}}".format()` → `"{}"`。
2. `'{"content"}'.format()` 试图找名为 `"content"` 的关键字参数，没有就 `KeyError`。
3. `GENERATE_REPORT_PROMPT` 的输出结构示例也用了双花括号。
4. 如果 Prompt 不需要 `format`（如 `STAGE_TRANSITION_PROMPTS`），单花括号没问题；一旦有人加了 `.format()` 就会炸。
5. 更稳的做法是用 `string.Template` 的 `$var`，或把 JSON 示例放进变量再拼。

| 写法 | `format` 结果 | 是否安全 |
|---|---|---|
| `{{"a": 1}}` | `{"a": 1}` | 是 |
| `{"a": 1}` | KeyError | 否 |
| `STAGE_TRANSITION_PROMPTS` 单括号 | 不 format，安全 | 是 |

**递进追问。**

**追问 1 · 为什么 `STAGE_TRANSITION_PROMPTS` 不 format？** 它是纯静态文案，没有岗位/题目变量；由 `generate_response_node` 直接拼到回复开头，不需要渲染。

**追问 2 · 如果 Prompt 里需要同时有变量和 JSON 示例怎么办？** 变量用 `{position}`，JSON 用 `{{...}}`；渲染后两者都正确。也可以用 `%` 格式化或 f-string 预先拼变量，避免转义。

**常见误答。** “双花括号是 JSON 语法要求。” 不是，双写是 Python `format` 的转义规则，与 JSON 无关。

### 题 2 · Think Tool 为什么要两次 LLM 调用？直接把推理和标签放一个 Prompt 不行吗？

**面试官问法。** `EVALUATE_THINK_PROMPT` 和 `EVALUATE_ANSWER_PROMPT` 分开调用，第二次还把第一次的推理拼进去。这样做多花一次 token，值得吗？如果第一次失败会怎样？为什么标签匹配用 `in` 而不是 `==`？

**口述答案。** 第一次是自由推理，让模型先列出“答了什么、漏了什么、是否背模板”，不约束格式；第二次只做分类，把推理作为上下文，输出更稳定。合并成一个 Prompt 时，模型容易在“分析”和“只输出标签”之间摇摆，标签格式不稳定。第一次失败被 `except` 吞掉，`reasoning_trace` 为空，第二次仍能独立评估。标签匹配用 `in` 是因为模型可能输出“excellent。”或带解释，精确相等会漏。

**展开推导。**

1. `think_llm = get_llm("qa", temperature=0)`，推理要稳定。
2. `EVALUATE_THINK_PROMPT` 明确“直接输出分析内容，不加前缀”。
3. `think_context = f"\n\n【评估前分析】\n{reasoning_trace}"` 拼到主 Prompt 末尾。
4. 主评估 `quality_str = _msg_text(response).strip().lower()`，再按 `excellent/weak/no_answer` 顺序 `in` 匹配，最后兜底 `adequate`。
5. 第一次异常只 warning，不影响主评估；主评估异常也兜底 `adequate`。

| 步骤 | 温度 | 输出 | 失败兜底 |
|---|---|---|---|
| Think | 0 | 自由分析 | 空串，继续 |
| Answer | 0 | 一个标签 | `adequate` |

**递进追问。**

**追问 1 · 为什么先匹配 `excellent` 再匹配 `weak`？** 标签互斥，顺序不影响结果；但如果模型输出“不是 excellent，是 adequate”，`in` 会误判成 excellent。更稳的是取第一行/正则精确匹配。

**追问 2 · 两次调用成本高，能缓存吗？** 可以按 `(question, answer)` 哈希缓存评估结果；但面试回答长、重复率低，缓存收益有限。也可以换更小的模型做分类，推理仍用主模型。

**常见误答。** “Think Tool 会让最终标签一定准确。” 不会，它只是提供上下文，主评估仍可能误判；`in` 匹配还会放大误判。
