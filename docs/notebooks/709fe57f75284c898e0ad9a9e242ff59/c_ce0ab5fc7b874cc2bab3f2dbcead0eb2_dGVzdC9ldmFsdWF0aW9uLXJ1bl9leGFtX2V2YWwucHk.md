# test/evaluation/run_exam_eval.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_exam_eval.py`，共 365 行。它让 AI 批改一份标准试卷，然后与教师独立评分对比，计算两个指标：

1. **MAE（平均绝对误差）**：`mean(|AI 分 - 教师分|)`；
2. **Cohen's κ（等级一致性）**：把分数转成“优/良/差”后，看 AI 与教师的档位一致性。

前置条件：PostgreSQL、标准试卷已 seed、`users` 有 `student01`、`tmp/student_answer.docx` 存在、`gold/teacher_scores.json` 存在、LLM 可用。

## 加载教师 gold（L52–73）

```python
GOLD_FILE = "teacher_scores.json"
...
return {item["question_id"]: item for item in data}
```

每条 gold 含 `question_id/question_content/full_score/teacher_score/teacher_comment`；以 `question_id` 为键，方便与 AI 结果匹配。为空时 `sys.exit(0)`。

## 准备临时提交（L77–132）

```python
row = await session.execute(text("SELECT id FROM users WHERE username = 'student01' LIMIT 1"))
student_uuid = str(row.scalar())
submission_id = str(uuid.uuid4())
async with session.begin():
    DELETE FROM exam_reviews WHERE submission_id IN (...)
    DELETE FROM exam_submissions WHERE exam_id=:exam_id AND student_id=:student_id
    INSERT INTO exam_submissions (..., status) VALUES (..., 'ai_processing')
```

**原因。** 批改结果要写回 `exam_submissions/exam_reviews`，必须先有提交记录；`UNIQUE(exam_id, student_id)` 要求先清旧记录。

## 跑到 interrupt 拿 AI 分（L136–168）

```python
graph = build_exam_graph()
thread_id = f"eval_exam_{uuid.uuid4()}"
config = {"configurable": {"thread_id": thread_id}}
initial_state = {
    "messages": [],
    "word_file_path": WORD_FILE,
    "exam_id": EXAM_ID,
    "submission_id": submission_id,
    "student_id": student_uuid,
    "tenant_id": "tenant_default",
    "session_id": "eval_exam_session",
    "teacher_decision": None,
    "fallback_used": False,
    "sandbox_skipped": False,
}
state = await graph.ainvoke(initial_state, config=config)
```

图到 `teacher_review` 的 `interrupt()` 暂停，`ainvoke` 返回暂停 State。**不需要恢复图**，因为评估只需要 AI 预批改结果。

## 提取 AI 分数（L172–190）

```python
summary = state.get("pre_review_summary", {})
for q in summary.get("by_question", []):
    ai_scores[q["question_id"]] = {
        "score": q.get("score", 0),
        "full_score": q.get("full_score", 0),
        "question_no": q.get("question_no", 0),
        "question_type": q.get("question_type", ""),
    }
```

**匹配键是 `question_id`**，必须与 gold 里的 ID 完全一致；否则该题不会进入指标。

## 等级映射（L194–206）

```python
ratio = score / full_score if full_score > 0 else 0
if ratio >= 0.85: return "优"
elif ratio >= 0.60: return "良"
else: return "差"
```

κ 不看原始分差异，只看“分到同一档”的一致性；这是为了容忍教师之间的主观分差。

## 计算 MAE 与 κ（L210–271）

```python
from sklearn.metrics import cohen_kappa_score

matched_ids = [qid for qid in ai_scores if qid in teacher_data]
if not matched_ids:
    return {"error": "没有匹配的题目 ID..."}

diffs = [abs(a - t) for a, t in zip(ai_list, teacher_list)]
mae = sum(diffs) / len(diffs)

ai_grades = [score_to_grade(s, f) for s, f in zip(ai_list, full_scores)]
teacher_grades = [score_to_grade(s, f) for s, f in zip(teacher_list, full_scores)]
try:
    kappa = cohen_kappa_score(teacher_grades, ai_grades)
except Exception:
    kappa = float("nan")
```

**只取交集。** AI 和教师都有的题才参与；单边多出的题被忽略。这是合理做法，但会掩盖“AI 漏批/多批”的问题。
**MAE 口径。** 原始分绝对差，单位是分。
**κ 口径。** 用等级序列计算；如果所有样本都落在同一等级，κ 可能无定义/NaN。

## 报告（L275–322）

```python
mae_ok = mae <= MAE_TARGET          # 5.0
kappa_ok = kappa == kappa and kappa >= KAPPA_TARGET  # 0.6
...
flag = " ⚠️" if q["diff"] >= 3 else ""
...
all_pass = mae_ok and kappa_ok
```

`kappa == kappa` 是 NaN 检查（NaN 不等于自身），NaN 直接判不达标。逐题明细按 `question_no` 排序，差值 ≥3 标 ⚠️。

## 主流程（L326–357）

```python
teacher_data = load_teacher_scores()
student_uuid, submission_id = await setup_submission()
state = await run_exam_graph(student_uuid, submission_id)
ai_scores = extract_ai_scores(state)
metrics = compute_metrics(ai_scores, teacher_data)
print_report(metrics)
```

**没有断言、没有退出码。** 即使 MAE/κ 不达标，脚本也正常结束；`print_verdict` 只打印。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| gold | 文件存在 | JSON 合法 | `{question_id: 条目}`；空则 exit 0 |
| 提交 | PG、seed、docx | student01 | 临时 submission |
| 批改 | 图/LLM/题库 | 跑到 interrupt | `pre_review_summary.by_question` |
| 提取 | AI 结果 | question_id | `{qid: score/full_score/...}` |
| 指标 | 两边交集 | 非空 | MAE、κ、逐题明细 |
| 结论 | 阈值 5.0/0.6 | 都满足 | 达标/不达标，无退出码 |

## 面试题

### 题 1 · 为什么同时用 MAE 和 Cohen's κ？

**面试官问法。** MAE 衡量什么？κ 衡量什么？为什么有了 MAE 还要 κ？如果 AI 每题都比教师高 1 分，MAE 和 κ 分别怎样？如果 AI 和教师分数差很多但等级相同呢？

**口述答案。** MAE 衡量分数差距的绝对大小，单位是分；κ 衡量把题目分到“优/良/差”档位的一致性，扣除随机一致。AI 每题高 1 分，MAE=1（低），κ 仍可能很高，因为档位没变。分数差很多但等级相同（例如 86 vs 90 都是“优”）时，MAE 大但 κ 高。两者互补：一个看精细度，一个看档位判断。

**展开推导。**

1. MAE = 平均绝对误差，对每分差异敏感。
2. κ 基于混淆矩阵，比较观察一致率与随机一致率。
3. κ=0 约等于随机，κ=1 完全一致，0.6 以上算中等/较强。
4. 等级阈值 0.85/0.60 把连续分变离散，降低对微小分差的敏感。
5. 只用一个指标会偏：只看 MAE 忽略档位，只看 κ 忽略精细分差。

| 场景 | MAE | κ |
|---|---|---|
| 每题 +1 | 1 | 高 |
| 档位全对、分差大 | 大 | 高 |
| 档位错乱、分差小 | 小 | 低 |

**递进追问。**

**追问 1 · κ 为什么可能 NaN？** 当某一方或双方的等级只有一个类别时，期望一致率/方差为 0，κ 无定义；sklearn 可能返回 NaN 或警告。脚本用 `kappa == kappa` 判 NaN 并视为不达标。

**追问 2 · 等级阈值合理吗？** 0.85/0.60 是业务约定；换试卷/满分分布要重新校准。也可以按题型分别算 κ。

**常见误答。** “MAE 小就说明批改质量高。” 还要看是否系统性偏高/偏低、档位是否一致。

### 题 2 · 只取交集计算指标有什么风险？依赖上有什么坑？

**面试官问法。** `matched_ids` 怎么来的？如果 AI 漏了一道题会怎样？如果 gold 里多了一道题呢？没有交集时脚本怎么处理？`sklearn` 在依赖清单里吗？

**口述答案。** `matched_ids` 是 AI 结果与教师 gold 的 `question_id` 交集。AI 漏批或 gold 多出的题都不会进入 MAE/κ，指标只反映“两边都有的题”，会掩盖漏批/多批。没有交集时返回 error，`print_report` 打印失败并返回 False，但脚本不退出非零。`sklearn` 没有写进 `requirements.txt`，环境没装会 `ModuleNotFoundError`。

**展开推导。**

1. 交集匹配保证同一题才能比较分数。
2. 但覆盖率没有被报告；AI 只批 1 题且与 gold 一致，MAE 可能为 0。
3. 应同时报告 `matched_count / len(ai_scores) / len(teacher_data)`。
4. 无交集时 `compute_metrics` 返回 `{"error": ...}`，报告层能识别。
5. `sklearn` 是隐式依赖，部署要补。

| 情况 | 指标影响 |
|---|---|
| AI 漏题 | 该题被忽略 |
| gold 多题 | 该题被忽略 |
| 只匹配 1 题 | 指标方差极大 |
| 无交集 | error，不退出非零 |

**递进追问。**

**追问 1 · 怎么避免漏批被掩盖？** 断言 `matched_ids` 覆盖 gold/题目全集，或把未匹配题按 0 分/失败计入；报告覆盖率。

**追问 2 · 为什么用 `question_id` 而不是题号匹配？** 题号可能因试卷版本/排序变化；数据库 UUID 更稳定。但 gold 必须用同一套 ID。

**常见误答。** “没匹配上就说明 AI 批改失败。” 也可能只是 gold 的 ID 写错，脚本用 error 文案提示检查。
