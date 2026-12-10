# scripts/manual_tests/itv_07_11_graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_11_graph.py`，共 75 行。它验证整张面试图的装配与多轮推进：

1. `build_interview_graph()` 能编译，节点齐全；
2. 首轮用**完整 initial_state** 启动，生成开场白；
3. 之后只传**增量消息**，靠 MemorySaver 按 `thread_id` 恢复 State，连续跑 4 轮，观察 `current_stage` 和 `total_turn_count`。

前置条件：PostgreSQL 已启动、已 seed、API key 配好。运行：`python scripts/manual_tests/itv_07_11_graph.py`。

前置知识：

- 图拓扑：`START → load_context → check_stage →（finished 分支 generate_report → save_report）或（evaluate_answer → generate_response）→ save_memory → END`；
- `get_memory_saver("interview")` 返回进程内单例 checkpointer；
- `build_config(student_id, session_id)` 生成 `thread_id`、Langfuse callbacks 和 metadata。

## ① 编译图（L30–33）

```python
graph = build_interview_graph()
print("图编译成功，节点数:", len(graph.nodes))
print("节点列表:", [n for n in graph.nodes
                    if n not in ("__start__", "__end__")])
```

`backend/agents/interview/graph.py` 注册 7 个节点：`load_context/check_stage/evaluate_answer/generate_response/generate_report/save_report/save_memory`。`graph.nodes` 还可能包含 `__start__`（以及某些版本的 `__end__`），所以脚本过滤后打印业务节点。

这一段不连 DB、不调 LLM，只验证拓扑与导入是否正确。失败方式：节点函数导入错误、`get_memory_saver` 初始化异常。

## ② 首轮完整 State（L35–57）

```python
ctx = await setup_db_fixture()
config = build_config(ctx["student_id"], ctx["session_id"])

initial_state = {
    "messages": [HumanMessage(content="[开始面试]")],
    "student_id": ctx["student_id"],
    "tenant_id": ctx["tenant_id"] if "tenant_id" in ctx else "tenant_default",
    "session_id": ctx["session_id"],
    "target_position": TARGET_POSITION,
    "resume_review_id": ctx["resume_review_id"],
    "resume_projects": [], "resume_skills": [],
    "current_stage": InterviewStage.WARMUP.value,
    "stage_turn_count": 0, "total_turn_count": 0, "max_turns": 40,
    "question_bank": [], "current_question": None, "projects_asked": [],
    "last_answer_quality": "adequate", "followup_count": 0,
    "existing_summary": None, "should_summarize": False,
    "report": None, "fallback_used": False, "structured_output": None,
}
result = await graph.ainvoke(initial_state, config=config)
```

`setup_db_fixture()` 返回的 dict 里**没有 `tenant_id`**，所以 L42 用 `if "tenant_id" in ctx else "tenant_default"` 兜底。

首轮执行链：

1. `load_context` 看到 `total_turn_count=0`，走首轮初始化：并发读简历/题库/LLM 出题/摘要，写 `current_stage=warmup`、计数清零；
2. `check_stage`：warmup、`stage_turns=0`，未达 min 1 → 返回 `{}`；
3. 路由 `_route_after_check_stage`：不是 finished → `evaluate_answer`；
4. `evaluate_answer`：warmup 跳过评估，`total_turn_count=1`、`stage_turn_count=1`；
5. `generate_response`：warmup → 开场白，追加 `AIMessage`；
6. `save_memory`：`should_summarize=False`（消息太少），UPSERT 一条 `in_progress` 摘要行。

打印预期：`stage=warmup turns=1`，最后一条 AI 是开场白。

## ③ 连续 4 轮增量（L59–69）

```python
for i, answer in enumerate(ANSWER_SCRIPT[:4], start=1):
    result = await graph.ainvoke(
        {"messages": [HumanMessage(content=answer)],
         "student_id": ctx["student_id"], "session_id": ctx["session_id"],
         "tenant_id": "tenant_default"},
        config=config,
    )
    print(f"  [第{i}轮] stage={result['current_stage']:9s} "
          f"turns={result['total_turn_count']}  "
          f"面试官: {last_ai(result['messages'])[:36]}...")
```

这里只传 4 个键，其余字段由 checkpointer 恢复。`add_messages` 注解把新 Human 消息追加到历史，不会覆盖。

逐轮推导（按代码，LLM 判分可能有偏差）：

| 轮次 | 学员消息 | check_stage | evaluate | generate_response | 结果 |
|---|---|---|---|---|---|
| 1 | 自我介绍 | warmup 满 1 轮 → tech_base，计数 0 | tech_base，计数 1/1 | 首题路径：评价介绍 + 第 1 题 | stage=tech_base, turns=2 |
| 2 | Transformer | tech 1<6，停留 | 计数 2/2，可能 excellent | 若 excellent → 追问；否则换题 | 仍 tech_base, turns=3 |
| 3 | 过拟合 | 2<6，停留 | 3/3，adequate | 换题 | 仍 tech_base, turns=4 |
| 4 | “不知道” | 3<6，停留 | 4/4，no_answer | 换题 | 仍 tech_base, turns=5 |

关键点：**前 4 轮都到不了 PROJECT**。TECH_BASE 需要 `stage_turns >= 6` 且已问 8 题才推进，所以打印的 `stage` 一直是 `tech_base`；这正说明阶段推进不是按“总轮数”而是按“阶段轮数 + 题目覆盖”。

`check_stage` 在 `evaluate_answer` 之前执行，所以它看到的是**上一轮结束时的阶段轮数**；本轮学员消息还没有被评估计数。比如第 1 轮 check_stage 看到 warmup `stage_turns=1`（首轮 evaluate 加的），才推进到 tech_base，然后本轮 evaluate 在新阶段计数为 1。

## `last_ai` 工具（L22–26）

```python
def last_ai(messages):
    for m in reversed(messages):
        if m.__class__.__name__ == "AIMessage":
            return m.content
    return ""
```

用类名而不是 `isinstance`，避免消息被反序列化成不同模块的类时判断失败；代价是子类/别名也能匹配。没有 AI 消息时返回空串。

## 执行前 → 条件 → 执行后

| 阶段 | 输入 | 条件 | 输出 |
|---|---|---|---|
| 编译 | 无 | 节点/导入正常 | graph 对象，7 个业务节点 |
| 首轮 | 22 字段全量 | `total_turn_count=0` | 开场白，warmup/1 |
| 第 1 轮 | 增量 4 键 | warmup 满 1 | tech_base/2 |
| 第 2–4 轮 | 增量 | tech 未满 6 轮 | 仍 tech_base，turns 递增 |
| 任意轮 | checkpoint 在 | 同一 thread_id | State 自动恢复 |

## 面试题

### 题 1 · 首轮为什么要传全量 State，后续只传增量？MemorySaver 是怎么恢复的？

**面试官问法。** `07_11` 首轮传了 22 个字段，后面只传 `messages/student_id/session_id/tenant_id`。少传的字段为什么不会丢？如果换了 `thread_id` 会怎样？`build_interview_graph()` 每次新建图，为什么状态还在？

**口述答案。** 图编译时挂了 checkpointer，State 按 `thread_id` 存在 checkpointer 里；首轮没有历史，必须给全量初值，否则 `total_turn_count` 等字段缺失会走错分支。后续轮次 LangGraph 先按 `thread_id` 读回上次 State，再把本次传入的增量合并（`messages` 因 `add_messages` 是追加，其余键覆盖）。换 `thread_id` 就找不到旧存档，等于新会话。新建图对象不影响状态，因为 checkpointer 是 `get_memory_saver("interview")` 的进程级单例。

**展开推导。**

1. `build_config` 生成 `configurable.thread_id = student_{id}_session_{id}`。
2. `graph.ainvoke(state, config)` 先 `checkpointer.get_tuple(config)` 恢复 channel values。
3. 传入的 dict 作为本轮输入合并；`messages` 用 `add_messages` reducer 追加。
4. 每跑完一个节点，checkpointer 写一次 checkpoint。
5. `build_interview_graph()` 里 `checkpointer = get_memory_saver("interview")`，按 agent_type 缓存，返回同一实例。

| 字段 | 首轮 | 后续 | 恢复来源 |
|---|---|---|---|
| `messages` | 全量 | 增量追加 | checkpoint + reducer |
| `total_turn_count` | 0 | 不传 | checkpoint |
| `current_stage` | warmup | 不传 | checkpoint |
| `student_id` 等 | 传 | 传（防御） | 增量/checkpoint |

**递进追问。**

**追问 1 · 如果 checkpointer 是 MemorySaver，重启进程会怎样？** 状态全丢；配置 `LANGGRAPH_CHECKPOINT_URL` 后用 AsyncPostgresSaver 才能跨重启。API 的 `chat` 仍显式传 ID，就是为了在存档丢失时至少不让图因缺键崩掉。

**追问 2 · 为什么后续还要传 `student_id/session_id/tenant_id`？** 它们参与 `load_context` 的 thread_id 计算和 `save_memory` 的 UPSERT；虽然 checkpoint 里有，但显式传更防御，且不依赖恢复顺序。

**常见误答。** “每次 `build_interview_graph()` 都会清空状态。” 图对象和 checkpointer 是两回事，状态在 checkpointer。

### 题 2 · 为什么前 4 轮一直停在 `tech_base`？阶段推进到底看什么？

**面试官问法。** `ANSWER_SCRIPT[:4]` 跑完，`total_turn_count` 到了 5，为什么 `current_stage` 还是 `tech_base`？`check_stage` 用 `stage_turn_count` 而不是 `total_turn_count`，区别在哪？TECH_BASE 什么时候才会进 PROJECT？

**口述答案。** 阶段推进看的是“当前阶段轮数”加“内容条件”，不是总轮数。TECH_BASE 要求 `stage_turns >= 6` 且已问 8 题（或题库问完）；前 4 轮里技术阶段只积累了 4 轮，题目也没问满，所以一直停留。总轮数包含 WARMUP 和后续阶段，用它判断会让阶段切换过早或过晚。

**展开推导。**

1. 首轮 WARMUP 让 `stage_turns=1`、`total=1`。
2. 第 1 轮 check_stage 把 WARMUP 推到 TECH_BASE，`stage_turns` 重置 0；同轮 evaluate 变 1，total 变 2。
3. 第 2–4 轮每次 `stage_turns+1`，到第 4 轮结束是 4，仍 `< 6`。
4. 即使 `stage_turns>=6`，还要 `_check_advance_condition`：`asked_count >= min(8, len(bank))`。
5. 追问不增加 `asked_count`，所以优秀回答多时，阶段轮数涨得比题目快。

| 计数 | 含义 | 谁维护 |
|---|---|---|
| `stage_turn_count` | 当前阶段轮数 | check_stage 重置，evaluate +1 |
| `total_turn_count` | 全场轮数 | evaluate +1，首轮初始化 0 |
| `asked_count` | 已问题数 | `_respond_tech_base` 标记 |

**递进追问。**

**追问 1 · `check_stage` 和 `evaluate_answer` 的顺序能换吗？** 当前先 check 后 evaluate，所以 check 看到的是上一轮累计值；如果先 evaluate，本轮回答会立刻计入阶段轮数，可能提前一轮推进。顺序影响边界轮次，必须和设计一致。

**追问 2 · 如果题库只有 3 题，会怎样？** `_respond_tech_base` 问完后返回“进入项目环节”文案并清空 `current_question`；`check_stage` 的 `min(8, 3)=3` 也能满足，阶段可推进，不会卡死。

**常见误答。** “总轮数到 6 就会进项目阶段。” 看的是 `stage_turn_count >= 6` 加题目覆盖，且总轮数里还包含 WARMUP。
