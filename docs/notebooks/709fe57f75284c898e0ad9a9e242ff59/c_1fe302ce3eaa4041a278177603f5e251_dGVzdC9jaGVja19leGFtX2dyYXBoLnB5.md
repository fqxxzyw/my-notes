# test/check_exam_graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_exam_graph.py`，共 129 行。它直接驱动试卷批改 LangGraph，验证 **Human-in-the-Loop（HitL）两段式执行**：

1. 第一次 `ainvoke` 跑到 `teacher_review_node` 的 `interrupt()` 自动暂停；
2. 用 `Command(resume=decision)` + 同一个 `thread_id` 第二次 `ainvoke`，恢复图并跑完。

前置知识：

- 图定义在 `backend/agents/exam/graph.py`，链路：`parse_word → load_questions_meta → run_three_tracks → aggregate_results → analyze_weak_points → notify_teacher → teacher_review [interrupt] → apply_teacher_decision → publish_results`；
- `interrupt(display_data)` 会把 State 存进 checkpointer 并冻结；恢复时 `interrupt()` 的返回值就是传入的 `decision`；
- `apply_teacher_decision_node` 支持 `approve`（AI 分即最终分）和 `modify`（按 `modifications` 覆盖）。

前置条件：

- PostgreSQL 已启动且 `AsyncSessionLocal` 可连；
- `users` 表有 `student01`、`teacher01`；
- 标准试卷 `e0000001-...-0001` 及题目已 seed；
- `tmp/student_answer.docx` 存在；
- LLM、文档解析可用。

## 准备真实 UUID 与临时提交（L18–58）

```python
row = await session.execute(
    text("SELECT id FROM users WHERE username = 'student01' LIMIT 1"))
student_uuid = str(row.scalar())
```

```python
submission_id = str(uuid.uuid4())
async with AsyncSessionLocal() as session:
    async with session.begin():
        await session.execute(text("DELETE FROM exam_reviews WHERE submission_id IN (...)"), ...)
        await session.execute(text("DELETE FROM exam_submissions WHERE exam_id=:exam_id AND student_id=:student_id"), ...)
        await session.execute(text("INSERT INTO exam_submissions (id, exam_id, student_id, tenant_id, status) VALUES (:id, :exam_id, :student_id, 'tenant_default', 'ai_processing')"), ...)
```

**为什么查真实 UUID。** `exam_submissions.student_id`、`exam_reviews.reviewed_by` 等是 UUID 且带外键；用 `"student01"` 这类字符串会类型/外键错误。

**为什么先删再插。** `exam_submissions` 有 `UNIQUE(exam_id, student_id)`；不清理旧记录，重跑会冲突。删除顺序必须先明细（`exam_reviews`）后主表（`exam_submissions`）。

**注意。** 这里没有清理函数，逻辑内联在 `main` 里；如果 `users` 查不到，`str(None)` 会得到 `"None"`，后续插入才以外键错误暴露。

## 初始 State 与 thread_id（L61–76）

```python
thread_id = f"test-{uuid.uuid4()}"
config = {"configurable": {"thread_id": thread_id}}
initial_state = {
    "messages": [],
    "word_file_path": "../tmp/student_answer.docx",
    "exam_id": EXAM_ID,
    "submission_id": submission_id,
    "student_id": student_uuid,
    "tenant_id": "tenant_default",
    "session_id": "test-session",
    "teacher_decision": None,
    "fallback_used": False,
    "sandbox_skipped": False,
}
```

**参数来源。** `word_file_path` 是相对路径，依赖 CWD；`teacher_decision=None` 表示还没审核；`sandbox_skipped=False` 表示允许代码题走沙箱（是否真的可用取决于环境）。

**thread_id 必须两次一致。** 第二次恢复靠它找回冻结的 State；换一个就会从空状态重新开始，`Command(resume=...)` 也没有可恢复的 interrupt。

## 第一次 ainvoke：跑到 interrupt（L79–92）

```python
result1 = await graph.ainvoke(initial_state, config=config)
summary = result1.get("pre_review_summary", {})
print(f"AI 预评总分：{summary.get('total_score')} / {summary.get('full_score')}")
print(f"需复核题数：{summary.get('needs_review_count')}")
```

**执行前。** 图在 `teacher_review` 节点调用 `interrupt(display_data)`。
**执行后。** `ainvoke` 提前返回，State 已存入 checkpointer；`result1` 包含暂停时刻的 State 字段（含 `pre_review_summary`、`weak_points` 等）。打印的“图已暂停”是人工判断，不是断言。

## 构造教师决策（L94–113）

脚本保留了一个注释掉的 `approve` 示例，实际启用的是 `modify`：

```python
decision = {
    "action": "modify",
    "modifications": [
        {"question_id": result1['pre_review_summary']['by_question'][0]['question_id'],
         "new_score": 5,
         "comment": "答案思路正确但表述不完整",
        }
    ],
    "teacher_id": teacher_uuid,
}
```

**取第一题。** `by_question[0]` 假设 AI 预批改至少有一题；如果 `parse_word`/三轨失败导致列表为空，这里会 `IndexError`。
**teacher_id 必须是 UUID。** `reviewed_by` 是 UUID 外键，注释也强调了这一点。
**new_score=5** 是硬编码，不校验是否超过该题满分；超过的话由后续节点/数据库约束决定是否报错。

## 第二次 ainvoke：Command(resume)（L115–126）

```python
result2 = await graph.ainvoke(Command(resume=decision), config=config)
final = result2.get("final_results", [])
for q in final:
    print(f"题{q['question_no']} [{q['question_type']}] 最终得分 {q['final_score']}/{q['full_score']}")
```

**恢复语义。** `Command(resume=decision)` 把 `decision` 作为 `teacher_review_node` 中 `interrupt()` 的返回值；节点返回 `{"teacher_decision": decision}`，随后 `apply_teacher_decision` 计算 `final_score`，`publish_results` 落库。
**执行后。** `final_results` 每项应有 `question_no/question_type/final_score/full_score`；被 modify 的那道题最终分应为 5（如果 question_id 匹配成功）。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 准备 | PG、seed 数据 | 查到 student/teacher UUID | 临时 submission 插入 |
| 第一次 | 临时 submission、docx | 图跑到 `teacher_review` | 图暂停，State 存 checkpoint |
| 决策 | `pre_review_summary.by_question` 非空 | 取第 0 题，new_score=5 | decision 构造完成 |
| 第二次 | 同 thread_id、已暂停 | `Command(resume=decision)` | 图跑完，`final_results` 输出 |

**没有断言。** 脚本只打印总分、复核题数、薄弱点数、最终逐题分数。即使最终分数不对、图提前结束、修改没生效，也不会失败。另外，结束时没有清理临时 submission；下一次运行会先删掉。

## 面试题

### 题 1 · interrupt / Command(resume) 的恢复靠什么？换 thread_id 会怎样？

**面试官问法。** 第一次 `ainvoke` 为什么会在 `teacher_review` 停下？暂停时 State 存在哪？第二次 `Command(resume=decision)` 怎么找到暂停点？如果第二次换了 `thread_id` 会怎样？`interrupt()` 的返回值是什么？

**口述答案。** `teacher_review_node` 调用 `interrupt(display_data)`，LangGraph 抛出一个中断信号，把当前 State 写入 checkpointer 并提前返回。第二次必须用同一个 `thread_id` 和同一个 graph，`Command(resume=decision)` 才能从该 checkpoint 恢复；`interrupt()` 的返回值就是 `decision`。换 thread_id 找不到暂停点，`resume` 没有意义，图会重新开始或报错。

**展开推导。**

1. `interrupt` 是 LangGraph 的 HitL 原语，不是 Python 异常。
2. checkpointer 以 `thread_id` 为键保存 checkpoint。
3. 第一次 `ainvoke` 返回的是暂停时的 State 快照。
4. `Command(resume=...)` 告诉图“从中断点继续，并把该值交给 interrupt”。
5. 恢复后节点继续执行到 `END`。

| 操作 | 结果 |
|---|---|
| 同 thread_id + resume | 从暂停点继续 |
| 换 thread_id + resume | 找不到 checkpoint |
| 同 thread_id 再 ainvoke 初始 State | 可能覆盖/重跑，语义错 |
| 不 resume | 图永久停在暂停点 |

**递进追问。**

**追问 1 · 暂停期间 State 存在哪？** 如果 `get_memory_saver` 返回 `MemorySaver`，存在进程内存；如果连接池已初始化，存在 PostgreSQL 的 checkpoint 表。进程重启后 MemorySaver 丢失，PG 能恢复。

**追问 2 · 教师刷新页面怎么拿到预批改结果？** 用同一个 thread_id 调 `graph.aget_state(config)` 读冻结 State；HTTP 层的 `/exam/submissions/{id}/review` 就是做这件事。

**常见误答。** “interrupt 是抛异常，捕获后自己恢复。” 恢复必须用框架的 `Command(resume=...)` 和 checkpointer。

### 题 2 · 这个脚本有哪些隐含前提和未验证点？

**面试官问法。** 脚本假设 `by_question` 至少有一题吗？`teacher_uuid` 查不到会怎样？`new_score=5` 一定合法吗？脚本有没有断言最终分数？临时提交记录最后清理了吗？

**口述答案。** 是的，`by_question[0]` 假设非空，否则 IndexError。`teacher_uuid` 查不到会变成字符串 `"None"`，插入/更新时外键报错。`new_score=5` 没校验是否超过该题满分，可能被后续逻辑或约束拒绝。脚本没有任何 assert，最终分数只打印。临时 submission 不清理，靠下次运行开头删除。

**展开推导。**

1. `row.scalar()` 为 None 时 `str(None) == "None"`，不是合法 UUID。
2. `by_question` 来自 AI 批改；解析失败/三轨失败可能为空。
3. `new_score` 只写进 decision，`apply_teacher_decision` 直接覆盖，不 clamp。
4. `final_results` 只打印，不校验被改题的 `final_score == 5`。
5. 没有 `try/finally` 清理数据库和临时文件。

| 风险 | 触发条件 | 表现 |
|---|---|---|
| IndexError | `by_question=[]` | 脚本中断 |
| 外键错误 | 用户不存在 | 插入/恢复失败 |
| 分数越界 | new_score > 满分 | 由后续约束决定 |
| 脏数据 | 重复运行/中途失败 | 下次开头删除 |

**递进追问。**

**追问 1 · 怎么改成可靠测试？** 断言暂停后 `pre_review_summary` 存在、`by_question` 非空；断言被改题 `final_score == 5`；用 `finally` 清理 submission/reviews；给 `new_score` 取 `min(5, full_score)`。

**追问 2 · 为什么用随机 submission_id 而不是复用固定 ID？** 随机 ID 避免与历史/并发数据冲突；固定试卷 ID 则保证题目和得分点稳定。两者结合是测试数据的常见做法。

**常见误答。** “第二次 ainvoke 直接传 decision 就行。” 必须用 `Command(resume=decision)`，否则会被当成新的输入 State。
