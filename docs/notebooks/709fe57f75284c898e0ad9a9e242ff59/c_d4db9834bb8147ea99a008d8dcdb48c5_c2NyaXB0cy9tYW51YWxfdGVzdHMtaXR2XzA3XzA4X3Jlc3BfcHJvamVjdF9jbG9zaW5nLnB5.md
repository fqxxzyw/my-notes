# scripts/manual_tests/itv_07_08_resp_project_closing.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_08_resp_project_closing.py`，共 45 行。它验证 `generate_response_node` 在 **PROJECT** 与 **CLOSING** 阶段的四种回应：

1. PROJECT 新项目第 1 问（注入简历项目 + 过渡语）；
2. PROJECT 追问（基于学员回答继续深挖）；
3. CLOSING 反问邀请；
4. CLOSING 回应学员提问。

需要 DeepSeek API。运行：`python scripts/manual_tests/itv_07_08_resp_project_closing.py`。

前置知识：PROJECT 阶段用 `resume_projects` + `projects_asked` 决定“新项目”还是“追问”；CLOSING 阶段只看 `stage_turns`（`<=1` 邀请提问，`>1` 回应提问）。

## 驱动函数（L18–25）

```python
async def run(title: str, state: dict):
    print(f"\n[{title}]")
    updates = await generate_response_node(state)
    reply = updates["messages"][0].content
    print("面试官输出：")
    print("  " + reply.replace("\n", "\n  "))
    if "projects_asked" in updates:
        print(f"\n  （已深挖项目: {updates['projects_asked']}）")
```

只有新项目路径会返回 `projects_asked`；追问、CLOSING 不返回该键，所以不会打印。脚本不 assert。

## ① PROJECT 新项目（L28–30）

`make_state_project_new()`：

- `current_stage="project"`、`stage_turn_count=1`、`total_turn_count=9`；
- `current_question=None`；
- `resume_projects` 2 个项目、`projects_asked=[]`；
- `messages=[AI("好的，基础技术问题我们就聊到这里。"), Human(ANSWER_SCRIPT[4])]`。

`generate_response_node` 先判断过渡语：`stage_turns==1` 且阶段不是 warmup/tech_base → `transition_prefix = STAGE_TRANSITION_PROMPTS["project"]`。

`_respond_project`（后端 L890–1006）：

```python
next_project = None
for p in projects:
    if p.get("name") not in projects_asked:
        next_project = p
        break

should_followup = (
    current_q is not None
    and followup_count < MAX_FOLLOWUP_PER_QUESTION
    and quality in (EXCELLENT, ADEQUATE))

if should_followup:
    ...
elif next_project:
    prompt = PROJECT_PROMPT["new_project"].format(
        project_name=next_project["name"], project_role=...,
        tech_stack=", ".join(...), highlights="\n".join(...),
        description=next_project.get("description", "")[:200])
    updates["current_question"] = {
        "content": f"项目深挖：{next_project['name']}",
        "project_name": next_project["name"],
        "tech_stack": next_project.get("tech_stack", []),
    }
    updates["projects_asked"] = projects_asked + [next_project["name"]]
    updates["followup_count"] = 0
```

执行前：`current_question=None`、`projects_asked=[]`。条件命中：`should_followup=False`（没有当前项目），`next_project` 是第一个项目。执行后：

- `current_question` 变成项目 dict，`content="项目深挖：企业知识库 RAG 问答系统"`；
- `projects_asked=["企业知识库 RAG 问答系统"]`；
- `followup_count=0`；
- 回复 = 静态过渡语 + 新项目第 1 问（问背景和职责）。

注意：`_respond_project` 计算了 `next_project`，但在追问分支不用它；只有“新项目”分支才消费。

## ② PROJECT 追问（L32–33）

`make_state_project_followup()`：

- `stage_turn_count=2`、`total_turn_count=10`；
- `current_question` 是项目 dict（RAG 项目）；
- `projects_asked=["企业知识库 RAG 问答系统"]`；
- `last_answer_quality="adequate"`、`followup_count=0`；
- 最后一条 Human 是 `ANSWER_SCRIPT[5]`（项目背景/职责）。

条件判断：

- `current_q is not None`；
- `followup_count=0 < 2`；
- `quality="adequate"` 在允许集合里。

三个条件全真 → 追问分支：

```python
prompt = PROJECT_PROMPT["followup_with_feedback"].format(
    project_name=current_q.get("project_name", ""),
    question=current_q["content"],
    answer=_get_last_student_answer(messages)[:600],
    quality=quality, tech_stack=tech_stack_str,
    question_num=followup_count + 1)
updates["followup_count"] = followup_count + 1
```

执行后：`followup_count=1`，`current_question` 不变，`projects_asked` 不变；回复 = 对上一答的反馈 + 一个更深的技术追问（Prompt 里按 RAG/微调/通用方向给了候选问题）。

`stage_turns=2`，不满足 `==1`，所以没有过渡语前缀。

**与技术环节的门槛差异：** `_respond_tech_base` 只对 `excellent` 追问；PROJECT 对 `excellent` 和 `adequate` 都追问。项目经历更适合“顺着讲”，回答基本及格也值得再挖一层。

## ③ CLOSING 反问邀请（L35–36）

`make_state_closing_opening()`：

- `current_stage="closing"`、`stage_turn_count=1`、`total_turn_count=12`；
- `messages=[AI("项目我们了解得差不多了。"), Human(ANSWER_SCRIPT[6])]`。

`generate_response_node` 先拼 `STAGE_TRANSITION_PROMPTS["closing"]`（因为 `stage_turns==1`），然后 `_respond_closing`：

```python
if stage_turns <= 1:
    prompt = CLOSING_PROMPT["opening"]
else:
    ...
```

执行后：回复 = “好的，我这边的问题差不多都问完了，进入最后一个环节。” + 反问邀请（问岗位要求/技术栈/团队情况/补充）。此时学员最后一条消息其实是反问内容（`ANSWER_SCRIPT[6]`），但 `stage_turns<=1` 只发邀请，不回应，这是阶段语义：第一轮先邀请。

## ④ CLOSING 回应提问（L38–39）

`make_state_closing_respond()`：

- `stage_turn_count=2`、`total_turn_count=13`；
- `messages=[AI("最后这个环节，你有什么想了解的吗？"), Human(ANSWER_SCRIPT[7])]`。

`_respond_closing` 走 `else`：

```python
last_answer = _get_last_student_answer(messages)
prompt = CLOSING_PROMPT["respond_question"].format(
    question=last_answer[:300], position=position)
```

执行后：`updates` 为空 dict（`_respond_closing` 返回 `{}`），只有外层追加的 `messages` 和 `should_summarize`；回复是对学员提问的积极回应，并结合岗位背景，结尾自然引导“还有没有其他问题”。

## 执行前 → 条件 → 执行后

| 场景 | 输入 | 命中条件 | 输出/更新 |
|---|---|---|---|
| 新项目 | project, stage=1, current=None | 有未问项目 | `projects_asked` +1、`current_question` 项目 dict、过渡语 |
| 项目追问 | project, stage=2, current 有值, adequate | 当前项目 + 次数<2 + 质量达标 | `followup_count=1`，不换项目 |
| 反问邀请 | closing, stage=1 | `stage_turns<=1` | 过渡语 + opening |
| 回应提问 | closing, stage=2 | `stage_turns>1` | 过渡语无，回应问题 |

## 面试题

### 题 1 · 项目阶段为什么 `adequate` 也能追问，技术阶段却只认 `excellent`？

**面试官问法。** `_respond_project` 的 `should_followup` 允许 `excellent` 和 `adequate`，`_respond_tech_base` 只允许 `excellent`。同一个 `last_answer_quality`，为什么门槛不同？这样设计会导致项目阶段问太久吗？`followup_count` 上限是多少？

**口述答案。** 技术题是“知识点是否掌握”，回答一般说明深度不够，继续追问容易问崩；项目题是“经历是否真实、细节是否经得起挖”，基本及格的回答仍值得顺着细节问一层，能验证参与度。两边都有 `MAX_FOLLOWUP_PER_QUESTION=2` 的上限，项目阶段不会无限追问；而且换项目由 `projects_asked` 控制，每个项目最多深挖几次就切下一个。

**展开推导。**

1. `_respond_tech_base` 的追问条件含 `quality == excellent`。
2. `_respond_project` 的条件是 `quality in (excellent, adequate)`。
3. `followup_count` 在两个函数里共享同一个 State 字段，但会在切阶段/换项目时重置。
4. 项目追问 Prompt 的 `question_num=followup_count+1`，明确“共最多 2 次”。
5. 追问不更新 `projects_asked`，所以不会误判为“已深挖完”。

| 阶段 | 允许追问的质量 | 上限 | 换题/换项目依据 |
|---|---|---|---|
| tech_base | excellent | 2 | `unasked[0]` |
| project | excellent/adequate | 2 | `projects_asked` |

**递进追问。**

**追问 1 · 如果项目回答是 `weak` 呢？** 不追问，走 `next_project` 或 `synthesis`；Prompt 对 weak 的要求是轻描淡写继续，不打击候选人。

**追问 2 · 所有项目都问完后走哪条分支？** `should_followup` 为假、`next_project=None`，走 `PROJECT_PROMPT["synthesis"]`，问一个“最复杂的技术问题”综合题。

**常见误答。** “项目阶段可以无限追问同一个项目。” 有 `followup_count < 2` 限制，达到上限后即使仍 adequate 也会切下一个项目。

### 题 2 · `projects_asked` 和 `current_question` 如何配合防止重复深挖？

**面试官问法。** 新项目分支把项目名加进 `projects_asked`，追问分支不加。为什么？如果只用 `current_question` 判断“是否已问过”会有什么问题？`current_question` 在项目阶段存的是什么结构？

**口述答案。** `projects_asked` 记录“已经开过第 1 问的项目”，用来挑下一个未深挖项目；追问分支仍属于当前项目，不应该把项目名重复加入。`current_question` 只表示“当前正在聊的项目”，切项目时会被覆盖，不能用来判断历史覆盖。项目阶段的 `current_question` 不是题库题，而是动态 dict：`content`、`project_name`、`tech_stack`。

**展开推导。**

1. 新项目：遍历 `resume_projects`，找 `name not in projects_asked` 的第一个。
2. 选中后 `projects_asked = projects_asked + [name]`，`followup_count=0`。
3. 追问：`current_q` 仍是该项目 dict，只 `followup_count+1`。
4. 下一个项目：当前项目追问满 2 次或质量 weak，`next_project` 找到第二个未问项目。
5. 全部问完：`next_project=None`，走综合题。

| 字段 | 项目阶段含义 | 何时变 |
|---|---|---|
| `current_question` | 当前项目 dict | 新项目时覆盖 |
| `projects_asked` | 已开问的项目名 | 仅新项目时追加 |
| `followup_count` | 当前项目追问次数 | 追问 +1 / 新项目 0 |

**递进追问。**

**追问 1 · 如果两个项目同名会怎样？** `projects_asked` 按名称去重，同名项目会被当成同一个，第二个永远不会被深挖；真实数据应在简历解析层保证项目名唯一，或改用项目 ID。

**追问 2 · `current_question["content"]` 为什么是“项目深挖：xxx”而不是具体问题？** 它只是内部标记/展示用；真正的第 1 问文本由 LLM 根据 `PROJECT_PROMPT["new_project"]` 生成，不会回写到 `current_question`。所以追问 Prompt 里的 `question` 是一句概括，不是上一轮的实际问句。

**常见误答。** “追问时也要把项目名加进 `projects_asked`。” 不需要，重复添加会导致长度虚高，可能提前满足“全覆盖”条件。
