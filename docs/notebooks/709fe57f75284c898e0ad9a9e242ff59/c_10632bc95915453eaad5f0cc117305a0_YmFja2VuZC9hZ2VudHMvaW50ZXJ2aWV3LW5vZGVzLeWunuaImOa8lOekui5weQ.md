# backend/agents/interview/nodes-实战演示.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/interview/nodes-实战演示.py`，共 1196 行。文件名带“实战演示”，但它的第一行注释写的却是：

```python
# backend/agents/interview/nodes.py
```

这说明它是一份**教学/演示版的节点实现**，而不是正式运行入口。判断依据如下：

1. `backend/agents/interview/graph.py` L7–L15 导入的是 `backend.agents.interview.nodes` 里的 7 个节点，不是本文件；
2. 全项目搜索 `nodes-实战演示`，除了 `youmd/README.md` 的待补清单外，没有任何 Python 代码引用它；
3. 本文件没有 `if __name__ == "__main__"`，不是可直接运行的脚本；
4. 文件内定义了与正式 `nodes.py` 同名的 7 个节点，但不能和 `nodes.py` 同时被同一个图导入（同名函数、不同实现）。

因此正确的理解是：**它是一份可对照阅读的“同题异构”实现**，用来展示阶段状态机、Prompt 调用、数据库落库可以怎么写；当前链路不会执行它。不要把它当成运行入口，也不要在没有对照 `graph.py`/`nodes.py` 的情况下假设它的行为就是线上行为。

前置知识：正式 `nodes.py` 的 7 个节点、`InterviewState` 的 22 个字段、`check_stage` 的阶段推进、`generate_report` 的 `InterviewReport`/`ReportWrapper` 两种结构化输出。两份实现的外部 LLM/DB 行为均未实测；下面的差异按代码对照推导，实际表现取决于模型与数据库服务。

## 与正式 nodes.py 的整体关系

| 维度 | 正式 `nodes.py` | 实战演示版 |
|---|---|---|
| 行数 | 1261 | 1196 |
| 顶层注释 | 分节编号（7-4 等） | 模块 docstring |
| 节点名 | 7 个同名节点 | 7 个同名节点 |
| 图入口 | `graph.py` 导入 | 无引用 |
| 代码风格 | 分派 + `_respond_*` 子函数 | 单函数内 early return |
| LLM 调用 | `ainvoke` | `_call_interview_llm` 用 `astream` |
| 报告 Schema | `InterviewReport` | `ReportWrapper` |
| 数据库 | UPDATE/UPSERT | UPSERT + `gen_random_uuid()` |
| 状态初始化 | `load_context` 四路并发 | `load_context` 顺序查询 |

两份代码共享同一套 State 和 Prompt 常量，所以字段名、阶段名、质量标签基本一致；差异集中在“怎么取数、怎么降级、怎么落库”。

## 逐节点差异

### 1. `_generate_questions_by_llm`（L56–L126）

正式版：

```python
async def _generate_questions_by_llm(target_position: str, count: int = 8) -> list:
    llm = get_llm("interview", temperature=0.3)
    ...
    "id": f"llm_{i}"
    "tags": q.get("tags", [target_position])
```

演示版：

```python
async def _generate_questions_by_llm(position: str, count: int = 5) -> list[dict]:
    llm = get_llm("interview", temperature=0.7)
    ...
    "id": f"q{idx}"
    "tags": q.get("tags", [])
```

差异：

| 项 | 正式 | 演示 |
|---|---|---|
| 参数名 | `target_position` | `position` |
| 默认题数 | 8 | 5 |
| 温度 | 0.3 | 0.7 |
| SystemMessage | 只传 HumanMessage | 传 System + Human |
| 代码围栏解析 | 按三反引号围栏切，找 `[` 开头段 | 只处理“以三反引号开头”，去掉首末行 |
| ID | `llm_0`... | `q1`... |
| content 校验 | 跳过空 content | 不校验，`q.get("content","")` |
| tags 默认 | `[target_position]` | `[]` |

演示版的“去围栏”只适用于“首行是三反引号 + json、末行是三反引号”的标准格式；如果模型在 JSON 前后写了解释文字，去掉首末行仍可能 `json.loads` 失败，异常被捕获后返回 `[]`。正式版的“找 `[` 开头段”更宽松。

### 2. `load_context_node`（L147–L318）

正式版（`nodes.py` L137–L338）：

- 检查 `student_id`/`session_id`；
- 首轮用 `asyncio.gather` 并发四路：简历、DB 题库、LLM 出题、摘要；
- LLM 题 + DB 题合并；
- 非首轮只刷新摘要。

演示版：

- 先读 `resume_review_id`、`total_turn_count`；
- 首轮**顺序**读简历（`SELECT structured_data, status ... WHERE id = :review_id AND student_id = :student_id`），要求 `status == "done"`，并从简历里覆盖 `target_position`；
- 首轮只调用 `_generate_questions_by_llm(position, count=5)`，**不查 `interview_questions` 表**；
- 非首轮只有在 `existing_summary` 为空时才查 `interview_sessions`，且按 `session_id + student_id` 查，不是 `thread_id`；
- 返回所有 9 个字段（`resume_projects`/`resume_skills`/`target_position`/`existing_summary`/`question_bank`/`current_stage`/`stage_turn_count`/`followup_count`/`projects_asked`），而不是只返回需要更新的字段。

```python
# 演示版 L308–L318
return {
    "resume_projects": resume_projects,
    "resume_skills": resume_skills,
    "target_position": target_position,
    "existing_summary": existing_summary,
    "question_bank": question_bank,
    "current_stage": current_stage,
    "stage_turn_count": stage_turn_count,
    "followup_count": followup_count,
    "projects_asked": projects_asked,
}
```

差异影响：

| 场景 | 正式 | 演示 |
|---|---|---|
| 简历归属 | SQL 只按 id，未校验学生 | SQL 带 `student_id`，校验归属 |
| 简历状态 | 不检查 `status` | 必须 `done` |
| 岗位来源 | 只用 initial_state | 简历里的 `target_position` 优先 |
| 题库 | LLM + DB 混合 | 只有 LLM 题 |
| 摘要查询 | 每轮按 thread_id | 非首轮且无摘要时按 session_id |
| 并发 | `gather` 四路 | 顺序查询 |

演示版更“安全”（校验归属/状态），但题库来源更单一；正式版更快，但简历查询缺少归属校验。两者都不能直接替换对方，因为 `graph.py` 依赖正式版的字段初始化行为。

### 3. 阶段状态机（L321–L522）

演示版把阶段机抽成三个常量：

```python
_STAGE_ORDER = {
    "warmup": "tech_base",
    "tech_base": "project",
    "project": "closing",
    "closing": "finished",
    "finished": "finished",
}
_STAGE_MIN_TURNS = {"warmup":1, "tech_base":6, "project":2, "closing":2}
_END_INTERVIEW_KEYWORDS = ["结束面试", "没有问题了", "没其他问题", "面试就到这里"]
```

正式版对应的是：

```python
STAGE_MIN_TURNS = {...}
STAGE_MAX_TURNS = {...}
def _next_stage(current): order = [...]
```

差异：

| 项 | 正式 | 演示 |
|---|---|---|
| 下一阶段 | `_next_stage` 列表 + index | `_STAGE_ORDER` dict |
| 未知阶段 | 兜底 `closing` | 兜底 `finished` |
| 结束关键词 | `结束面试/不想继续/面试结束/结束吧/到此为止` | `结束面试/没有问题了/没其他问题/面试就到这里` |
| TECH_BASE 推进 | 已问 8 道（或题库更少则全部） | 至少 6 轮且题库全部问完 |
| CLOSING | `check_stage` 里单独处理 | `_check_advance_condition` 里处理 |
| 返回值 | 推进时只返回变化字段，否则 `{}` | 每轮都返回 `current_stage/stage_turn_count/total_turn_count` |
| 强制结束 | `total >= max-2` 或关键词 | 先 `total >= max`，再 `total >= max-2`，再关键词 |

演示版 `_check_advance_condition`（L366–L417）：

```python
if stage == "tech_base":
    question_bank = state.get("question_bank", [])
    all_asked = (
        len(question_bank) > 0
        and all(q.get("asked", False) for q in question_bank)
    )
    return stage_turn_count >= min_turns and all_asked
```

这和正式版“问满 8 道即可”不同：演示版要求**题库全部问完**。如果 LLM 生成了 20 道题，演示版会一直问到 20 道（或阶段上限），正式版问 8 道就推进。这是两份代码在“面试长度”上的最大行为差异。

演示版 `check_stage_node` 每轮都返回三个字段，即使没有变化；正式版不推进时返回 `{}`。对 LangGraph 来说两者都能合并，但演示版会“重写”字段，可能影响基于 `updated_at`/变更检测的逻辑。

### 4. `evaluate_answer_node`（L561–L657）

差异：

| 项 | 正式 | 演示 |
|---|---|---|
| 跳过条件 | `total_turns==0` 或 WARMUP | 仅 WARMUP |
| 未作答判断 | 空串或精确等于三个词 | `_is_no_answer`：空/长度<4/包含六个关键词 |
| Think + 主评估异常 | 分开 try：Think 失败继续主评估 | 一个 try：Think 失败直接跳到 `adequate` |
| 使用的模型 | `"qa"` | `"interview"` |
| 标签解析 | `in` 子串匹配 | 严格白名单 `raw_label in [...]`，否则 `adequate` |
| `followup_count` | 不更新 | `excellent` 时 +1，否则清零 |

演示版 L647–L656：

```python
new_followup = followup_count + 1 if quality == "excellent" else 0
return {
    "last_answer_quality": quality,
    "total_turn_count": total_turn_count + 1,
    "stage_turn_count": stage_turn_count + 1,
    "followup_count": new_followup,
}
```

正式版的 `followup_count` 由 `generate_response` 的 `_respond_*` 更新：追问时 +1，换题/新项目时清零。演示版在评估节点就更新，`generate_response` 的追问分支不再改计数。两种设计都能工作，但状态变更的责任人不同：

- 正式版：评估只给标签，回应节点决定是否追问并计数；
- 演示版：评估根据标签预先计数，回应节点只读 `followup_count` 决定是否追问。

如果把演示版换进正式图，`generate_response_node` 的追问分支仍会读 `followup_count`，但不会再次 +1，可能出现“追问次数增长变慢/变快”的差异，需要逐分支核对。

### 5. `generate_response_node`（L719–L963）

正式版是“分派 + 四个 `_respond_*` 子函数”，演示版是一个大函数内 early return。差异：

| 项 | 正式 | 演示 |
|---|---|---|
| 结构 | `_respond_warmup/_tech_base/_project/_closing` | 单函数四个 `if` 块 |
| LLM 调用 | `get_llm(...).ainvoke` | `_call_interview_llm` 用 `astream` 拼完整文本 |
| LLM 失败 | 未捕获，图上抛 | 每个分支都有 `reply is None` 的静态兜底 |
| 过渡语 | `transition_prefix` 拼在 PROJECT/CLOSING 首轮 | 无统一前缀；CLOSING 直接发 `opening` |
| 消息构建 | `_build_messages`：System + 窗口历史 + 任务 Prompt | 没有 `_build_messages`；`_call_interview_llm` 只传 System + 单条 Human |
| `should_summarize` | 节点末尾计算并返回 | 不计算；`save_memory` 自己判断 |
| 题库为空 | 返回过渡语，不设 current_question | 用兜底题 `q_fallback`（“请介绍一下你最熟悉的技术栈”） |
| 项目追问质量 | 正式门槛 excellent/adequate | 没有质量门槛，只要 `current_question` 存在就追问 |

演示版的 `_call_interview_llm`（L672–L707）：

```python
llm = get_llm("interview", temperature=temperature)
messages = [SystemMessage(content=SYSTEM_PROMPT), HumanMessage(content=prompt)]
chunks = []
async for chunk in llm.astream(messages):
    if hasattr(chunk, "content") and chunk.content:
        chunks.append(str(chunk.content))
return "".join(chunks).strip()
```

它用 `astream` 的目的是让 LangGraph 的 `astream_events` 能捕获 `on_chat_model_stream`，从而支持 SSE 逐字推送（正式 `v1/interview.py` L580–L610 只转发 `generate_response` 节点的 token）。正式版用 `ainvoke`，SSE 接口只能收到节点完成后的完整消息，不能逐 token；如果要用演示版替换正式版，SSE 行为会从“逐字”变成“整段”。

但演示版没有把历史消息放进 `_call_interview_llm`，只传 System + 当前 Prompt；正式版 `_build_messages` 会带最近 4/8/10 条历史。演示版的上下文更短，长对话中面试官可能“忘掉”前文，除非 Prompt 自己包含摘要。

### 6. `generate_report_node`（L973–L1059）

| 项 | 正式 | 演示 |
|---|---|---|
| Schema | `InterviewReport` | `ReportWrapper` |
| 取值 | `result.model_dump()` | `result.report.model_dump()` |
| 重试 | 3 次，无 sleep | 1 次 |
| 对话范围 | 最近 40 条 Human/AI | 全部 Human/AI |
| 对话截断 | 4000 字 | 6000 字 |
| 兜底报告 | `dimensions=[]`, `overall_score=60` | 五个维度各 60，`overall_score=60` |
| 结束消息 | 文本 + 分数 | 带“报告已生成”的展示消息（含 emoji） |
| `structured_output` | 含 `session_id`/`report`/`total_turns` | 含 `report`/`target_position`/`total_turns` |

演示版的 Prompt 输出结构是直接报告对象，但绑定 `ReportWrapper` 后模型需要输出 `{"report": {...}}`；Prompt 里没有外层 `report`。这可能导致结构化解析失败，然后走兜底报告。正式版绑定 `InterviewReport`，和 Prompt 一致，风险更低。

### 7. `save_report_node`（L1068–L1117）

正式版：

```sql
UPDATE interview_sessions
SET report=..., overall_score=..., status='finished', finished_at=NOW(), updated_at=NOW()
WHERE thread_id=:thread_id
```

演示版：

```sql
INSERT INTO interview_sessions
    (id, tenant_id, student_id, session_id, thread_id,
     target_position, report, overall_score, status, finished_at)
VALUES
    (gen_random_uuid(), :tenant_id, CAST(:student_id AS UUID), :session_id, :thread_id,
     :target_position, CAST(:report AS JSONB), :overall_score, 'finished', NOW())
ON CONFLICT (thread_id) DO UPDATE SET
    report=EXCLUDED.report, overall_score=EXCLUDED.overall_score,
    status='finished', finished_at=NOW()
```

差异：

- 正式版只 UPDATE，依赖 `POST /sessions` 已插入行；演示版 UPSERT，行不存在也能创建。
- 正式版不检查 `rowcount`；演示版靠 `ON CONFLICT` 保证幂等。
- 演示版显式 `CAST(:student_id AS UUID)`/`CAST(:report AS JSONB)`，对驱动类型更敏感；正式版交给列类型隐式转换。
- 两者都捕获异常不抛，失败时图继续。

演示版更“自包含”，适合单独演示；正式版更依赖 API 的初始化记录。

### 8. `save_memory_node`（L1128–L1195）

| 项 | 正式 | 演示 |
|---|---|---|
| 压缩条件 | 只 `should_summarize` | `should_summarize` 或 `should_trigger_summary(messages, threshold=10)` |
| 压缩结果 | 只写库，不返回 State | 写回 `existing_summary`/`should_summarize=False` |
| UPSERT | 冲突只更新 `summary` | 冲突更新 `summary`/`target_position` |
| 返回 | `{}` | `{"existing_summary":..., "should_summarize": False}` |
| 主键 | `uuid.uuid4()` | `gen_random_uuid()` |
| 类型转换 | 依赖列类型 | 显式 `CAST` |

演示版在节点内更新 State，下一轮可以直接用新摘要；正式版把新摘要只写库，下一轮 `load_context` 再从 DB 读回来。两条路径最终都能让 `existing_summary` 更新，但正式版多一次 DB 读。

## 如果把它当“可替换实现”会怎样？

从函数名和签名看，演示版的 7 个节点与正式版兼容：都是 `async def node(state) -> dict`，字段名也基本一致。`graph.py` 如果改成：

```python
from backend.agents.interview.nodes_实战演示 import (...)
```

理论上能编译并运行，但会有以下行为变化：

1. **题库来源**：只剩 LLM 题，没有 DB `interview_questions`；
2. **阶段长度**：TECH_BASE 要求题库全部问完，可能比正式版长很多；
3. **追问计数**：评估节点负责计数，回应节点不计数，追问节奏变化；
4. **SSE**：演示版用 `astream`，能逐 token；正式版 `ainvoke` 不能；
5. **报告 Schema**：`ReportWrapper` 与 Prompt 可能错位，增加兜底概率；
6. **摘要**：演示版在 `save_memory` 内也会触发压缩，可能比正式版更频繁；
7. **数据库**：UPSERT 需要 `gen_random_uuid()`（PostgreSQL 扩展）和 `CAST`，对测试库有额外要求。

因此它是“教学对照”，不是“可无缝替换的备用实现”。如果需要合并两者的优点，应该逐节点移植并补测试，而不是整体替换。

## 面试题

### 题 1 · 为什么说 `nodes-实战演示.py` 不是运行入口？如果直接运行它会怎样？

**面试官问法。** 这个文件定义了 7 个节点，名字和正式 `nodes.py` 一样。`graph.py` 导入的是哪个模块？直接 `python nodes-实战演示.py` 会发生什么？它有没有 `if __name__ == "__main__"`？如果把它改名覆盖 `nodes.py`，图能跑吗？

**口述答案。** `graph.py` L7–L15 导入的是 `backend.agents.interview.nodes`，不是演示文件；全项目没有代码引用演示文件。直接运行它只会定义函数和常量，然后进程结束，因为没有 `__main__` 入口。改名覆盖 `nodes.py` 后图能编译，因为 7 个节点名和签名都在，但行为会变（题库来源、阶段长度、追问计数、报告 Schema 等），不能假设和正式版等价。

**展开推导。**

1. `graph.py` 的 import 是 `from backend.agents.interview.nodes import ...`。
2. Python 模块名由文件路径决定，`nodes-实战演示.py` 的模块名不是 `nodes`，不会被这条 import 命中。
3. 文件没有 `if __name__ == "__main__":`，直接执行不会调用任何节点。
4. 7 个 `async def` 只是定义，不会自动执行；没有事件循环。
5. 改名覆盖后，`graph.py` 能找到同名函数；但 `_generate_questions_by_llm` 默认题数、`check_stage` 推进条件、`save_report` SQL 都不同。

| 操作 | 结果 |
|---|---|
| `python nodes-实战演示.py` | 定义完即退出，无输出 |
| `graph.py` 原样导入 | 用正式 `nodes.py` |
| 改名覆盖 `nodes.py` | 能编译，行为改变 |
| 同时导入两个模块 | 函数名冲突，需显式别名 |

**递进追问。**

**追问 1 · 为什么文件第一行写 `# backend/agents/interview/nodes.py`？** 说明它是从正式文件复制/改写出来的教学版本，注释没有跟着文件名改；这也提醒读者不要把它当成独立模块。

**追问 2 · 怎么在测试里安全地对比两份实现？** 用 `importlib` 按文件路径加载演示模块并起别名，分别构建图/调用节点，断言相同输入下的阶段/字段差异；不要直接覆盖 `sys.modules["backend.agents.interview.nodes"]`，会影响正式图。

**常见误答。** “文件名带‘实战演示’就是入口脚本。” 入口脚本需要 `__main__` 或框架注册；这个文件两者都没有。

### 题 2 · 正式版和演示版的 TECH_BASE 阶段，哪个会问更多题？

**面试官问法。** 正式版 `_check_advance_condition` 要求 `asked_count >= min(8, len(bank))`；演示版要求 `len(bank)>0 and all(q["asked"])`。如果 LLM 生成 20 道题、DB 没有题，两份实现分别问几题才进入 PROJECT？如果题库为空呢？

**口述答案。** 正式版问满 8 道且 `stage_turns>=6` 就推进；演示版要求 20 道全部问完（且 `stage_turns>=6`），所以会问 20 道。题库为空时，正式版 `min(8,0)=0`，6 轮后推进；演示版 `all_asked` 要求 `len(bank)>0`，空题库永远不满足，只能靠 `STAGE_MAX_TURNS` 强制推进（演示版没有 `STAGE_MAX_TURNS`，只有 `max_turns=40` 的总兜底）。

**展开推导。**

1. 正式版 L451–L457：
   ```python
   bank = state.get("question_bank", [])
   asked_count = sum(1 for q in bank if q.get("asked", False))
   return asked_count >= min(8, len(bank))
   ```
2. 演示版 L390–L399：
   ```python
   all_asked = (len(question_bank) > 0 and all(q.get("asked", False) for q in question_bank))
   return stage_turn_count >= min_turns and all_asked
   ```
3. 20 道：正式 8 道推进；演示 20 道推进。
4. 空题库：正式 0>=0 真；演示 `len>0` 假，永远不推进。
5. 演示版没有阶段上限，只有 `check_stage` 的 `total_turn_count >= max_turns - 2` 总兜底；空题库会一直停留在 TECH_BASE，直到总轮数逼近 40。

| 题库 | 正式推进题数 | 演示推进题数 |
|---|---|---|
| 0 | 0（6 轮后） | 永不（直到总轮数兜底） |
| 5 | 5 | 5 |
| 8 | 8 | 8 |
| 20 | 8 | 20 |

**递进追问。**

**追问 1 · 哪个设计更合理？** 正式版用“最少 8 题”控制面试长度，适合固定时长；演示版用“题库全部问完”保证覆盖，适合题库很小且精心设计的场景。题库由 LLM 动态生成时，题数不稳定，正式版的固定下限更可控。

**追问 2 · 演示版空题库为什么不会崩？** `_respond_tech_base` 在题库为空时会用兜底题 `q_fallback`（L776–L777），所以不会没有题问；但 `check_stage` 的 `all_asked` 只看 `question_bank`，兜底题不在 bank 里，阶段仍不会因内容条件推进。

**常见误答。** “两份代码都是问 8 题。” 演示版是“全部问完”，题数由题库大小决定。

### 题 3 · 演示版 `evaluate_answer` 更新 `followup_count`，正式版不更新，会怎样影响追问？

**面试官问法。** 正式版 `evaluate_answer_node` 只返回质量标签和计数，不碰 `followup_count`；演示版在 `excellent` 时 `followup_count+1`，否则清零。两份实现的 `generate_response` 追问分支分别怎么读/写这个字段？如果只替换 `evaluate_answer_node`，追问次数会怎样变化？

**口述答案。** 正式版由 `_respond_tech_base`/`_respond_project` 在追问时 `followup_count+1`、换题/新项目时清零；评估节点只给标签。演示版评估节点先按质量计数，回应节点的追问分支只读不写（新题分支清零）。如果只把正式版的 `evaluate_answer` 换成演示版，回应节点仍会在追问时再 +1，导致同一轮计数被加两次，追问上限更快到达；反之只换回应节点，评估不再预计数，追问可能变慢。

**展开推导。**

1. 正式版 `evaluate_answer` 返回 L616–L621，没有 `followup_count`。
2. 正式版 `_respond_tech_base` 追问路径 L846–L847：`updates["followup_count"] = followup_count + 1`。
3. 正式版换题路径 L865–L867：`updates["followup_count"] = 0`。
4. 演示版 `evaluate_answer` L650：`new_followup = followup_count + 1 if quality == "excellent" else 0`。
5. 演示版 `generate_response` 的追问分支（L802–L820）返回 `current_question`，不返回 `followup_count`；换题分支 L854 返回 0。
6. 混用时计数责任重叠或缺失，追问次数与质量门槛的配合会偏移。

| 组合 | 评估计数 | 回应计数 | 结果 |
|---|---|---|---|
| 正式 + 正式 | 否 | 是 | 正常 |
| 演示 + 演示 | 是 | 否（追问）/是（换题清零） | 正常 |
| 演示评估 + 正式回应 | 是 | 是 | 可能双倍增长 |
| 正式评估 + 演示回应 | 否 | 否（追问） | 追问次数不增长，可能超过上限 |

**递进追问。**

**追问 1 · 为什么正式版把计数放在回应节点？** 因为“是否追问”是回应节点的决策：只有它知道这一轮是追问还是换题。评估节点只判断质量，不应该假设下一步一定追问。

**追问 2 · 演示版为什么放在评估节点？** 简化回应节点：回应节点只读 `followup_count` 判断是否还能追问，不再维护计数。代价是评估节点要理解追问策略，职责变重。

**常见误答。** “两个字段同名，替换实现不会影响计数。” 同名字段的状态变更责任不同，混用会改变行为。
