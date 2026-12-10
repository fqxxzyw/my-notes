# test/evaluation/check_hitl_rate.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/check_hitl_rate.py`，共 229 行。它统计 **HitL（Human-in-the-Loop）改分率**：

```text
准备临时提交 → 跑批改图到 interrupt 拿 AI 分
→ 把 AI 分写入 exam_reviews
→ 用 gold/teacher_scores.json 模拟教师复核
→ 统计教师改分比例
```

前置条件：PostgreSQL、`users` 有 `student01`、标准试卷已 seed、`tmp/student_answer.docx` 存在、`gold/teacher_scores.json` 存在。

**定位。** 这不是严格的评估指标，而是一个“模拟教师复核”的演示：教师分数来自 gold 文件，不是真人实时打分。

## 准备提交（L42–84）

```python
row = await session.execute(text(
    "SELECT id FROM users WHERE username='student01' LIMIT 1"))
student_uuid = str(row.scalar())
submission_id = str(uuid.uuid4())
async with session.begin():
    DELETE FROM exam_reviews WHERE submission_id IN (
        SELECT id FROM exam_submissions WHERE exam_id=:eid AND student_id=:sid)
    DELETE FROM exam_submissions WHERE exam_id=:eid AND student_id=:sid
    INSERT INTO exam_submissions (id, exam_id, student_id, tenant_id, status)
    VALUES (:id,:eid,:sid,'tenant_default','ai_processing')
```

与 `run_exam_eval` 相同：查真实 UUID、先删明细再删主表、插入 `ai_processing` 临时提交。

## 跑图拿 AI 分（L88–111）

```python
graph = build_exam_graph()
thread_id = f"hitl_eval_{uuid.uuid4()}"
config = {"configurable": {"thread_id": thread_id}}
initial_state = {..., "teacher_decision": None, "fallback_used": False, "sandbox_skipped": False}
state = await graph.ainvoke(initial_state, config=config)
```

图跑到 `teacher_review` 的 `interrupt()` 暂停，`ainvoke` 返回暂停时的 State，含 `pre_review_summary.by_question`。脚本**不恢复图**，因为只需要 AI 预批改分数。

## 写入 AI 批改（L115–147）

```python
summary = state.get("pre_review_summary", {})
by_question = summary.get("by_question", [])
for q in by_question:
    rid = str(uuid.uuid4())
    qid = q.get("question_id", "")
    ai_score = q.get("score", 0)
    q_type = q.get("question_type", "")
    INSERT INTO exam_reviews
        (id, submission_id, question_id, question_type,
         ai_score, student_answer, ai_feedback)
    VALUES (:rid,:sid,:qid,:qt,:as,'','')
```

**字段来源。** `question_id/question_type/score` 来自 AI 预批改；`student_answer/ai_feedback` 先写空串（这两个字段可能允许空）。
**外键。** `submission_id` 引用临时提交，`question_id` 引用题目；如果 AI 返回的题目 ID 不在 `questions` 表，插入失败。

## 模拟教师复核（L151–183）

```python
gold_list = load_gold(GOLD_FILE)
gold_map = {item["question_id"]: item["teacher_score"] for item in gold_list} if gold_list else {}
...
for rec in records:
    t_score = gold_map.get(rec["question_id"], rec["ai_score"])
    if t_score != ai_score:
        modified += 1
    UPDATE exam_reviews SET teacher_score=:ts, final_score=:ts, reviewed_at=NOW()
    WHERE id=:rid
```

**关键逻辑。**

- gold 里有该题 → 用教师分；没有 → **默认同意 AI 分**；
- `modified` 只在 `t_score != ai_score` 时加一；
- `final_score` 直接等于教师分，不区分 approve/modify；
- `reviewed_at=NOW()`。

**统计口径。** 改分率 = 改分题数 / AI 批改题数。分母是 `len(records)`，不是 gold 题数；gold 没覆盖的题会被算作“未改分”，从而**稀释**改分率。

## 主流程与结论（L187–225）

```python
rate = modified / total if total > 0 else 0
print(f"教师改分次数 : {modified}")
print(f"HitL 改分率  : {rate:.1%}")
if rate <= 0.2:
    print("结论：改分率 ≤ 20%，AI 批改可信度高 ✅")
else:
    print("结论：改分率偏高，需优化 AI 批改 Prompt ⚠️")
```

**阈值 0.2 是脚本自定义的经验值**，不在 `eval_config` 里，也不参与其他脚本的达标判定。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件/参数 | 执行后 |
|---|---|---|---|
| 1 准备 | PG、seed、docx | student01 + 固定 exam_id | 删除旧数据，插入临时 submission |
| 2 跑图 | 临时 submission、LLM | 图到 `teacher_review` | 返回含 `pre_review_summary` 的 State |
| 3 写库 | AI 结果 | 逐题 INSERT | `exam_reviews` 有 ai_score |
| 4 模拟 | gold 文件 | gold 有则教师分，无则同意 AI | 更新 teacher_score/final_score，统计改分率 |

**没有断言。** 改分率只打印；`total=0` 时 `rate=0`，仍会打印“AI 批改可信度高 ✅”，这是一个误导性的边界行为。脚本也不清理临时数据。

## 面试题

### 题 1 · HitL 改分率说明了什么？为什么不能直接当“AI 准确率”？

**面试官问法。** 改分率的分母是什么？gold 没覆盖的题怎么处理？教师分从哪里来？改分率低一定代表 AI 批改好吗？改分率为 0 可能是什么情况？

**口述答案。** 分母是 AI 批改的题数 `len(records)`；gold 没覆盖的题默认采用 AI 分，算作“未改分”，会稀释改分率。教师分来自 `gold/teacher_scores.json`，不是真人实时复核。改分率低只说明“与这份 gold 差异小”，不代表 AI 一定准确（gold 可能不全/有偏）。改分率为 0 可能是 AI 与 gold 完全一致，也可能是题目没匹配上/记录为空。

**展开推导。**

1. `records` 来自 `by_question`，每题一条。
2. `gold_map.get(qid, ai_score)` 让缺失 gold 的题自动“同意”。
3. `modified` 只统计分数不等的题。
4. 分母包含未覆盖题，所以覆盖越低，改分率越被低估。
5. `total=0` 时 `rate=0`，仍打印高可信结论，是边界 bug。

| 情况 | 改分率 | 解读 |
|---|---|---|
| 全部一致 | 0% | 可能真一致，也可能没覆盖 |
| 部分覆盖 | 被稀释 | 不能直接比较 |
| 空结果 | 0% | 无意义 |

**递进追问。**

**追问 1 · 为什么改分率不是准确率？** 准确率需要“标准答案”；这里教师分也是主观标注。改分率衡量“AI 与教师分歧”，分歧小不等于绝对正确。

**追问 2 · 怎么改得更可靠？** 只统计 gold 覆盖的题作为分母；报告覆盖率；按题型/分值分层；`total=0` 时明确失败而不是打印可信。

**常见误答。** “改分率 0 就是 AI 100% 准确。” 分母和覆盖范围都没保证。

### 题 2 · 这个脚本为什么写入 `exam_reviews` 而不是直接调用 confirm 接口？

**面试官问法。** 脚本为什么不走 HTTP 的教师确认流程？它写入哪些字段？`final_score=teacher_score` 和 `apply_teacher_decision` 有什么区别？这样做有什么风险？

**口述答案。** 它只需要统计“AI 分 vs 教师分”的差异，不需要真的发布成绩，所以直接跑图到 interrupt 拿 AI 分，再手工写 `exam_reviews` 并填入教师分。写入 `ai_score/teacher_score/final_score/reviewed_at` 等字段；`final_score` 直接等于教师分，相当于把“教师复核后的最终分”简化成教师分，不经过 `apply_teacher_decision` 的 approve/modify 合并逻辑。风险是绕过业务校验（分数范围、题目匹配、发布状态），测试数据可能与真实流程不一致。

**展开推导。**

1. 真实流程是 confirm → `Command(resume=decision)` → `apply_teacher_decision` → `publish_results`。
2. 本脚本不恢复图，直接 SQL 写入。
3. 因此不会触发发布、状态流转、通知等副作用。
4. `final_score=teacher_score` 假设教师分就是最终分；modify 只改部分题时，真实逻辑会保留其他题 AI 分。
5. 如果 `question_id` 不匹配或分数越界，SQL 层可能接受，业务层会拒绝。

| 方面 | 本脚本 | 真实 confirm |
|---|---|---|
| 图恢复 | 不恢复 | `Command(resume)` |
| 最终分 | 教师分 | approve/modify 合并 |
| 状态 | 不变 | published |
| 校验 | 少 | 完整 |

**递进追问。**

**追问 1 · 为什么还要写 `exam_reviews`？** 为了模拟教师复核后的数据形态，并让统计有落库记录；也可能复用后续查询/报表逻辑。

**追问 2 · 如何避免污染生产库？** 用独立测试库/事务回滚/临时 schema；脚本至少应在结束时删除临时 submission 和 reviews。

**常见误答。** “它等价于教师点了确认。” 它只写表，没有恢复图/发布状态。
