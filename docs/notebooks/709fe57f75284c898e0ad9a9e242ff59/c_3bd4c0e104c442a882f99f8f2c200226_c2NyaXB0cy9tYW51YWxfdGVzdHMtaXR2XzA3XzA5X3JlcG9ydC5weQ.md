# scripts/manual_tests/itv_07_09_report.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_09_report.py`，共 44 行。它验证 `generate_report_node`：喂入一份“已完成面试”的 State（李明的 8 组问答），让 LLM 生成五维度结构化报告，并观察节点同时写回的 `report / messages / structured_output`。

需要 DeepSeek API，不需要 DB。运行：`python scripts/manual_tests/itv_07_09_report.py`；`load_env()` 在导入节点前加载 `.env.local`。

前置知识：

- 报告模型 `InterviewReport` 定义在 `backend/agents/interview/state.py`，7 个字段、五维度；
- `get_structured_llm("interview", InterviewReport)` 让模型直接输出该结构；
- 报告节点内部最多重试 3 次，全失败用硬编码兜底。

## 输入 State（L16–21）

```python
state = make_state_for_report()
print(f"对话消息数: {len(state['messages'])}  总轮数: {state['total_turn_count']}")
print(f"岗位: {state['target_position']}")
```

`make_state_for_report()`：

- 1 条 `[开始面试]` + 8 组 `(AI, Human)` = **17 条消息**；
- `total_turn_count=8`；
- `current_stage="finished"`、`stage_turn_count=2`；
- `resume_projects/resume_skills` 填充，但报告节点本身不直接读它们，只读 messages 和 `existing_summary`。

打印应为“对话消息数: 17 总轮数: 8”。

## 节点内部（后端 L1048–1142）

```python
recent_messages = [
    msg for msg in messages[-40:]
    if isinstance(msg, (HumanMessage, AIMessage))
]
conversation_text = "\n".join([
    f"{'面试官' if isinstance(m, AIMessage) else '学员'}：{_msg_text(m)}"
    for m in recent_messages
])
prompt = GENERATE_REPORT_PROMPT.format(
    position=position,
    history_summary=summary or "（无历史摘要）",
    conversation=conversation_text[:4000],
    total_turns=state.get("total_turn_count", 0))
```

执行前：完整对话、`existing_summary`（本 fixture 为 `None`）、岗位。条件命中：无分支，节点总会尝试生成。执行后：

1. 取最近 40 条、只留 Human/AI，拼成“角色：内容”；
2. 近期对话截 4000 字，历史摘要为空时填“（无历史摘要）”；
3. `structured_llm.ainvoke([SystemMessage(REPORT_SYSTEM_PROMPT), HumanMessage(prompt)])`；
4. 重试最多 3 次，`result is None` 也当失败；
5. 成功 → `report_dict = result.model_dump()`；失败 → 兜底 dict（`overall_score=60`、`dimensions=[]`）。

重试循环（L1091–1106）：

```python
for attempt in range(3):
    try:
        result = await structured_llm.ainvoke([...])
        if result is None:
            raise ValueError("structured output returned None")
        report_dict = result.model_dump()
        break
    except Exception as e:
        logger.warning("generate_report.failed", attempt=attempt, error=str(e))
```

三次都失败不会抛异常，直接进兜底。所以脚本可能“成功跑完”但打印 60 分、维度为空——这代表 LLM 结构化输出失败，不代表脚本逻辑错误。

## 打印与预期（L24–38）

```python
updates = await generate_report_node(state)
report  = updates["report"]

print("综合评分:", report.get("overall_score"), "/ 100")
for d in report.get("dimensions", []):
    print(f"  - {d['dimension']:6s} {d['score']:>3} 分  {d['comment'][:36]}")
print("核心优势:", report.get("strengths"))
print("提升方向:", report.get("improvements"))
print("建议复习:", report.get("recommended_topics"))
print("下一步  :", report.get("next_step_advice"))
```

预期（正常路径）：

- `overall_score` 是 0–100 的整数，按五维加权（技术深度 35%、表达逻辑 20%、项目经验 25%、抗压 10%、整体印象 10%）；
- `dimensions` 5 项，每项有 `dimension/score/comment/highlights/weaknesses`；
- `strengths` 2–3 条、`improvements` 2–3 条、`recommended_topics` 3–5 条、`next_step_advice` 一句。

脚本不 assert，且 `d['comment'][:36]` 要求 comment 存在；如果 LLM 输出缺字段，Pydantic 会在结构化解析阶段失败并触发重试/兜底，不会走到这里。

## 节点同时写回的三件事（L35–38）

```python
print("report           : dict，供 save_report 写入 DB")
print("messages         :", updates["messages"][0].content[:40], "...")
print("structured_output:", list(updates["structured_output"].keys()))
```

| 键 | 内容 | 消费方 |
|---|---|---|
| `report` | `InterviewReport.model_dump()` | `save_report_node` 写 DB |
| `messages` | 一条结束通知 `AIMessage`，含综合评分 | 前端/对话历史 |
| `structured_output` | `{session_id, report, total_turns}` | API 层直接读 |

`structured_output` 的 `session_id` 来自 `state["session_id"]`，fixture 的 `base_state` 已生成；`total_turns` 来自 state，不是消息条数。

结束通知的文案由节点拼：

```python
closing_message = (
    f"好的，本次模拟面试到这里就结束了，感谢你的参与！\n\n"
    f"下面是你的整体表现总结：\n\n"
    f"**综合评分：{overall_score} / 100**\n\n"
    f"详细的各维度分析和改进建议可以在面试记录中查看。")
```

## 执行前 → 条件 → 执行后

| 阶段 | 输入/条件 | 结果 |
|---|---|---|
| 格式化 | 17 条消息 | 最近 40 条 → 全部；对话文本截 4000 |
| 结构化生成 | API 正常 | `InterviewReport` → dict |
| 重试 | 第 1/2 次失败 | 继续，最多 3 次 |
| 兜底 | 3 次都失败 | 60 分、空维度、固定建议 |
| 返回 | 任意路径 | `report/messages/structured_output` |

## 面试题

### 题 1 · 报告生成为什么要重试 3 次、还要硬编码兜底？

**面试官问法。** `generate_report_node` 里 `for attempt in range(3)`，失败后还给一份 60 分的兜底报告。为什么不直接把异常抛给 API？兜底报告会不会误导用户？重试解决的是什么问题？

**口述答案。** 报告 schema 复杂（嵌套 dimensions、7 个字段、中文长文本），LLM 偶发返回无效 JSON 或 `None`，结构化解析会失败；重试能救回大部分瞬时问题。不能把异常直接抛出，因为此时面试已经结束，用户需要看到结果，500 会让整场流程失败。兜底报告是“保守但可用”的降级：60 分、明确建议复习，不伪造五维细节，避免给出假的高分。

**展开推导。**

1. `get_structured_llm` 内部依赖模型的 JSON 输出能力，长 Prompt 下失败率更高。
2. `result is None` 被显式转成异常，进入重试。
3. 第 3 次失败后 `report_dict` 仍为 `None`，走硬编码 dict。
4. 兜底 `dimensions=[]`、`overall_score=60`，前端能渲染但信息量低。
5. 日志 `generate_report.failed` 记录每次 attempt，便于监控。

| 结果 | 用户看到 | 数据质量 |
|---|---|---|
| 首次成功 | 完整五维报告 | 高 |
| 重试成功 | 完整五维报告 | 高（延迟增加） |
| 三次失败 | 60 分 + 固定建议 | 低，明确降级 |

**递进追问。**

**追问 1 · 为什么兜底分是 60 而不是 0？** 60 是“基本达标”的下限，表示流程完成但报告生成异常；0 会被误解为候选人表现极差。更严谨的做法是加 `fallback_used=True` 标记，当前兜底没设置这个字段。

**追问 2 · 重试之间要不要退避？** 当前是立即重试，瞬时限流可能三次都撞上；加指数退避/抖动能提高成功率，但会增加结束时的等待。

**常见误答。** “重试 3 次一定成功。” 不保证，三次都失败就兜底；脚本仍会正常结束。

### 题 2 · 报告为什么只取最近 40 条消息、4000 字，还要带历史摘要？

**面试官问法。** `messages[-40:]` 和 `conversation_text[:4000]` 是怎么定的？如果一场面试超过 40 条，早期表现会不会丢？`existing_summary` 在这里起什么作用？为什么还要 `total_turns`？

**口述答案。** 40 条约 20 轮，覆盖大部分有效对话；4000 字控制 Prompt 长度和成本。超出部分不是直接丢，而是靠 `existing_summary` 保留早期对话的压缩画像（薄弱点、项目信息）。`total_turns` 给模型一个“面试规模”参照，也写进 structured_output。代价是如果摘要没及时生成，早期细节会丢失。

**展开推导。**

1. `messages[-40:]` 先截断，再过滤 SystemMessage（保留 Human/AI）。
2. 每条格式化成“面试官：/学员：”，拼成多行文本。
3. `[:4000]` 是字符截断，可能从句子中间切断。
4. `summary or "（无历史摘要）"` 保证占位符非空。
5. `should_trigger_summary` 在对话达到 20 条时触发压缩，正常长面试会有摘要。

| 输入 | 作用 | 缺失后果 |
|---|---|---|
| 最近 40 条 | 近期细节 | 早期表现丢失 |
| `existing_summary` | 早期压缩 | 长面试全局视角缺失 |
| `total_turns` | 规模参照 | 模型难判断面试完整度 |

**递进追问。**

**追问 1 · 为什么按“条”不按“轮”？** 一条 Human + 一条 AI 是一轮，40 条约 20 轮；按条更直接对应消息列表长度。缺点是人机消息比例异常时轮数估算不准。

**追问 2 · 4000 字截断会破坏 JSON 吗？** 报告 Prompt 的对话是纯文本，不是 JSON；截断只影响内容完整性，不会破坏结构。真正的 JSON 风险在模型输出侧，由结构化解析和重试处理。

**常见误答。** “40 条之后的内容完全不参与报告。” 有 `existing_summary` 时早期内容以摘要形式参与；没有摘要才会丢。
