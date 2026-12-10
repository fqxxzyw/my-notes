# scripts/manual_tests/itv_07_05_check_stage.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_05_check_stage.py`，共 109 行。它验证面试状态机的“纯逻辑”部分：

- `_next_stage`：阶段顺序推进；
- `check_stage_node`：强制结束、阶段推进、停留三种决策；
- `_check_advance_condition`：各阶段的“内容条件”。

**纯离线**，不调 LLM、不读 DB。所有输入都是 `base_state(...)` 构造的 State 快照，输出通过打印观察；只有 `_next_stage` 段有 `assert`。

前置知识：`check_stage` 在每轮图里紧跟 `load_context` 执行，返回的 dict 会合并进 State；返回 `{}` 表示“不改任何字段”。阶段顺序是 `warmup → tech_base → project → closing → finished`。

## ① `_next_stage`（L17–24）

```python
chain = ["warmup", "tech_base", "project", "closing", "finished"]
for cur in chain:
    print(f"  {cur:10s} → {_next_stage(cur)}")
assert _next_stage("warmup") == "tech_base"
assert _next_stage("closing") == "finished"
assert _next_stage("finished") == "finished"   # 终态保持
```

实现（后端 L473–491）：在固定 `order` 里找下标，`idx+1` 存在就返回下一个，否则返回 `finished`；`current` 不在表里时 `except ValueError` 兜底到 `closing`。

执行前：无。执行后：前三个断言必须通过，否则脚本停在 `AssertionError`。这一段的失败含义很直接——阶段顺序或终态语义被改了。

## ② `check_stage_node` 七个场景（L37–85）

`run_case` 打印输入与决策：

```python
async def run_case(title: str, state: dict):
    result = await check_stage_node(state)
    decision = result.get("current_stage", "（停留，返回 {}）")
    print(f"  输入: stage={state['current_stage']} "
          f"stage_turns={state['stage_turn_count']} "
          f"total_turns={state['total_turn_count']}")
    print(f"  决策: {decision}")
    return result
```

`check_stage_node` 的决策顺序（后端 L365–437）非常关键：

1. 已经是 `finished` → 返回 `{}`；
2. 取最后一条 Human 消息，命中结束关键词，或 `total_turns >= max_turns - 2` → 返回 `{"current_stage": "finished"}`；
3. 当前是 `closing` 且 `stage_turns >= 2` → 返回 `finished`；
4. 普通阶段：`stage_turns >= stage_max` 直接推进；`stage_turns >= stage_min` 再看 `_check_advance_condition`；
5. 都不满足 → `{}`。

七个场景的输入与预期：

| # | 场景 | 输入 | 命中条件 | 预期决策 |
|---|---|---|---|---|
| 1 | WARMUP 自我介绍完 | warmup, stage=1, total=1 | min=1 且 WARMUP 恒 True | `tech_base` |
| 2 | TECH 轮数不够 | tech_base, stage=3, total=4 | 3 < min 6 | `{}`（停留） |
| 3 | TECH 题问满 | tech_base, stage=6, total=7, 8 题全 asked | min 6 + asked≥8 | `project` |
| 4 | PROJECT 全覆盖 | project, stage=2, total=11, 2 项目都已问 | min 2 + 全覆盖 | `closing` |
| 5 | CLOSING 满 2 轮 | closing, stage=2, total=14 | closing 分支 | `finished` |
| 6 | 关键词强制结束 | tech_base, stage=3, total=5，消息含“结束面试” | 关键词 | `finished` |
| 7 | 逼近上限 | project, stage=5, total=39, max=40 | 39 ≥ 38 | `finished` |

几个容易忽略的点：

- 场景 1 的 `messages` 是一条 Human 自我介绍；WARMUP 的 `_check_advance_condition` 直接 `return True`，不看内容。
- 场景 2 虽然 `total=4`，但 `stage_turns=3 < 6`，连 `_check_advance_condition` 都不会调用。
- 场景 3 的 `bank_all_asked` 是 8 道全 `asked=True`；`asked_count >= min(8, len(bank))` 为真。
- 场景 5 的 closing 分支在普通阶段判断之前，所以不需要看 `stage_min`；`stage_turns=2` 直接结束。
- 场景 6 的强制结束在 closing 分支之前，所以任何阶段都能被关键词打断，跳过剩余流程。
- 场景 7 的阈值是 `max_turns - 2`，不是 `max_turns`；给最后两轮留缓冲。

推进时返回的字段（后端 L430–435）：

```python
{
    "current_stage": next_stage,
    "stage_turn_count": 0,
    "followup_count": 0,
    "current_question": None,
}
```

**强制结束只返回 `current_stage`**（L399），不重置计数、不清 `current_question`。因为接下来直接走报告路径，这些字段不再参与。

## ③ `_check_advance_condition`（L88–98）

```python
print("WARMUP →", _check_advance_condition("warmup", base_state(), ""))
bank = [{**q, "asked": i < 8} for i, q in enumerate(sample_question_bank())]
print("TECH_BASE（已问8题）→",
      _check_advance_condition("tech_base", base_state(question_bank=bank), ""))
st = base_state(resume_projects=[{"name": "A"}], projects_asked=["A"])
print("PROJECT（项目全覆盖）→", _check_advance_condition("project", st, ""))
```

三个输出都应为 `True`：

- WARMUP 恒 `True`；
- TECH_BASE：8 题全 asked，`asked_count >= min(8, 8)`；
- PROJECT：1 个项目、1 个已问，`len(projects_asked) >= len(projects)`。

`_check_advance_condition` 只负责“内容条件”，轮数条件由 `check_stage_node` 先判断；它不处理 CLOSING/FINISHED，其他阶段返回 `False`。

## 执行前 → 条件 → 执行后

| 测试 | 输入 | 判定 | 输出 |
|---|---|---|---|
| `_next_stage` | 5 个阶段字符串 | 表内/终态 | 下一阶段；3 个 assert |
| 七场景 | 构造 State | 强制结束 → closing → 普通阶段 | 新阶段或 `{}` |
| 内容条件 | stage + bank/projects | 恒真 / 问满 / 全覆盖 | True |

脚本没有对 `check_stage_node` 的结果做 `assert`，只打印。看日志时要区分“决策为空”是 `{}`（停留）还是“返回的 dict 没有 `current_stage`”；`run_case` 用 `result.get("current_stage", "（停留，返回 {}）")` 把后者显示成提示文案。

## 面试题

### 题 1 · `check_stage` 的判断顺序为什么不能换？强制结束为什么要放在最前面？

**面试官问法。** `check_stage_node` 先判 `finished`，再判强制结束，再判 CLOSING，最后才判普通阶段。如果把 CLOSING 放到强制结束前面会怎样？如果先判“轮数够就推进”，会漏掉什么？关键词检测取的是哪条消息？

**口述答案。** 顺序体现优先级：已经结束的不能再改；用户说“结束面试”或轮数逼近上限时，必须无条件结束，不能被“再问一轮”覆盖；CLOSING 是终止阶段，满 2 轮就结束，不再走普通推进；普通阶段才看 min/max 和内容条件。关键词检测用 `_get_last_student_answer` 从后往前找最后一条 `HumanMessage`，只认学员最新一句。

**展开推导。**

1. `if current_stage == finished: return {}` 防止重复推进。
2. `is_forced_end = total_turns >= max_turns - 2 or any(kw in latest_student_msg ...)`，关键词列表是“结束面试/不想继续/面试结束/结束吧/到此为止”。
3. CLOSING 分支在普通阶段前，`stage_turns >= 2` 直接 `finished`。
4. 普通阶段先 `stage_turns >= stage_max`（强制推进），再 `stage_turns >= stage_min` 且内容条件成立。
5. 推进时重置 `stage_turn_count/followup_count/current_question`，避免新阶段继承旧题。

| 顺序 | 若交换的后果 |
|---|---|
| 先普通阶段 | CLOSING 可能被当成普通阶段继续问 |
| 先 CLOSING | 强制结束仍能命中，但 finished 状态可能被再次处理 |
| 不判 finished | 终态可能被重置回其他阶段 |

**递进追问。**

**追问 1 · 为什么阈值是 `max_turns - 2` 而不是 `max_turns`？** 留两轮缓冲：最后一轮还要走 `evaluate_answer`/`generate_response`/报告，如果正好等于上限才结束，可能来不及生成报告或超出预期轮数。

**追问 2 · 关键词匹配有什么风险？** `in` 是子串匹配，“我不想结束面试”也会命中“结束面试”；实际产品应做意图判断或更精确的规则。

**常见误答。** “CLOSING 也走 `_check_advance_condition`。” 不走，CLOSING 在 `check_stage_node` 里单独判断，只看 `stage_turns >= 2`。

### 题 2 · TECH_BASE 为什么同时看轮数和“已问 8 题”？只按轮数推进不行吗？

**面试官问法。** `STAGE_MIN_TURNS["tech_base"]=6`，但 `_check_advance_condition` 还要求 `asked_count >= min(8, len(bank))`。为什么两个条件都要？如果题库只有 3 题呢？追问算不算“问了一题”？

**口述答案。** 轮数只说明“聊了 6 轮”，但追问也会增加轮数，可能 6 轮只问了 2 道题；要求已问 8 题（或题库问完）才能保证技术覆盖面。题库不足 8 题时 `min(8, len(bank))` 自动降到题库长度，不会永远卡住。追问不会把新题标 `asked`，只有换题/首题才标记，所以追问多并不增加 `asked_count`。

**展开推导。**

1. `stage_min=6` 是“至少聊 6 轮”的下限，`stage_max=12` 是强制推进上限。
2. `asked_count = sum(1 for q in bank if q.get("asked"))`。
3. `_respond_tech_base` 首题和换题会把选中题复制成 `asked=True`；追问只 `followup_count+1`。
4. 题库 3 题时，问完后 `unasked=[]`，`_respond_tech_base` 返回“进入项目环节”的文案并把 `current_question=None`；`check_stage` 的 `min(8,3)=3` 也能推进。
5. 如果只看轮数，学员一直优秀、连续追问，可能 6 轮只覆盖 2 个知识点。

| 条件 | 作用 | 不足时 |
|---|---|---|
| `stage_turns >= 6` | 保证聊够轮数 | 停留 |
| `asked_count >= 8` | 保证题目覆盖 | 继续问/追问 |
| `stage_turns >= 12` | 防止卡死 | 强制推进 |

**递进追问。**

**追问 1 · 为什么 `stage_max=12` 能强制推进，而不管题目是否问完？** 防止题库异常大或 LLM 一直追问导致阶段卡死；到上限必须进入下一阶段，宁可少问也不能无限聊。

**追问 2 · PROJECT 的推进条件为什么是“项目全覆盖”而不是固定题数？** 项目数量来自简历，不固定；按“每个项目都深挖过”判断更合理，`projects_asked` 就是为此维护的。

**常见误答。** “追问会让 `asked_count` 增加。” 不会，追问不选新题，只有首题/换题才标记 `asked=True`。
