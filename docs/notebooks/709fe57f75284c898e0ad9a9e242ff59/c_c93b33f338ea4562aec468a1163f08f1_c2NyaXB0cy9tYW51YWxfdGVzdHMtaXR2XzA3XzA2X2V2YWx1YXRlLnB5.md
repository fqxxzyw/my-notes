# scripts/manual_tests/itv_07_06_evaluate.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_06_evaluate.py`，共 49 行。它验证 `evaluate_answer_node` 的三条路径：

1. 优秀回答 → Think Tool 推理 + LLM 主评估；
2. 明确不会（“不知道”）→ 快速路径，完全不调 LLM；
3. WARMUP 阶段 → 跳过评估，直接 `adequate`。

需要 DeepSeek API（`.env.local` 的 key），不需要 DB。运行：`python scripts/manual_tests/itv_07_06_evaluate.py`。

前置知识：`evaluate_answer_node` 每轮都会把 `total_turn_count` 和 `stage_turn_count` 各 +1，即使跳过评估；`last_answer_quality` 供下一节点 `generate_response` 决定追问还是换题。

## 测试驱动（L18–28）

```python
async def run(title: str, state: dict):
    cur_q = (state.get("current_question") or {}).get("content", "（无）")
    answer = state["messages"][-1].content
    print(f"\n[{title}]")
    print(f"  问题: {cur_q}")
    print(f"  学员回答: {answer[:50]}{'...' if len(answer) > 50 else ''}")
    updates = await evaluate_answer_node(state)
    print(f"  → 质量标签: {updates['last_answer_quality']}")
    print(f"  → 计数更新: total_turns={updates['total_turn_count']} "
          f"stage_turns={updates['stage_turn_count']}")
```

它**不 assert**，只打印节点返回值。判断是否通过要看：

- `last_answer_quality` 是否符合预期；
- 计数是否在原值上 +1；
- 是否有 LLM 调用/异常日志。

`state["messages"][-1].content` 假定最后一条是学员消息；三个 fixture 都满足。

## ① 优秀回答（L30–32）

`make_state_eval_excellent()` 的 State：

- `current_stage="tech_base"`、`stage_turn_count=2`、`total_turn_count=2`；
- `current_question=bank[0]`（Transformer）；
- `messages=[AIMessage(题目), HumanMessage(ANSWER_SCRIPT[1])]`。

节点路径（后端 L536–621）：

1. `total_turns=2` 且不是 warmup，不跳过；
2. 回答非空、不是“不知道/不清楚/没学过”，不走快速路径；
3. `answer_text = student_answer[:800]`；
4. 调 `EVALUATE_THINK_PROMPT`（`get_llm("qa", temperature=0)`）拿推理；
5. 把推理拼到 `EVALUATE_ANSWER_PROMPT` 末尾，再调一次 LLM；
6. 对返回文本 `.lower()` 后用 `in` 匹配：`excellent` → `EXCELLENT`，`weak` → `WEAK`，`no_answer` → `NO_ANSWER`，否则 `ADEQUATE`。

预期打印 `excellent`，计数 `total_turns=3`、`stage_turns=3`。但 LLM 可能把这段回答判成 `adequate`，脚本不会失败——这是“观察型”测试，不是断言型。

如果 Think 调用失败，只 `logger.warning`，`reasoning_trace=""`，主评估继续；如果主评估也失败，兜底 `adequate`。

## ② 明确不会（L34–35）

`make_state_eval_no_answer()`：

- `current_question=bank[2]`（自回归语言模型）；
- `messages=[AIMessage(题目), HumanMessage("不知道")]`；
- `stage_turn_count=4`、`total_turn_count=4`。

节点在 L541–550 命中快速路径：

```python
if (not student_answer.strip()
        or student_answer.strip() in ["不知道", "不清楚", "没学过"]):
    return {
        "last_answer_quality": AnswerQuality.NO_ANSWER.value,
        "total_turn_count": total_turns + 1,
        "stage_turn_count": state.get("stage_turn_count", 0) + 1,
    }
```

预期打印 `no_answer`，计数 `5 / 5`，**没有任何 LLM 请求**。这是省成本的关键路径：明确不会的回答不需要再花两次调用判断。

注意匹配是 `strip()` 后**精确等于**列表元素；“不知道。”、“我不会”不会命中，会落到 LLM 评估。

## ③ WARMUP 跳过（L37–42）

```python
warmup_state = base_state(
    current_stage="warmup", stage_turn_count=1, total_turn_count=1,
    messages=[HumanMessage(content=ANSWER_SCRIPT[0])],
)
await run("warmup 跳过", warmup_state)
```

节点 L526–534 的条件是：

```python
if (total_turns == 0
        or current_stage == InterviewStage.WARMUP.value):
    return {
        "last_answer_quality": AnswerQuality.ADEQUATE.value,
        "total_turn_count": total_turns + 1,
        "stage_turn_count": state.get("stage_turn_count", 0) + 1,
    }
```

这里 `total_turns=1`，但因为 `current_stage="warmup"` 仍然跳过，打印 `adequate`，计数 `2 / 2`。**跳过评估不等于跳过计数**：这一轮确实发生了，轮数必须增加，否则 `check_stage` 的 WARMUP 推进条件（`stage_turns >= 1`）永远不满足。

## 执行前 → 条件 → 执行后

| 路径 | 执行前 | 命中条件 | 执行后 |
|---|---|---|---|
| 优秀 | tech, 2/2, 有题目 | 非空且非“不知道” | 两次 LLM；质量标签 + 计数 3/3 |
| 不会 | tech, 4/4 | 回答 strip 后等于“不知道” | 无 LLM；`no_answer`，5/5 |
| WARMUP | warmup, 1/1 | 阶段是 warmup | 无 LLM；`adequate`，2/2 |
| 空回答 | 任意非 warmup | `not answer.strip()` | `no_answer` |
| LLM 失败 | 任意 | 异常 | `adequate`，计数照常 +1 |

## 面试题

### 题 1 · 为什么“不知道”要走快速路径？WARMUP 为什么跳过评估？

**面试官问法。** `evaluate_answer_node` 对“不知道”直接返回 `no_answer`，不调 LLM；对 WARMUP 直接返回 `adequate`。这两个优化分别省了什么？如果“不知道”也交给 LLM 会怎样？WARMUP 跳过评估会不会导致轮数不增长？

**口述答案。** “不知道”是明确的未作答，规则就能判定，没必要花两次 LLM 调用；主评估还可能把“不知道”误判成 `weak` 或 `adequate`。WARMUP 的自我介绍不是技术回答，评估没有意义，直接给中性 `adequate`。跳过评估不跳过计数：返回值里 `total_turn_count` 和 `stage_turn_count` 都 +1，否则状态机无法推进。

**展开推导。**

1. 快速路径条件：空串或 `strip()` 后精确等于“不知道/不清楚/没学过”。
2. WARMUP 条件：`total_turns == 0` 或 `current_stage == "warmup"`。
3. 两条路径都返回计数 +1，保证“轮次真实发生”。
4. 快速路径不读 `current_question`，没有题目也能工作。
5. LLM 路径要截断 800 字，控制 token；快速路径没有这个开销。

| 路径 | LLM 调用 | 质量标签 | 计数 |
|---|---|---|---|
| 快速 no_answer | 0 | `no_answer` | +1 / +1 |
| WARMUP 跳过 | 0 | `adequate` | +1 / +1 |
| 正常评估 | 2（Think + 主评估） | LLM 判定 | +1 / +1 |

**递进追问。**

**追问 1 · 为什么“不知道。”带句号就不走快速路径？** 判断是 `strip() in [...]` 精确匹配，标点不匹配。可以改成 `any(k in answer for k in ...)` 或正则，但会引入“我知道我不知道”这类误判。

**追问 2 · WARMUP 的 `adequate` 会影响后续吗？** 下一轮进入 TECH_BASE 首题路径（`stage_turns==1 and current_q is None`），不看 `last_answer_quality`；所以这个中性值不会导致错误追问。

**常见误答。** “跳过评估就不增加轮数。” 会返回 `+1` 的计数，否则 WARMUP 永远推进不了。

### 题 2 · 质量标签是怎么从 LLM 输出解析的？这套 `in` 匹配有什么风险？

**面试官问法。** 主评估要求“只输出 4 个标签之一”，代码却用 `"excellent" in quality_str` 这种方式匹配。为什么不直接 `==`？如果模型输出“不是 excellent，应该是 adequate”会怎样？评估失败为什么兜底 `adequate` 而不是 `weak`？

**口述答案。** 模型经常带标点、换行或解释，精确相等会漏，所以先 `strip().lower()` 再用 `in`。风险是子串误判：一段否定句里出现 `excellent` 就会被判成优秀。评估失败兜底 `adequate` 是保守策略：不因为一次 API 故障把学员判成弱，也不触发追问（只有 excellent 才追问）。

**展开推导。**

1. `quality_str = _msg_text(response).strip().lower()`。
2. 匹配顺序：`excellent`/“优秀” → `weak`/“较弱” → `no_answer`/“未作答” → 兜底 `adequate`。
3. `in` 对“not excellent”也会命中 `excellent`。
4. 兜底 `adequate` 让流程继续：不追问、换下一题。
5. 更稳的解析：取第一行、正则 `^(excellent|adequate|weak|no_answer)$`，或让模型输出结构化 JSON。

| 模型输出 | `in` 结果 | 期望 |
|---|---|---|
| `excellent` | excellent | excellent |
| `Excellent.` | excellent | excellent |
| `不是 excellent，是 adequate` | excellent（误判） | adequate |
| `no_answer` | no_answer | no_answer |
| 空/异常 | adequate | 兜底 |

**递进追问。**

**追问 1 · 为什么先匹配 `excellent` 再匹配 `weak`？** 标签本应互斥，顺序理论上无所谓；但子串误判时，顺序决定优先级。更根本的解法是精确解析，而不是调顺序。

**追问 2 · 兜底 `adequate` 会不会掩盖系统故障？** 会。日志里有 `evaluate_answer.failed` warning，监控应关注失败率；如果长期失败，所有回答都被当“基本及格”，追问路径永远不会触发。

**常见误答。** “LLM 按 Prompt 只输出一个词，所以 `==` 就够。” 实际模型经常带标点/解释，尤其在中文 Prompt 下；`in` 是对不稳定的妥协，但有误判代价。
