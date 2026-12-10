# scripts/manual_tests/itv_07_07_resp_warmup_tech.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_07_resp_warmup_tech.py`，共 45 行。它验证 `generate_response_node` 在 **WARMUP** 与 **TECH_BASE** 两个阶段的回应生成：

1. WARMUP 开场白；
2. TECH_BASE 首轮（评价自我介绍 + 出第一题）；
3. TECH_BASE 换题（反馈上一题 + 出下一题）。

需要 DeepSeek API，不需要 DB。运行：`python scripts/manual_tests/itv_07_07_resp_warmup_tech.py`。

前置知识：`generate_response_node` 是分派器，按 `current_stage` 调 `_respond_warmup` / `_respond_tech_base` / `_respond_project` / `_respond_closing`；最后统一追加 `AIMessage` 并计算 `should_summarize`。

## 驱动函数（L16–24）

```python
async def run(title: str, state: dict):
    print(f"\n[{title}]")
    updates = await generate_response_node(state)
    reply = updates["messages"][0].content
    print("面试官输出：")
    print("  " + reply.replace("\n", "\n  "))
    if updates.get("current_question"):
        print(f"\n  （当前题已更新为: "
              f"{updates['current_question']['content'][:40]}...）")
    return updates
```

它只打印，不 assert。`updates["messages"]` 永远是长度为 1 的 `AIMessage` 列表（节点 L681），所以 `[0]` 安全。`current_question` 只在首题/换题时出现；WARMUP 没有。

## ① WARMUP 开场白（L27–32）

```python
await run("WARMUP opening", base_state(
    current_stage="warmup", stage_turn_count=0, total_turn_count=0,
    messages=[HumanMessage(content="[开始面试]")],
))
```

`_respond_warmup`（后端 L739–751）：

- `system = _build_system_with_summary(state)`，把系统提示词和可选历史摘要拼起来；
- `prompt = WARMUP_PROMPT["opening"].format(position=...)`；
- `llm = get_llm("interview", temperature=0.7)`，开场白要自然；
- `_build_messages(system, messages, prompt, window=4)`：System + 最近 4 轮历史 + 本轮任务；
- 返回 `(文本, {})`，不更新 `current_question`。

`generate_response_node` 随后追加 `updates["messages"]` 和 `should_summarize`。这里 `messages` 只有 1 条，`should_trigger_summary`（阈值 10 轮 = 20 条）为 `False`。

打印预期：一段以“欢迎来到 AI大模型开发工程师 岗位的模拟面试”开头的开场白，邀请自我介绍。LLM 输出不保证逐字符合 Prompt，脚本不做校验。

## ② TECH_BASE 首轮（L34–35）

`make_state_tech_first()`：

- `current_stage="tech_base"`、`stage_turn_count=1`、`total_turn_count=1`；
- `current_question=None`；
- `question_bank=8 题全未问`；
- `messages=[Human("[开始面试]"), AI(欢迎语), Human(自我介绍)]`。

`_respond_tech_base`（后端 L757–823）先命中特殊路径：

```python
if stage_turns == 1 and current_q is None:
    unasked = [q for q in bank if not q.get("asked", False)]
    first_q = unasked[0]
    new_bank = [{**q, "asked": True} if q["id"] == first_q["id"] else q
                for q in bank]
    updates["question_bank"] = new_bank
    updates["current_question"] = first_q
    updates["followup_count"] = 0
    intro_text = _get_last_student_answer(messages)
    prompt = INTRO_EVAL_TECH_FIRST_PROMPT.format(
        intro=intro_text[:500], position=position,
        first_question=first_q["content"])
    llm = get_llm("interview", temperature=0.5)
```

执行前：题库 8 题、`current_question=None`。条件命中：`stage_turns==1` 且 `current_question is None`。执行后：

- `bank[0]`（Transformer）被标记 `asked=True`，其余不变；
- `current_question=bank[0]`；
- `followup_count=0`；
- 回复文本 = “评价自我介绍 + 过渡 + 第一道技术题”。

如果 `unasked` 为空，直接返回“感谢你的自我介绍！接下来我们开始技术基础环节。”，不调 LLM，也不改 State。

这一段没有 `stage_turns==1` 时插入静态过渡语：`generate_response_node` 的过渡只看 `current_stage not in (warmup, tech_base)`，TECH_BASE 的过渡由这个专门 Prompt 内部完成。

## ③ TECH_BASE 换题（L37–38）

`make_state_tech_next()`：

- `stage_turn_count=5`、`total_turn_count=5`；
- `question_bank` 里 `bank[1]`（过拟合）`asked=True`，`bank[0]` 仍未问；
- `current_question=bank[1]`；
- `last_answer_quality="adequate"`、`followup_count=0`；
- 最后一条 Human 是 `ANSWER_SCRIPT[2]`（过拟合简述）。

`_respond_tech_base` 的追问判断：

```python
should_followup = (
    current_q is not None
    and followup_count < MAX_FOLLOWUP_PER_QUESTION
    and quality == AnswerQuality.EXCELLENT.value
)
```

`quality="adequate"`，所以不追问，走“出下一题”：

```python
unasked = [q for q in bank if not q.get("asked", False)]
next_q = unasked[0]          # 这里是 bank[0]，不是 bank[2]
new_bank = [...]
updates["question_bank"] = new_bank
updates["current_question"] = next_q
updates["followup_count"] = 0
prompt = TECH_BASE_PROMPT["ask_with_feedback"].format(
    question=prev_question, answer=prev_answer,
    quality=quality, next_question=next_q["content"])
```

**fixture 细节：** 因为只把 `bank[1]` 标成已问，`unasked[0]` 是 `bank[0]`（Transformer），所以这次“换题”实际会再问一次 Transformer，而不是第三道题。脚本只观察输出，不会因此失败；但如果想验证“题目不重复”，fixture 需要把 `bank[0]` 也标成已问。这也是手工测试常见的坑：**fixture 的状态决定了代码走哪条路径，别把打印结果当成产品逻辑**。

执行后：`bank[0]` 被标记 `asked=True`，`current_question=bank[0]`，`followup_count=0`；回复文本 = 对过拟合回答的反馈 + 过渡 + Transformer 题。

## 执行前 → 条件 → 执行后

| 场景 | 输入 | 命中条件 | 输出 |
|---|---|---|---|
| WARMUP | warmup, stage=0 | 阶段 warmup | 开场白；无 current_question |
| TECH 首轮 | tech, stage=1, current=None | `stage_turns==1 and current is None` | 标记首题、评价介绍、出题 |
| TECH 换题 | tech, stage=5, quality=adequate | 不满足追问 | 标记下一题、反馈、出题 |
| TECH 追问 | tech, quality=excellent, followup<2 | 三条件全真 | `followup_count+1`，不换题 |

## 面试题

### 题 1 · TECH_BASE 什么时候追问、什么时候换题？追问上限为什么是 2？

**面试官问法。** `_respond_tech_base` 里 `should_followup` 有三个条件：`current_q` 非空、`followup_count < 2`、`quality == excellent`。为什么只有优秀才追问？`adequate` 为什么不追？追问上限 2 是怎么定的？

**口述答案。** 追问的目的是深挖已经答得好的点，看候选人是否真理解；回答只是“基本及格”时继续追问，大概率答不出，体验差且浪费时间。`weak/no_answer` 更不该追。上限 2 防止在一道题上无限纠缠，保证技术环节能覆盖足够多的题。追问不标记新题，只增加 `followup_count`。

**展开推导。**

1. `current_q is None` 说明还没出题，走首题路径，不是追问。
2. `followup_count` 在换题/首题时重置为 0，追问时 +1。
3. `MAX_FOLLOWUP_PER_QUESTION=2`（后端 L36）。
4. 追问 Prompt 用 `TECH_BASE_PROMPT["followup"]`，带上一题、回答、质量、技术栈。
5. 达到 2 次后即使仍优秀也换题，避免“逮着一题问到底”。

| 质量 | 追问 | 原因 |
|---|---|---|
| excellent | 是（<2 次） | 有深挖价值 |
| adequate | 否 | 先补覆盖面 |
| weak | 否 | 容易挫败 |
| no_answer | 否 | 先换题 |

**递进追问。**

**追问 1 · 追问次数存在哪里？** `state["followup_count"]`，由 `_respond_tech_base` 返回、LangGraph 合并；换题/首题时显式置 0。

**追问 2 · 如果 LLM 把优秀回答误判成 adequate 会怎样？** 不追问，直接换题，少了一次深挖机会；这是可接受的降级，比误追问一个不会的人好。

**常见误答。** “只要当前题存在就追问。” 还要看质量和次数，否则每道题都会无限追问。

### 题 2 · 阶段过渡语为什么有的用静态文案、有的用 Prompt？

**面试官问法。** `STAGE_TRANSITION_PROMPTS` 里只有 `project` 和 `closing` 两条静态文案，WARMUP/TECH_BASE 没有。为什么 PROJECT/CLOSING 要拼过渡语，TECH_BASE 不用？`stage_turns==1` 这个条件在真实多轮里只会命中一次吗？

**口述答案。** PROJECT 和 CLOSING 是“换场景”，需要一句承上启下的话，静态文案足够、还省一次 LLM 生成；TECH_BASE 的首轮要同时评价自我介绍和出第一题，必须调 LLM，所以用 `INTRO_EVAL_TECH_FIRST_PROMPT` 一次完成，不需要额外过渡。`stage_turns` 每轮由 `evaluate_answer` +1，刚切换阶段时是 0，评估后变 1，所以 `==1` 只在进入新阶段的第一轮命中一次。

**展开推导。**

1. `check_stage` 推进时把 `stage_turn_count` 重置为 0。
2. 同一轮 `evaluate_answer` 把它 +1 → 1。
3. `generate_response` 看到 `stage_turns==1` 且阶段是 project/closing → 取过渡语。
4. 下一轮 `evaluate_answer` 变成 2，不再拼。
5. WARMUP 的 `stage_turns` 可能是 0（首轮创建）或 1，都被排除；TECH_BASE 也排除，因为它有自己的过渡 Prompt。

| 阶段 | 过渡方式 | 触发 |
|---|---|---|
| warmup | 无 | — |
| tech_base | `INTRO_EVAL_TECH_FIRST_PROMPT` 内部 | `stage_turns==1 and current is None` |
| project | 静态 `"project"` | `stage_turns==1` |
| closing | 静态 `"closing"` | `stage_turns==1` |

**递进追问。**

**追问 1 · 直接调用 `generate_response_node` 且每次都传 `stage_turns=1` 会怎样？** 每次都会拼过渡语，出现重复开场；真实图里计数会递增，不会重复。手工测试要注意 fixture 是否符合真实时序。

**追问 2 · 为什么静态过渡语不调 LLM？** 文案固定、无需个性化，调 LLM 增加延迟和不确定性；缺点是长期看措辞单一。

**常见误答。** “所有阶段切换都会拼 `STAGE_TRANSITION_PROMPTS`。” 只有 project/closing，且只在切换后的第一轮。
