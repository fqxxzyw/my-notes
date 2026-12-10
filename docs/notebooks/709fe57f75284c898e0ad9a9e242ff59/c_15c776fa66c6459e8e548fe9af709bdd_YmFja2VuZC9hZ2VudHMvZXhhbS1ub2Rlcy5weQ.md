# backend/agents/exam/nodes.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/exam/nodes.py`，共 1412 行。L1–1385 是九个节点和轨道函数，L1388–1413 是 `if __name__ == "__main__"` 下的 Word 解析/元数据合并手测脚本。本文按节点顺序讲数据流、分支、状态读写、异常降级和落库，不逐行贴完整源码。

依赖与分工：

- `get_llm("exam_subjective")`：简答题/薄弱点分析用的 chat 模型；`get_llm("exam_code")`：代码题用的 coder 模型。
- `get_structured_llm(agent_type, PydanticModel)`：结构化输出，返回 Pydantic 对象或 `None`。
- `AsyncSessionLocal`：异步 DB 会话；`questions/scoring_points/exam_submissions/exam_reviews` 都通过它读写。
- `interrupt`：LangGraph 的暂停原语，只在 `teacher_review_node` 使用。
- `python-docx`：Word 解析，在线程池里跑，避免阻塞事件循环。

整条链路的状态变化：

```text
word_file_path
  → parsed_questions（parse_word）
  → parsed_questions（load_questions_meta 覆盖，DB 为主）
  → objective_results / subjective_results / code_results（run_three_tracks）
  → pre_review_summary（aggregate_results）
  → weak_points / weak_points_summary（analyze_weak_points）
  → teacher_notified（notify_teacher）
  → teacher_decision（teacher_review，interrupt）
  → final_results（apply_teacher_decision）
  → published / structured_output（publish_results）
```

## 一、辅助函数（L57–86）

```python
def _get_message_content(msg) -> str:
    if hasattr(msg, "text") and not callable(getattr(msg, "text", None)):
        return msg.text
    if isinstance(msg.content, str):
        return msg.content
    return str(msg.content)

def _chinese_to_int(s: str) -> int:
    cn_map = {"一": 1, "二": 2, ... "十": 10}
    try:
        return int(s)
    except ValueError:
        return cn_map.get(s, 1)
```

- `_get_message_content` 兼容 `.text` 和 `.content`，避免不同模型/消息对象取文本时崩。
- `_chinese_to_int` 先试 `int()`，失败查中文数字表；再失败返回 1（不是 0），保证题号至少有值。`"十一"` 这种复合中文数字不在表里，会返回 1，这是解析的边界。

## 二、节点 1：`parse_word` — 解析学员作答 Word

### 核心同步函数 `_sync_parse_word`（L92–240）

Word 的 `.docx` 本质是 zip + XML，`python-docx` 的读取是同步阻塞 I/O，所以放在线程池里执行。解析器是一个**逐段状态机**，五个分支：

| 分支 | 条件 | 行为 |
|---|---|---|
| ① 空行 | `not para_text` | 代码块内保留空行；否则跳过 |
| ② 题目头 | 正则匹配 | 保存上一题，初始化新题 |
| ③ 代码围栏 | `para_text.startswith("```")` | 翻转 `in_code_block`；关闭时保存代码答案并标记 `is_code=True` |
| ④ 代码内容 | `in_code_block` | 保留原始缩进 `para.text`，追加到 `code_buffer` |
| ⑤ 普通答案 | 其他 | 跳过模板行，处理"答："前缀，追加答案行 |

题目头正则：

```python
is_question_header = re.match(
    r"^(第?\s*[一二三四五六七八九十\d]+"
    r"\s*[题、。.]|Q\.?\s*\d+|题目\s*\d+)",
    para_text,
    re.IGNORECASE,
)
```

支持"第1题""第一题""1." "Q.3" "题目5"等。**它只要求行首是"数字 + 题/、/。"，所以一条普通答案如果写成"1. 首先……"，也会被当成新题目。** 这会把上一题的答案截断、把后续内容归到错误题号；是否需要这么宽松取决于 Word 模板，按代码推导这是真实边界。

读新题目头时：

1. 如果 `current_question` 非空，先把暂存区拼成 `student_answer`：
   - 非代码题且 `in_code_block` → 用 `code_buffer`；
   - 非代码题且不在代码块 → 用 `current_answer_lines`；
   - 代码题（`is_code=True`）→ 不重新拼，关闭围栏时已经存过。
2. 把上一题 append 到 `parsed_questions`。
3. 用 `re.search(r"[一二三四五六七八九十\d]+", para_text)` 取题号，`_chinese_to_int` 转 int；取不到就用 `len(parsed_questions)+1`。
4. 初始化 `{question_no, header_text, student_answer: ""}`，清空 `current_answer_lines/code_buffer`，`in_code_block=False`。

代码围栏分支：

```python
elif para_text.startswith("```"):
    in_code_block = not in_code_block
    if not in_code_block and current_question:
        current_question["student_answer"] = "\n".join(code_buffer).strip()
        current_question["is_code"] = True
```

- 打开围栏只翻转开关；
- 关闭围栏才把 `code_buffer` 写入答案并标记 `is_code`；
- 围栏内的内容用 `para.text`（未 strip），保留缩进；
- 空行在代码块内会 append `""`，保留函数之间的空行。

普通答案分支：

- 跳过以"作答区""请在此处"开头的模板行；
- 识别"答：""答:""Answer:"前缀，取冒号后的内容；冒号后为空则不存；
- 不是前缀行 → 整行存入 `current_answer_lines`。

循环结束后还要**手动保存最后一题**（L227–238）：最后一题后面没有"下一题"触发保存；如果代码围栏没关，用 `code_buffer` 兜底。

**一个不一致点：** 如果学员开了代码围栏但没关，下一题头出现时，上一题会被拼成 `code_buffer` 的内容，但不会设置 `is_code=True`。后续 `load_questions_meta` 不读 `is_code`，题型以 DB 的 `question_type` 为准，所以这个标记目前不影响批改；如果未来用 `is_code` 做分支，要注意这个缺口。

### 节点入口 `parse_word_node`（L246–286）

```python
word_path = state["word_file_path"]
try:
    loop = asyncio.get_running_loop()
    parsed_questions = await loop.run_in_executor(
        None, _sync_parse_word, word_path)
    logger.info("parse_word.done", file=word_path,
                questions_found=len(parsed_questions))
    return {"parsed_questions": parsed_questions}
except Exception as e:
    logger.error("parse_word.failed", error=str(e), file=word_path)
    return {"parsed_questions": []}
```

**执行前。** `word_file_path` 必须存在；API 上传后写入临时目录。

**执行后。** 写入 `parsed_questions`；每条只有 `question_no/header_text/student_answer`（可能还有 `is_code`）。

**异常/降级。** 文件不存在、不是 .docx、python-docx 解析失败都会被 catch，返回空列表，**不写错误字段、不中断图**。后续 `load_questions_meta` 会用 DB 题目补全，学员答案全为空。教师最终看到的是"客观题全错、简答题未作答"的报告，除非人工核对，否则不知道是解析失败。这是"优雅降级"的代价。

## 三、节点 2：`load_questions_meta` — 合并 DB 题目元数据

**执行前。** `exam_id`、`parsed_questions`（可能为空）。

**第一步：查题目。**

```sql
SELECT id, question_no, question_type, content,
       correct_answer, score, knowledge_tag
FROM questions
WHERE exam_id = :exam_id
ORDER BY question_no
```

**注意：没有 `tenant_id` 过滤。** `questions` 表有 `tenant_id` 字段，但这里只按 `exam_id` 查。`exam_id` 是 UUID 主键，理论上全局唯一，所以实际隔离通常够用；但多租户防御少了一层。是否出问题取决于 `exam_id` 是否可能跨租户复用/伪造，按代码推导这是隔离缺口。

**第二步：查得分点。** 先收集 `question_ids`，动态生成占位符：

```python
param_names = [f":qid_{i}" for i in range(len(question_ids))]
qid_params = {f"qid_{i}": qid for i, qid in enumerate(question_ids)}
sp_result = await session.execute(
    text(f"""
        SELECT id, question_id, point_desc, point_score
        FROM scoring_points
        WHERE question_id IN ({", ".join(param_names)})
          AND is_active = TRUE
        ORDER BY question_id, id
    """),
    qid_params,
)
```

- 占位符数量由题目数决定，值全部走绑定参数；f-string 只拼占位符名，不拼用户输入，所以没有 SQL 注入。
- 只取 `is_active=TRUE` 的得分点；停用的不参与评分。
- 没有得分点的题（客观题/代码题常见）返回空列表。

**第三步：按 `question_id` 聚合得分点。**

```python
sp_by_question.setdefault(qid, []).append({
    "id": str(sp["id"]),
    "desc": sp["point_desc"],
    "score": sp["point_score"],
})
```

**第四步：以 DB 题目为主，合并学员答案。**

```python
parsed_by_no = {p["question_no"]: p for p in parsed}
for q in questions:
    q_no = q["question_no"]
    merged_questions.append({
        "question_id": str(q["id"]),
        "question_no": q_no,
        "question_type": q["question_type"],
        "content": q["content"],
        "student_answer": parsed_by_no.get(q_no, {}).get("student_answer", ""),
        "correct_answer": q["correct_answer"] or "",
        "scoring_points": sp_by_question.get(str(q["id"]), []),
        "full_score": q["score"],
        "knowledge_tag": q["knowledge_tag"] or "",
    })
return {"parsed_questions": merged_questions}
```

- **DB 是题目的唯一真相**：DB 有几题就批几题；Word 里多出来的题目会被忽略。
- 学员答案按 `question_no` 匹配；解析失败/题号错位 → 空串。
- `correct_answer`、`knowledge_tag` 的 None 转空串；`full_score` 直接用 DB 的 `score`。
- **整个节点没有 try/except**：DB 连接失败、SQL 错误会直接抛出，图执行失败；后台任务回调会把 `exam_submissions.status` 从 `ai_processing` 回滚为 `submitted`（`v1/exam.py` 的 `_cleanup`，按代码推导）。

**执行后。** `parsed_questions` 被覆盖成"DB 题目 + 学员答案 + 得分点 + 满分 + 知识点"的完整列表，后续三轨都从这里读。

## 四、第一轨：客观题规则引擎（L396–449）

### 答案标准化 `_normalize_answer`

```python
cleaned = answer.upper().replace(" ", "").replace("，", "").replace(",", "")
return "".join(sorted(cleaned))
```

- 统一大写：`a` → `A`；
- 去掉英文空格、中文逗号、英文逗号；
- 字符排序：`"BA"` → `"AB"`，多选题选项顺序无关。

**没有处理的分隔符：** `、`、`；`、`;`、换行、括号等；`"A、B"` 不会变成 `"AB"`，会保持 `"A、B"`（排序后 `、AB`），与标准答案 `"AB"` 不相等。标准答案和学员答案如果用了不同分隔符，会误判。重复选项也有影响：`"AAB"` ≠ `"AB"`。

### 逐题批改 `_run_objective_track`

```python
for q in questions:
    student_ans = _normalize_answer(q["student_answer"])
    correct_ans = _normalize_answer(q["correct_answer"])
    is_correct = (student_ans == correct_ans)
    results.append({
        "question_id": q["question_id"],
        "question_no": q["question_no"],
        "question_type": q["question_type"],
        "knowledge_tag": q.get("knowledge_tag", ""),
        "content": q.get("content", ""),
        "student_answer": q["student_answer"],
        "correct_answer": q["correct_answer"],
        "is_correct": is_correct,
        "score": q["full_score"] if is_correct else 0,
        "full_score": q["full_score"],
        "needs_review": False,
        "ai_feedback": "正确" if is_correct else f"正确答案：{q['correct_answer']}",
    })
```

- 全对给满分，错给 0，**没有部分分**；
- `needs_review` 固定 False（客观题不需要人工复核）；
- 函数声明为 `async` 但内部没有 `await`，只是为了在 `asyncio.gather` 里和其他两轨统一接口；
- 题型由调用方过滤，只会收到 `single_choice/multi_choice/judge`。

## 五、第二轨：简答题 LLM 评分（L455–620）

### 单题：`_review_one_subjective`（L455–550）

**输入。** `q` 是 `load_questions_meta` 合并后的题目字典。

**第一步：格式化得分点。**

```python
scoring_points_text = "\n".join([
    f"  {i + 1}. [{sp['score']}分] {sp['desc']}"
    for i, sp in enumerate(q["scoring_points"])
]) or "  （无预设得分点，请综合评分）"
student_answer_text = q["student_answer"] or "（学员未作答）"
```

没有得分点时给兜底文案，避免 LLM 收到空列表后无法逐点评分。

**第二步：Think（可选）。**

```python
reasoning_trace = ""
try:
    think_prompt = SUBJECTIVE_THINK_PROMPT.format(...)
    think_llm = get_llm("exam_subjective", temperature=0)
    think_resp = await think_llm.ainvoke([HumanMessage(content=think_prompt)])
    reasoning_trace = _get_message_content(think_resp).strip()
except Exception as e:
    logger.warning("subjective_think.failed", error=str(e))
```

Think 失败只记日志，`reasoning_trace=""`，评分继续。

**第三步：结构化评分。**

```python
review_prompt = SUBJECTIVE_REVIEW_PROMPT.format(...) + think_context
structured_llm = get_structured_llm("exam_subjective", SubjectiveReviewResult)
result = None
for attempt in range(2):
    result = await structured_llm.ainvoke([
        SystemMessage(content=SYSTEM_PROMPT),
        HumanMessage(content=review_prompt),
    ])
    if result is not None:
        break
    logger.warning("subjective_review.none_retry", ...)
if result is None:
    raise ValueError(...)
```

- 最多 2 次；`None` 表示结构化输出失败（DeepSeek 偶发无效 tool_call JSON）。
- 两次都失败 → 抛 `ValueError`，由 `_run_subjective_track` 捕获。

**第四步：组装结果。**

```python
return {
    "question_id":    q["question_id"],
    "question_no":    q["question_no"],
    "question_type":  "short_answer",
    "knowledge_tag":  q.get("knowledge_tag", ""),
    "content":        q.get("content", ""),
    "student_answer": q["student_answer"],
    "score":          result.total_score,
    "full_score":     result.full_score,
    "needs_review":   result.confidence < 0.7,
    "confidence":     result.confidence,
    "ai_feedback":    result.overall_comment,
    "point_results":  [p.model_dump() for p in result.point_results],
}
```

**数值风险（按代码推导，未实测模型输出）：**

- `total_score` 没有 `0 <= score <= full_score` 的裁剪/校验，模型给超满分或负数会原样进入聚合；
- `full_score` 用的是模型返回的 `result.full_score`，不是题目字典的 `q["full_score"]`；如果模型写错满分，聚合的总满分也会错；
- `confidence` 没有范围校验，`confidence=2.0` 不会触发复核；
- `needs_review` 只看 `< 0.7`，不检查得分点明细是否为空、总分是否等于各点之和。

### 整轨：`_run_subjective_track`（L552–620）

```python
GROUP_SIZE = 3
groups = [questions[i: i+GROUP_SIZE]
          for i in range(0, len(questions), GROUP_SIZE)]

all_results = []
for group in groups:
    group_results = await asyncio.gather(
        *[_review_one_subjective(q) for q in group],
        return_exceptions=True,
    )
    for q, result in zip(group, group_results):
        if isinstance(result, Exception):
            logger.warning("subjective_track.question_failed", ...)
            all_results.append({
                "question_id": q["question_id"],
                "question_no": q["question_no"],
                "question_type": "short_answer",
                "knowledge_tag": q.get("knowledge_tag", ""),
                "content": q.get("content", ""),
                "student_answer": q["student_answer"],
                "score": 0,
                "full_score": q["full_score"],
                "needs_review": True,
                "confidence": 0.0,
                "ai_feedback": "AI评分失败，已标记需教师人工批改",
                "point_results": [],
            })
        else:
            all_results.append(result)
```

**并行策略：** 每 3 题一组，组内 `gather` 并行，组间顺序执行。目的是避免一次发几十个 LLM 请求触发限流。

**失败降级：** 单题异常 → 生成占位结果，`score=0`、`needs_review=True`、`confidence=0.0`，题目不丢失。`return_exceptions=True` 保证一题失败不会炸掉整组。

**注意：** 占位的 0 分会进入 `aggregate_results` 的总分；虽然 `needs_review=True` 提醒教师，但前端如果只看总分，会显示一个偏低的分数。更合理的做法是占位分不参与总分或以 `None` 表示未批改；当前没有。

## 六、第三轨：代码题 LLM 评分（L626–735）

### 单题：`_review_one_code`（L642–685）

```python
student_code = q["student_answer"]
reference_solution = q.get("correct_answer", "") or ""
feedback, score, confidence = await _llm_code_review(
    question_content=q["content"],
    student_code=student_code,
    full_score=q["full_score"],
    reference_solution=reference_solution,
)
return {
    "question_id": q["question_id"],
    "question_no": q["question_no"],
    "question_type": "code",
    "knowledge_tag": q.get("knowledge_tag", ""),
    "content": q.get("content", ""),
    "student_answer": student_code,
    "score": score,
    "full_score": q["full_score"],
    "confidence": confidence,
    "needs_review": confidence < 0.7,
    "quality_feedback": feedback,
    "ai_feedback": "\n".join(feedback),
}
```

**没有 try/except。** `_llm_code_review` 如果因网络/限流抛异常，会一路冒到 `_run_code_track`。

### LLM 调用与解析：`_llm_code_review`（L688–735）

```python
prompt = CODE_REVIEW_PROMPT.format(
    question=question_content,
    reference_solution=reference_solution or "（无参考实现，仅按代码本身评估）",
    code=student_code or "（未提交代码）",
    full_score=full_score,
)
llm = get_llm("exam_code")
response = await llm.ainvoke([
    SystemMessage(content=SYSTEM_PROMPT),
    HumanMessage(content=prompt),
])

raw = _get_message_content(response).strip().replace(
    "```json", "").replace("```", "").strip()
try:
    data = json.loads(raw)
    feedback = data.get("feedback", [])
    score = min(int(data.get("score", 0)), full_score)
    confidence = float(data.get("confidence", 0))
except Exception:
    feedback = ["代码评估结果解析失败，请教师人工复核"]
    score = 0
    confidence = 0.0
return feedback, score, confidence
```

- 剥掉 ```` ```json ```` 和 ```` ``` ```` 围栏，兼容模型多带的代码块标记；
- 解析失败 → 0 分、0 置信度、固定评语，`needs_review=True`；
- `score` 只做了 `min(..., full_score)` **封顶**，没有 `max(0, ...)` 兜底；模型给负数会保留负数。`int("7分")` 会抛异常，走解析失败分支；
- `confidence` 没有 `[0,1]` 裁剪；`confidence=2` 不会触发复核；
- `feedback` 期望 `list[str]`，如果模型返回字符串，`"\n".join(feedback)` 会把字符串按字符拼接；没有类型校验。

### 整轨：`_run_code_track`（L626–639）

```python
if not questions:
    return []
results = []
for q in questions:
    results.append(await _review_one_code(q))
return results
```

- 代码题数量通常少，顺序执行，不并行；
- **没有单题 try/except**：如果第 1 题 LLM 调用抛异常，循环立即中断，第 2 题不会执行；异常冒到 `run_three_tracks`，整条代码轨的结果被置为 `[]`，**连第 1 题之前已经 append 的结果也丢掉**（因为函数没有正常返回列表）。这是与简答题"单题占位"最大的不同。

## 七、节点 3：`run_three_tracks` — 三轨并行批改（L744–839）

**执行前。** `parsed_questions`（DB 题目 + 学员答案）。

**按题型分堆：**

```python
objective_qs = [q for q in questions
                if q["question_type"] in ("single_choice","multi_choice","judge")]
subjective_qs = [q for q in questions if q["question_type"] == "short_answer"]
code_qs = [q for q in questions if q["question_type"] == "code"]
```

题型不在四类里的题目会被静默丢弃（例如未来新增 `fill_blank` 但没改这里）；`questions` 表的 CHECK 约束目前只允许这五种，所以正常不会出现第六种。

**三轨并行：**

```python
raw = await asyncio.gather(
    _run_objective_track(objective_qs),
    _run_subjective_track(subjective_qs),
    _run_code_track(code_qs),
    return_exceptions=True,
)

objective_results = raw[0] if not isinstance(raw[0], Exception) else []
subjective_results = raw[1] if not isinstance(raw[1], Exception) else []
code_results = raw[2] if not isinstance(raw[2], Exception) else []
```

- `return_exceptions=True`：某一轨抛异常不会中断其他轨；
- 异常轨 → 空列表，只记 `three_tracks.{name}_failed` 日志；
- **不写 `fallback_used`、不写 `needs_teacher_review`**，所以 State 里看不出"某一轨失败了"。

**执行后。** 返回 `{objective_results, subjective_results, code_results}`。三轨各自的结果列表会被聚合节点合并。

**关键后果：** 如果代码轨因一个 LLM 异常整体失败，`code_results=[]`，所有代码题从报告里消失；`aggregate_results` 的 `full_score` 只累加剩下的题，满分变小，得分率可能反而好看。如果三轨都返回空（例如 DB 合并后题目列表为空，或三轨都因缺少字段/异常被置空），`aggregate_results` 得到 `by_question=[]`，`analyze_weak_points` 会把"没有失分题"误判成"全部答对"（见下一节）。按代码推导，这是真实的降级盲区。

## 八、节点 4：`aggregate_results` — 汇总预批改（L845–899）

```python
all_results = (
    state.get("objective_results", [])
    + state.get("subjective_results", [])
    + state.get("code_results", [])
)
all_results.sort(key=lambda x: x.get("question_no", 0))

total_score = sum(r.get("score", 0) for r in all_results)
full_score = sum(r.get("full_score", 0) for r in all_results)
score_rate = round(total_score / full_score, 4) if full_score > 0 else 0.0
needs_review_count = sum(1 for r in all_results if r.get("needs_review", False))

summary = {
    "total_score": total_score,
    "full_score": full_score,
    "score_rate": score_rate,
    "needs_review_count": needs_review_count,
    "by_question": all_results,
}
return {"pre_review_summary": summary}
```

**执行前。** 三轨结果列表（可能有空列表）。

**执行后。** `pre_review_summary`；`by_question` 是排序后的混合列表。

**注意：**

- `full_score` 是"参与批改的题目的满分之和"，不是试卷配置的满分；缺轨/缺题会让满分缩水。
- `score_rate` 是 `total_score / full_score`，满分 0 时给 0。
- `needs_review_count` 统计客观题（False）+ 简答/代码（可能 True）的总数。
- 没有校验"批改题目数 == DB 题目数"；教师看到的是"已批改的部分"。

## 九、节点 5：`analyze_weak_points` — 薄弱点分析（L905–1102）

**执行前。** `pre_review_summary.by_question`、`submission_id`。

**第一步：筛失分题。**

```python
all_results = state.get("pre_review_summary", {}).get("by_question", [])
wrong_questions = [
    r for r in all_results
    if r.get("score", 0) < r.get("full_score", 1)
]
if not wrong_questions:
    return {
        "weak_points": [],
        "weak_points_summary": "本次试卷全部答对，表现优秀！",
    }
```

**这里有一个重要误判：** `by_question=[]`（没有任何批改结果）也会进入 `not wrong_questions`，返回"全部答对，表现优秀！"。三轨全失败、DB 没题目、解析/合并异常导致空结果时，教师会看到表扬而不是"没有批改结果"。这是按代码推导的行为，是否触发取决于上游是否产出空列表。

**第二步：规则聚合（有标签的失分题）。**

```python
tagged = [r for r in wrong_questions if r.get("knowledge_tag")]
untagged = [r for r in wrong_questions if not r.get("knowledge_tag")]

tagged_weak: dict[str, dict] = {}
for r in tagged:
    tag = r["knowledge_tag"]
    if tag not in tagged_weak:
        tagged_weak[tag] = {
            "tag": tag, "wrong_count": 0, "total_count": 0,
            "question_nos": [], "suggestion": "",
        }
    tagged_weak[tag]["wrong_count"] += 1
    tagged_weak[tag]["total_count"] += 1
    tagged_weak[tag]["question_nos"].append(r["question_no"])
```

**`total_count` 的语义偏差：** 循环只遍历 `tagged`（失分题），`total_count` 和 `wrong_count` 一起 +1，所以它等于错题数，不是该知识点在整张试卷里的总题数。字段名和 Prompt 描述都暗示"总题数"，实际不是。要修正，需要先遍历 `all_results` 建每个 tag 的总数，再统计失分。

**第三步：LLM 分析。**

```python
questions_for_llm = tagged + untagged
if questions_for_llm:
    wrong_desc = "\n".join([
        f"第{r['question_no']}题（{r['question_type']}，"
        f"{r['score']}/{r['full_score']}分）：\n"
        f"  题目：{r.get('content', '')[:200]}\n"
        f"  AI反馈：{r.get('ai_feedback', '')[:150]}"
        for r in questions_for_llm
    ])
    prompt = WEAK_POINTS_ANALYSIS_PROMPT.format(wrong_questions=wrong_desc)
    structured_llm = get_structured_llm("exam_subjective", WeakPointsReport)
    try:
        report = await structured_llm.ainvoke([
            SystemMessage(content=SYSTEM_PROMPT),
            HumanMessage(content=prompt),
        ])
        if report is None:
            raise ValueError("structured output returned None")
        llm_weak_points = [wp.model_dump() for wp in report.weak_points]
        llm_summary = report.overall_summary
    except Exception as e:
        logger.warning("analyze_weak_points.llm_failed", error=str(e))
        llm_summary = "薄弱点分析失败，请教师根据情况人工判断。"
```

- 有标签和无标签的失分题都给 LLM；
- 题目内容截 200 字、AI 反馈截 150 字；
- 结构化输出 `WeakPointsReport`；`None` 或异常 → 失败文案，规则结果保留；
- `llm_weak_points` 在 try 前初始化为 `[]`，避免异常分支未赋值。

**第四步：合并去重。**

```python
merged_tags = set(tagged_weak.keys())
final_weak_points = []
for llm_wp in llm_weak_points:
    tag = llm_wp.get("tag", "")
    if tag in tagged_weak:
        tagged_weak[tag]["suggestion"] = llm_wp.get("suggestion", "")
    elif tag not in merged_tags:
        final_weak_points.append(llm_wp)
        merged_tags.add(tag)

for wp in tagged_weak.values():
    if not wp["suggestion"]:
        wp["suggestion"] = f"建议重点复习 {wp['tag']} 相关知识点。"
    final_weak_points.append(wp)

final_weak_points.sort(key=lambda x: x.get("wrong_count", 0), reverse=True)
```

- LLM tag 已存在 → 只覆盖 `suggestion`，统计仍用规则值；
- 新 tag → 收录 LLM 的整个 dict（包括它推测的 `total_count`）；
- 规则 tag → 补默认建议；
- 按 `wrong_count` 降序。

**执行后。** `{weak_points: final_weak_points, weak_points_summary: llm_summary or "已完成薄弱点分析，请查看详情。"}`。

## 十、节点 6：`notify_teacher` — 推进到待审核（L1110–1129）

```python
async with AsyncSessionLocal() as session:
    async with session.begin():
        await session.execute(
            text("""
                UPDATE exam_submissions
                SET status = 'pending_review', updated_at = NOW()
                WHERE id = :submission_id
            """),
            {"submission_id": state["submission_id"]},
        )
logger.info("notify_teacher.done", ...)
return {"teacher_notified": True}
```

- 只更新状态，没有真正的邮件/站内信；
- 没有 `tenant_id` 过滤，也没有检查 `rowcount`；submission 不存在时 UPDATE 影响 0 行，仍返回 True；
- 没有 try/except，DB 异常会抛出，图在 `interrupt` 之前失败；后台任务回调会把状态从 `ai_processing` 回滚为 `submitted`。

## 十一、节点 7：`teacher_review` — Human-in-the-Loop 暂停（L1135–1172）

```python
display_data = {
    "submission_id": state["submission_id"],
    "student_id": state["student_id"],
    "pre_review_summary": state.get("pre_review_summary", {}),
    "weak_points": state.get("weak_points", []),
    "weak_points_summary": state.get("weak_points_summary", ""),
    "message": "请检查AI预批改结果和知识薄弱点分析，确认无误后点击发布。",
}
teacher_decision = interrupt(display_data)
logger.info("teacher_review.resumed", ...,
            action=teacher_decision.get("action", "unknown"))
return {"teacher_decision": teacher_decision}
```

**执行前。** 汇总、薄弱点、submission/student ID 都已写入。

**暂停。** `interrupt(display_data)` 第一次执行会触发 LangGraph 暂停，State 存 checkpoint，`display_data` 暴露给外部（教师查看）。没有 `try/except`，这是受控暂停，不是异常。

**恢复。** 教师 `/confirm` 传 `Command(resume=decision)`；`interrupt()` 返回 `decision`，节点继续，写 `teacher_decision`。

**异常边界：** 如果 resume 值是 `None` 或非 dict，`teacher_decision.get(...)` 会在日志行抛 `AttributeError`；API 正常传 dict，所以这是防御性缺口。

## 十二、节点 8：`apply_teacher_decision` — 合并教师决策（L1186–1243）

**执行前。** `teacher_decision`、`pre_review_summary.by_question`。

```python
decision = state.get("teacher_decision", {})
action = decision.get("action", "approve")
modifications = decision.get("modifications", [])
all_results = list(state.get("pre_review_summary", {}).get("by_question", []))

for r in all_results:
    r["final_score"] = r.get("score", 0)
```

**浅拷贝的副作用：** `list(...)` 只复制列表，不复制元素 dict；给 `r["final_score"]` 赋值会同时改到 `pre_review_summary.by_question` 里的同一批 dict。也就是说，这个节点不仅写 `final_results`，还**原地修改了 `pre_review_summary`**。如果后续/重试再次读取 `pre_review_summary`，会看到 `final_score` 字段；当前流程只读一次，所以没出问题，但这是隐式状态污染。

**`approve`：** 不做额外修改，`final_score` 已经等于 AI 的 `score`。

**`modify` 且 `modifications` 非空：**

```python
id_to_idx = {r["question_id"]: idx for idx, r in enumerate(all_results)}
for mod in modifications:
    qid = mod.get("question_id")
    if qid in id_to_idx:
        idx = id_to_idx[qid]
        if "new_score" in mod:
            all_results[idx]["teacher_score"] = mod["new_score"]
            all_results[idx]["final_score"] = mod["new_score"]
        if "comment" in mod:
            all_results[idx]["teacher_comment"] = mod["comment"]
        all_results[idx]["reviewed_by"] = decision.get("teacher_id", "")
```

- 按 `question_id` 建索引，找不到就跳过（静默）；
- `new_score` 原样写入，没有范围校验（可以超过满分或为负）；
- `comment` 写 `teacher_comment`；
- `reviewed_by` 只给被修改的题写；未修改的题没有这个字段，但 `publish_results` 会用 decision 里的 `teacher_id` 统一写入 DB 的 `reviewed_by`。

**执行后。** `{"final_results": all_results}`。

## 十三、节点 9：`publish_results` — 写库发布（L1256–1385）

**执行前。** `final_results`、`submission_id`、`teacher_decision.teacher_id`、`weak_points`、`weak_points_summary`。

**事务内逐题写 `exam_reviews`：**

```python
async with AsyncSessionLocal() as session:
    async with session.begin():
        for r in final_results:
            await session.execute(
                text("""DELETE FROM exam_reviews
                        WHERE submission_id = :submission_id
                          AND question_id = :question_id"""),
                {"submission_id": submission_id, "question_id": r["question_id"]},
            )
            await session.execute(
                text("""INSERT INTO exam_reviews
                        (id, submission_id, question_id, question_type,
                         knowledge_tag, student_answer, ai_score, ai_feedback,
                         ai_raw_result, teacher_score, teacher_comment,
                         final_score, needs_review, reviewed_by, reviewed_at)
                        VALUES (...)"""),
                {
                    "id": str(uuid.uuid4()),
                    "submission_id": submission_id,
                    "question_id": r["question_id"],
                    "question_type": r["question_type"],
                    "knowledge_tag": r.get("knowledge_tag", ""),
                    "student_answer": r.get("student_answer", ""),
                    "ai_score": r.get("score", 0),
                    "ai_feedback": r.get("ai_feedback", ""),
                    "ai_raw_result": json.dumps(r),
                    "teacher_score": r.get("teacher_score"),
                    "teacher_comment": r.get("teacher_comment"),
                    "final_score": r.get("final_score", r.get("score", 0)),
                    "needs_review": r.get("needs_review", False),
                    "reviewed_by": teacher_id,
                },
            )
```

- **先删后插**：按 `(submission_id, question_id)` 删除旧记录再插入。即使 `exam_reviews` 没有 `(submission_id, question_id)` 唯一约束，重复发布也不会产生重复行；这是代码层幂等，不依赖 DB 约束。
- `ai_raw_result` 是整条结果 dict 的 JSON，包含 `score/point_results/quality_feedback` 等，便于审计；`json.dumps(r)` 要求所有值可序列化，当前字段都是 int/str/bool/list/dict。
- `ai_score` 用 `r["score"]`（AI 分），`final_score` 用教师改后的分；`teacher_score` 没改就是 `None`。
- `reviewed_by` 统一用 `teacher_id`（来自 decision），不是每条 dict 的 `reviewed_by`。

**更新 `exam_submissions`：**

```sql
UPDATE exam_submissions
SET status = 'published',
    published_at = NOW(),
    updated_at = NOW(),
    weak_points = :weak_points,
    weak_points_summary = :weak_points_summary
WHERE id = :submission_id
```

- `weak_points` 是 `json.dumps(weak_points)`，字符串写入 JSONB 列；按 asyncpg 默认 codec，字符串可作为 json/jsonb 参数（按驱动行为推导，未实测）。
- 没有 `tenant_id` 过滤；submission_id 是 UUID 主键，实际隔离通常够用。
- 整个事务：任一题插入失败 → 回滚，submission 状态不会变成 published。

**执行后。**

```python
total_final = sum(r.get("final_score", 0) for r in final_results)
full_score = sum(r.get("full_score", 0) for r in final_results)
return {
    "published": True,
    "structured_output": {
        "submission_id": submission_id,
        "final_score": total_final,
        "full_score": full_score,
        "score_rate": round(total_final / full_score, 4) if full_score else 0,
        "weak_points": weak_points,
        "weak_points_summary": state.get("weak_points_summary", ""),
        "published": True,
    },
}
```

注意 `full_score` 仍然来自 `final_results`（已批改题目），不是试卷配置；缺轨时同样会缩水。

## 十四、手测脚本（L1388–1413）

`if __name__ == "__main__"` 会先调用 `_sync_parse_word('../../../tmp/student_answer.docx')` 打印每道题的答案；`check_load_meta` 用固定 `exam_id` 调 `load_questions_meta_node`，但 `asyncio.run(check_load_meta())` 在最后被注释掉，不会自动执行。线上不会跑这段。

## 面试题

### 题 1 · Word 解析失败/题号误判，会怎样影响后续三轨和教师看到的报告？

**面试官问法。** `_sync_parse_word` 用什么规则识别题目头？如果学员答案里有一行"1. 首先……"，会发生什么？如果整个 Word 解析抛异常，`parse_word_node` 返回什么？`load_questions_meta` 拿到空列表后还会批改吗？教师最终看到的是"全错"还是"解析失败"？

**口述答案。** 题目头正则只要求行首是"数字 + 题/、/。"，所以"1. 首先……"会被当成新题目，上一题的答案被截断，后续内容归到错误题号。整个 Word 解析抛异常时，`parse_word_node` catch 后返回 `{"parsed_questions": []}`，图继续；`load_questions_meta` 以 DB 题目为主，按 `question_no` 找不到学员答案就填空串，仍返回完整题目列表；三轨照常批改，客观题全错、简答题按"（学员未作答）"评分。教师看到的是"全错/大量复核"的报告，而不是"解析失败"，因为 State 里没有错误字段。

**展开推导。**

1. 题目头正则：
   ```python
   r"^(第?\s*[一二三四五六七八九十\d]+\s*[题、。.]|Q\.?\s*\d+|题目\s*\d+)"
   ```
   `1.`、`2、`、`第一题`、`Q3`、`题目5` 都命中；它不区分"题目行"和"编号答案行"。
2. 命中题目头 → 先 flush 上一题，再初始化新题；如果这是答案行，上一题的答案会被提前截断，当前题的 `question_no` 可能是 1，和真实题号错位。
3. 解析异常 → `parse_word_node` 的 `except` 返回空列表；没有 `parse_error` 字段。
4. `load_questions_meta`：
   - `questions` 表按 `exam_id` 查全部题目；
   - `parsed_by_no` 为空 → 每题 `student_answer=""`；
   - 仍返回完整列表，后续三轨不跳过。
5. 客观题：空答案标准化为 `""`，与标准答案不等 → 0 分；
   简答题：`student_answer_text="（学员未作答）"`，LLM 可能 0 分；
   代码题：`code="（未提交代码）"`，LLM 可能 0 分。
6. 报告里没有"解析失败"标记；教师只能从"所有题都空/全错"推断。`needs_review` 可能为 True（简答/代码 confidence 低），但不是专门为解析失败设置的。

| 场景 | parsed_questions | 学员答案 | 批改结果 | 教师可见 |
|---|---|---|---|---|
| 正常 | 有题目 | 有 | 正常 | 正常 |
| 题号误判 | 题目数/题号错 | 错位/截断 | 部分题错配 | 分数异常，无提示 |
| 解析异常 | `[]` → DB 补全 | 全空 | 客观全错，简答/代码未作答 | 报告无错误字段 |

**递进追问。**

**追问 1 · 怎么让教师区分"学员没答"和"文件解析失败"？** 在 `parse_word_node` 的异常分支写一个 `parse_error` 字段（需要 ExamState 加字段），并在 `teacher_review.display_data` 里展示；或者比较"DB 题目数"和"解析出的题目数"，数量为 0/差异过大时标记异常。当前都没有。

**追问 2 · 题目头正则怎么改得更稳？** 可以要求题号后跟"题"字或固定模板（如"第X题"），不要把裸"1."当题目头；或者只在段落样式是标题/加粗时识别。代价是模板兼容性下降。更稳的做法是用 DB 的题号顺序解析，而不是从 Word 文本猜题号；当前没有。

**常见误答。** "解析失败会中断图，教师看到空报告。" 不会；节点吞异常返回空列表，图继续，教师看到的是"全错/未作答"的报告。

### 题 2 · 代码轨一个 LLM 异常，为什么所有代码题都消失？聚合后的得分率为什么可能变高？

**面试官问法。** `_run_code_track` 是顺序批改，没有单题 try/except。如果第 1 题 `_llm_code_review` 因网络异常抛错，第 2 题还会批吗？`run_three_tracks` 的 `asyncio.gather(return_exceptions=True)` 会怎么处理？`aggregate_results` 的 `full_score` 和 `score_rate` 会变成什么？如果三轨都失败，`analyze_weak_points` 会说什么？

**口述答案。** 第 2 题不会批；异常从 `_run_code_track` 冒出，`gather` 把整条代码轨的结果记为 `Exception`，`run_three_tracks` 把 `code_results` 置为 `[]`，连第 1 题之前可能已经 append 的结果也丢掉（函数没有正常返回列表）。`aggregate_results` 只累加剩下两轨的 `full_score`，满分变小；如果剩下题目的得分率更高，总 `score_rate` 会变高。如果三轨都失败，`by_question=[]`，`analyze_weak_points` 的 `not wrong_questions` 分支会返回"本次试卷全部答对，表现优秀！"，这是误判。

**展开推导。**

1. `_run_code_track`：
   ```python
   results = []
   for q in questions:
       results.append(await _review_one_code(q))
   return results
   ```
   没有 try；`_review_one_code` 调 `_llm_code_review`，`ainvoke` 异常直接冒泡，循环终止，函数不返回 `results`。
2. `run_three_tracks`：
   ```python
   raw = await asyncio.gather(
       _run_objective_track(...),
       _run_subjective_track(...),
       _run_code_track(...),
       return_exceptions=True,
   )
   code_results = raw[2] if not isinstance(raw[2], Exception) else []
   ```
   `raw[2]` 是异常对象 → `code_results=[]`；日志 `three_tracks.code_failed`；不写 `fallback_used`。
3. `aggregate_results`：
   - `all_results` 只含客观 + 简答；
   - `full_score` 只加这两轨的满分；
   - `score_rate = total_score / 缩小后的 full_score`，可能高于真实得分率。
4. `analyze_weak_points`：
   - 如果客观/简答也没有结果（三轨全失败），`by_question=[]`；
   - `wrong_questions=[]`；
   - 返回 `{"weak_points": [], "weak_points_summary": "本次试卷全部答对，表现优秀！"}`。
5. 对比简答轨：`_run_subjective_track` 用 `gather(return_exceptions=True)` + 单题占位，单题失败不会丢整轨；代码轨没有这层保护。

| 失败位置 | 结果 | 满分 | 报告 |
|---|---|---|---|
| 代码轨第 1 题异常 | `code_results=[]` | 缺代码题 | 代码题消失，得分率可能变高 |
| 简答轨单题异常 | 该题 0 分 + 复核 | 保留该题 | 题目仍在，标记复核 |
| 三轨全失败 | 三个空列表 | 0 | 误报"全部答对" |

**递进追问。**

**追问 1 · 怎么让代码轨也做到"单题失败不丢整轨"？** 在 `_run_code_track` 里对每题 try/except，失败时构造占位结果（`score=0`、`confidence=0.0`、`needs_review=True`、`ai_feedback="代码评分失败，需教师复核"`），继续下一题；这和简答轨的占位策略一致。还要考虑占位 0 分是否进入总分。

**追问 2 · 怎么避免"三轨全失败被当成全对"？** `analyze_weak_points` 应该区分"没有失分题"和"没有任何批改结果"：
- 如果 `by_question` 为空 → 返回"没有可分析的批改结果，请检查解析/批改流程"，而不是表扬；
- 或者 `aggregate_results` 写入 `question_count`/`failed_tracks`，让下游判断。
当前只检查 `wrong_questions`，无法区分。

**常见误答。** "`return_exceptions=True` 会让失败轨返回部分结果。" 不会；异常对象替换整个返回值，函数内部已经 append 的部分结果拿不到。

### 题 3 · 教师 `modify` 一道题，`final_results`、`exam_reviews`、`exam_submissions` 分别怎么变？

**面试官问法。** 教师在 `/confirm` 提交 `action="modify"`，`modifications=[{"question_id":"q1","new_score":8,"comment":"给分偏低"}]`。`teacher_review_node` 怎么把 decision 写进 State？`apply_teacher_decision_node` 改了哪些字段？`publish_results_node` 写 `exam_reviews` 时 `ai_score`、`teacher_score`、`final_score`、`reviewed_by` 分别是什么？重复发布会不会产生重复行？如果 `new_score=999` 会怎样？

**口述答案。** `teacher_review_node` 的 `interrupt(display_data)` 恢复后返回 decision，节点写 `teacher_decision=decision`。`apply_teacher_decision_node` 复制 `by_question`，每题 `final_score=score`；对 `q1` 写 `teacher_score=8`、`final_score=8`、`teacher_comment="给分偏低"`、`reviewed_by=teacher_id`；其他题只加 `final_score`。`publish_results` 对每题先删后插：`ai_score` 是原 AI 分，`teacher_score` 是 8（未改的题为 None），`final_score` 是 8（未改的题为 AI 分），`reviewed_by` 统一写 decision 的 teacher_id；`exam_submissions` 更新为 `status='published'`、`published_at=NOW()`、`weak_points` JSON。重复发布不会产生重复行，因为按 `(submission_id, question_id)` 先删后插。`new_score=999` 会原样写入，没有上限校验，最终 `final_score` 和总分都会超过满分。

**展开推导。**

1. `teacher_review_node`：
   ```python
   teacher_decision = interrupt(display_data)
   return {"teacher_decision": teacher_decision}
   ```
2. `apply_teacher_decision_node`：
   ```python
   decision = state.get("teacher_decision", {})
   action = decision.get("action", "approve")
   modifications = decision.get("modifications", [])
   all_results = list(state["pre_review_summary"]["by_question"])
   for r in all_results:
       r["final_score"] = r.get("score", 0)
   if action == "modify" and modifications:
       id_to_idx = {r["question_id"]: idx for idx, r in enumerate(all_results)}
       for mod in modifications:
           qid = mod.get("question_id")
           if qid in id_to_idx:
               idx = id_to_idx[qid]
               if "new_score" in mod:
                   all_results[idx]["teacher_score"] = mod["new_score"]
                   all_results[idx]["final_score"] = mod["new_score"]
               if "comment" in mod:
                   all_results[idx]["teacher_comment"] = mod["comment"]
               all_results[idx]["reviewed_by"] = decision.get("teacher_id", "")
   return {"final_results": all_results}
   ```
3. 浅拷贝副作用：`list(...)` 不复制 dict，`r["final_score"]` 会同时改 `pre_review_summary.by_question` 里的同一批 dict。
4. `publish_results_node`：
   - `teacher_id = state.get("teacher_decision", {}).get("teacher_id", "") or None`；
   - 对每题 `DELETE` 再 `INSERT`；
   - `ai_score = r.get("score", 0)`；`teacher_score = r.get("teacher_score")`；`final_score = r.get("final_score", r.get("score", 0))`；`reviewed_by = teacher_id`；
   - 更新 submission 状态/薄弱点；整个事务提交。
5. 重复发布：第二次先删同样 `(submission_id, question_id)` 的行再插，`exam_reviews` 保持每题一行；`exam_submissions` 再更新一次，`published_at` 刷新。
6. 越界分数：`apply` 不校验；`publish` 也不校验；`total_final` 直接 sum，`score_rate` 可能 >1。

| 字段 | AI 批改 | 教师 modify q1 | 写库 |
|---|---|---|---|
| `ai_score` | 原分 | 不变 | 原分 |
| `teacher_score` | 无 | 8 | 8 |
| `final_score` | 原分 | 8 | 8 |
| `teacher_comment` | 无 | "给分偏低" | 写入 |
| `reviewed_by` | 无 | teacher_id | 所有行 teacher_id |
| `weak_points` | 已算 | 不改 | JSON 写入 submission |

**递进追问。**

**追问 1 · 为什么 `apply_teacher_decision` 用浅拷贝，会有什么后果？** `all_results` 是新列表，但元素还是 `pre_review_summary.by_question` 里的 dict；写 `final_score` 会污染原汇总。当前流程只读一次，所以不影响结果；如果失败重试/二次审核再读 `pre_review_summary`，会看到上一次的 `final_score`/`teacher_score`。要隔离，应该 `copy.deepcopy` 或构造新 dict。

**追问 2 · 如果教师只改评语、不改分数，会怎样？** `modifications` 里只有 `comment`，`apply` 写 `teacher_comment` 和 `reviewed_by`，`final_score` 保持 AI 分；`publish` 的 `teacher_score` 是 None，`teacher_comment` 有值，`final_score` 是 AI 分。这是合理的"保留分数、补充评语"。

**常见误答。** "教师改了分，`ai_score` 也会跟着改。" 不会；`ai_score` 保留 AI 原始分，`teacher_score`/`final_score` 才是教师分，便于审计对比。
