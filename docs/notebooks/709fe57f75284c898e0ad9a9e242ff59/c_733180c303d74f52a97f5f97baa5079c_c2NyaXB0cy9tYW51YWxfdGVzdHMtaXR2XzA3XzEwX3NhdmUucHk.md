# scripts/manual_tests/itv_07_10_save.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_10_save.py`，共 84 行。它验证两个“只落库、不改 State”的节点：

- `save_report_node`：把报告 UPDATE 进 `interview_sessions`，`status` 置 `finished`；
- `save_memory_node`：按需压缩摘要，再 UPSERT 进 `interview_sessions.summary`。

写库后立即用新会话回查，确认数据真的落库。

前置条件：PostgreSQL 已启动、已 seed（student01）。运行：`python scripts/manual_tests/itv_07_10_save.py`；需要 API（压缩摘要会调 LLM）。

前置知识：

- `interview_sessions.thread_id` 有 UNIQUE 约束（`init_db.sql` L194），UPSERT 依赖它；
- `save_report_node` 只 UPDATE，不 INSERT；会话行必须已由 `POST /sessions` 或 fixture 创建；
- `save_memory_node` 的 UPSERT 在行不存在时会 INSERT（status=`in_progress`）。

## 固定报告与查询工具（L21–42）

```python
SAMPLE_REPORT = {
    "dimensions": [{"dimension": "技术深度", "score": 72, ...}],
    "overall_score": 76,
    "strengths": ["RAG 项目经验扎实", "表达逻辑清晰"],
    "improvements": ["补全大模型基础原理"],
    "overall_comment": "整体达到初级 AI 开发岗要求。",
    "recommended_topics": ["自回归生成", "LoRA 原理"],
    "next_step_advice": "系统梳理基础原理后再次模拟面试。",
}

async def query_session(thread_id: str) -> dict:
    async with AsyncSessionLocal() as s:
        row = (await s.execute(
            text("""SELECT status, overall_score, summary, report
                    FROM interview_sessions WHERE thread_id = :tid"""),
            {"tid": thread_id})).mappings().fetchone()
    return dict(row) if row else {}
```

`SAMPLE_REPORT` 是手工构造的报告 dict，字段与 `InterviewReport.model_dump()` 对齐，但只有 1 个维度（真实报告应有 5 个）。`query_session` 每次开新 session，确保读到已提交的数据；查不到返回 `{}`。

## ① 准备 fixture（L46–51）

```python
ctx = await setup_db_fixture()
thread_id = ctx["thread_id"]
before = await query_session(thread_id)
print("写入前:", {"status": before["status"],
                  "overall_score": before["overall_score"]})
```

`setup_db_fixture()` 插入 `interview_sessions`，`status='in_progress'`，`overall_score` 为 `NULL`，`summary/report` 为 `NULL`。写入前打印预期是 `in_progress / None`。

如果 `query_session` 返回 `{}`，下一行 `before["status"]` 会 `KeyError`，说明 fixture 没插进去或 thread_id 不一致。

## ② `save_report_node`（L53–63）

```python
state = base_state(
    student_id=ctx["student_id"], session_id=ctx["session_id"],
    report=SAMPLE_REPORT,
)
await save_report_node(state)
after = await query_session(thread_id)
print("写入后 status       :", after["status"])
print("写入后 overall_score:", after["overall_score"])
report_db = (after["report"] if isinstance(after["report"], dict)
             else json.loads(after["report"]))
print("写入后 report 维度数 :", len(report_db.get("dimensions", [])))
```

节点内部（后端 L1148–1193）：

```python
thread_id = build_thread_id(state["student_id"], state["session_id"])
report = state.get("report", {})
UPDATE interview_sessions
SET report = :report, overall_score = :overall_score,
    status = 'finished', finished_at = NOW(), updated_at = NOW()
WHERE thread_id = :thread_id
```

执行前：会话行存在、`report` 是 dict。执行后：

- `status='finished'`；
- `overall_score=76`；
- `report` 列（JSONB）保存完整 dict；
- `finished_at/updated_at` 刷新。

`report` 用 `json.dumps(report, ensure_ascii=False)` 绑定，中文不转义。查询回来的 JSONB 可能是 dict 或字符串，脚本用 `isinstance` 分支兼容——这正是 `GET /report` 接口的处理方式。

**失败语义：** 节点内部 `try/except`，异常时 `rollback()` 并 `logger.error`，**不向上抛**。所以即使 UPDATE 失败（比如行不存在），脚本仍会继续，`after["status"]` 仍是 `in_progress`，`overall_score` 仍是 `None`。脚本没有 assert，需要人看这两个值。

## ③ `save_memory_node`（L65–78）

```python
long_msgs = []
for i in range(11):
    long_msgs.append(AIMessage(content=f"面试官第{i}个问题"))
    long_msgs.append(HumanMessage(content=f"学员第{i}个回答，涉及 RAG 与微调细节"))
mem_state = base_state(
    student_id=ctx["student_id"], session_id=ctx["session_id"],
    messages=long_msgs, should_summarize=True,   # 强制触发压缩
)
await save_memory_node(mem_state)
final = await query_session(thread_id)
print("UPSERT 后 summary（前 60 字）:")
print("  ", (final["summary"] or "（空）")[:60])
```

11 组问答 = 22 条消息，超过 `should_trigger_summary` 的 20 条阈值；这里显式 `should_summarize=True`，不依赖自动判断。

节点内部（后端 L1199–1261）：

```python
thread_id = build_thread_id(student_id, session_id)
summary = state.get("existing_summary")
if state.get("should_summarize", False):
    try:
        summary = await compress_to_summary(messages, summary)
    except Exception as e:
        logger.warning("save_memory.compress_failed", error=str(e))

INSERT INTO interview_sessions
    (id, tenant_id, student_id, session_id, thread_id,
     target_position, resume_review_id, summary, status)
VALUES (..., 'in_progress')
ON CONFLICT (thread_id) DO UPDATE
    SET summary = EXCLUDED.summary, updated_at = NOW()
```

执行前：同一 `thread_id` 的行存在（已被 ② 置为 `finished`），`should_summarize=True`。执行后：

- `compress_to_summary` 调 `get_llm("summarize")`，把 22 条消息压成学员画像摘要；
- `ON CONFLICT (thread_id) DO UPDATE` 只更新 `summary` 和 `updated_at`；
- **`status` 保持 `finished`**（因为冲突分支不碰 status），这是正确的：保存记忆不能把已结束的面试改回进行中。

如果压缩失败，`summary` 保持 `existing_summary`（这里是 `None`），UPSERT 仍会执行，把 `NULL` 写进去，只留一条 warning。

注意 `resume_review_id` 来自 `mem_state`，而 `base_state` 的默认值是 `None`，脚本没有传 `ctx["resume_review_id"]`。这是测试数据的不完整，不影响 summary 验证。

## 执行前 → 条件 → 执行后

| 阶段 | 前置/条件 | 结果 |
|---|---|---|
| fixture | student01 + DB | 1 条 `in_progress` 会话 |
| save_report | 行存在、report dict | status=finished、score=76、report JSONB |
| save_report 失败 | 行不存在/SQL 错 | rollback，状态不变，节点不抛 |
| save_memory | should_summarize=True | LLM 压缩 → summary |
| UPSERT | thread_id 冲突 | 只更新 summary/updated_at |
| 压缩失败 | LLM 异常 | summary 保持旧值/NULL + warning |

## 面试题

### 题 1 · 为什么 `save_report` 用 UPDATE、`save_memory` 用 UPSERT？两者能互换吗？

**面试官问法。** `save_report_node` 只 UPDATE，`save_memory_node` 用 `INSERT ... ON CONFLICT DO UPDATE`。为什么不统一？如果 `save_report` 执行时会话行不存在会怎样？如果 `save_memory` 用 UPDATE 会怎样？

**口述答案。** 会话行由 `POST /sessions` 在面试开始时就创建，所以保存报告时一定存在，UPDATE 足够；`save_memory` 每轮都可能跑，理论上可能在行还没建好（或 checkpoint 有、DB 行丢了）时执行，UPSERT 更防御。`save_report` 行不存在时 UPDATE 影响 0 行，节点不报错，报告丢失；`save_memory` 用 UPDATE 则行不存在时摘要写不进去。

**展开推导。**

1. `start_session` 先 INSERT `interview_sessions`，再跑首轮图；所以正常流程行一定在。
2. `save_report` 的 WHERE 是 `thread_id`，没有租户/学员条件；thread_id 本身包含两者。
3. `save_memory` 的 INSERT 传 `status='in_progress'`，冲突时该值被忽略。
4. UPSERT 的 `EXCLUDED.summary` 是本次尝试插入的值，冲突时用它覆盖。
5. 两个节点都吞异常，只记日志，避免 DB 故障打断对话。

| 节点 | 语句 | 行不存在 | 失败处理 |
|---|---|---|---|
| save_report | UPDATE | 0 行，静默 | rollback + error |
| save_memory | UPSERT | 插入新行 | rollback + warning |

**递进追问。**

**追问 1 · 为什么保存报告不改 `summary`？** 报告和摘要是两种数据：报告是最终评估，摘要是对话压缩画像；`save_report` 只负责报告和状态，摘要由 `save_memory` 维护，职责分离。

**追问 2 · `save_memory` 的 INSERT 分支会把 `finished` 改回 `in_progress` 吗？** 正常不会，因为行存在时走 `DO UPDATE`，只改 summary；只有行不存在时才会插入 `in_progress`，那说明会话记录丢了，属于异常场景。

**常见误答。** “`save_report` 会 INSERT 新会话。” 不会，它只有 UPDATE；会话必须由创建接口/fixture 先插入。

### 题 2 · 摘要压缩什么时候触发？为什么两个写库节点都吞异常？

**面试官问法。** `should_summarize` 是谁设置的？22 条消息为什么就触发？`compress_to_summary` 失败会怎样？`save_report`/`save_memory` 的 `try/except` 为什么不在失败时抛给上层？

**口述答案。** `generate_response_node` 每轮用 `should_trigger_summary(messages)` 判断，阈值是 10 轮 = 20 条 Human/AI 消息，达到就置 `should_summarize=True`。22 条超过阈值，压缩成立。压缩失败只 warning，`summary` 保持旧值，UPSERT 仍执行；面试流程不能因为“记忆压缩”这种辅助功能失败而中断。同理，报告已生成，DB 写入失败也不该让用户看到 500——但应该监控日志并补偿。

**展开推导。**

1. `should_trigger_summary` 统计 Human/AI 消息数，`>= threshold*2` 为真。
2. `generate_response_node` L683 把结果写进 `updates["should_summarize"]`。
3. `save_memory_node` 只在 `should_summarize` 为真时调 `compress_to_summary`。
4. 压缩把“上一次摘要 + 本次新增对话”拼进 Prompt，增量更新，避免重复记录。
5. 两个节点失败都 rollback + 日志，不改变图的状态流转。

| 场景 | should_summarize | 行为 |
|---|---|---|
| 少于 10 轮 | False | 不压缩，UPSERT 旧摘要 |
| 达到 10 轮 | True | 调 LLM 压缩 |
| 压缩失败 | True | warning，写旧摘要/NULL |
| DB 写入失败 | 任意 | rollback，流程继续 |

**递进追问。**

**追问 1 · 为什么摘要要“增量压缩”而不是每次全量重压？** 全量重压成本随对话增长，且容易丢早期细节；传入 `existing_summary` 让模型只处理新增内容并合并，token 更省。

**追问 2 · 吞异常会不会导致数据悄悄丢失？** 会，所以需要日志告警/补偿任务；当前实现优先保证对话不中断，属于可用性优先的取舍。

**常见误答。** “每轮都会调 LLM 压缩摘要。” 只有 `should_summarize=True` 才调，默认阈值 10 轮。
