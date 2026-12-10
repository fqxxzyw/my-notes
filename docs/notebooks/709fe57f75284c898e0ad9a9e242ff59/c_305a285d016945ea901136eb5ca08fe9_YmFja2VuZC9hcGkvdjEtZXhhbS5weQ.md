# backend/api/v1/exam.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/exam.py`，共 901 行。它在 `backend/api/router.py` 以 `/exam` 聚合，最终挂载在 `/api/v1` 下，共 6 个接口：

| 方法 | 路径 | 角色 | 作用 |
|---|---|---|---|
| POST | `/api/v1/exam/submit` | 学员 | 上传 `.docx`，启动后台三轨批改，返回 202 |
| GET | `/api/v1/exam/my-submissions` | 学员 | 本人最近 20 条提交摘要 |
| GET | `/api/v1/exam/my-submissions/{submission_id}` | 学员 | 未发布只给状态，已发布给逐题结果 |
| GET | `/api/v1/exam/pending-reviews` | 教师 | 本租户 `pending_review` 列表 + AI 预览 |
| GET | `/api/v1/exam/submissions/{submission_id}/review` | 教师 | 从 checkpoint 读完整 AI 预批改 |
| POST | `/api/v1/exam/submissions/{submission_id}/confirm` | 教师 | `Command(resume=...)` 恢复图并发布 |

前置知识：

- 批改由 LangGraph 图完成，本文件只负责「收请求 → 启动/恢复图 → 返回」。图的暂停点是 `teacher_review_node` 里的 `interrupt(display_data)`。
- 图在 `notify_teacher_node` 把数据库状态改成 `pending_review`，然后进入 `teacher_review` 暂停；教师确认后才由 `publish_results_node` 写 `published`（见 `backend/agents/exam/nodes.py` L1110–1129、L1252–1343）。
- 所有接口都 `Depends(get_current_user)`：无/坏 Token → 401。**本文件没有任何 `role` 判断**：教师接口只靠「知道 submission_id」和租户过滤，不校验调用者是不是教师。
- 请求体/表单由 FastAPI 校验：缺 `exam_id`、缺 `file`、`ConfirmRequest.action` 缺失 → 422，不进入函数体。

## 模块级图与后台任务（L38–49）

```python
_graph = build_exam_graph()

_background_tasks: set[asyncio.Task] = set()
```

**图只编译一次。** `build_exam_graph()` 在模块导入时执行，所有请求共用 `_graph`。`build_exam_graph()` 内部调用 `get_memory_saver("exam")`，checkpoint 按 `thread_id` 隔离，所以共用图对象不会串会话。

**一个按代码推导的重要后果。** `main.py` 在 L30 `from backend.api.router import api_router` 时就导入了本模块，而 `init_checkpoint_pool()` 要等 `lifespan` 才执行。因此导入本模块时 `_checkpoint_pool` 还是 `None`，`get_memory_saver("exam")` 会创建并缓存 `MemorySaver`；后续即使配置了 `LANGGRAPH_CHECKPOINT_URL`，这张图也已经绑定内存 saver。实际表现取决于导入顺序和部署方式：单进程重启后 checkpoint 丢失；多 worker 下不同进程各有一份。此结论是读代码推导，未实测。

**`_background_tasks` 的作用。** `asyncio.create_task()` 返回的 Task 如果没有任何强引用，可能被 GC 回收。这里用模块级 `set` 持有，任务完成回调里 `discard`。

## 学员提交 /submit（L65–327）

```python
@router.post("/submit", status_code=202)
async def submit_exam(
    exam_id: str      = Form(...),
    file:    UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
):
```

### 第 1–2 步：格式校验与暂存（L78–99）

```python
if not (file.filename or "").endswith(".docx"):
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="仅支持 .docx 格式",
    )

submission_id = str(uuid.uuid4())
student_id    = current_user["user_id"]
tmp_path      = os.path.join(tempfile.gettempdir(), f"{submission_id}.docx")

content = await file.read()
with open(tmp_path, "wb") as f:
    f.write(content)
```

**参数来源。** `exam_id` 来自 multipart 表单；`file` 来自文件字段；`student_id` 来自 JWT 解出的 `user_id`，不信任客户端传值。`submission_id` 是本文件生成的新 UUID，后续同时用作 DB 主键、`thread_id` 的一部分、临时文件名。

**状态码。** 后缀不是 `.docx` → 400（这里大小写敏感，`.DOCX` 也会被拒）。缺字段 → 422。文件先落临时目录，**没有大小上限**，`await file.read()` 会整份读进内存。

### 第 3 步：校验试卷存在（L105–126）

```python
exam_row = (await session.execute(
    text("SELECT id FROM exams "
         "WHERE id = :exam_id "
         "AND tenant_id = :tenant_id"),
    {"exam_id": exam_id,
     "tenant_id": current_user["tenant_id"]},
)).fetchone()

if not exam_row:
    if os.path.exists(tmp_path):
        os.remove(tmp_path)
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=(... "试卷 ID 不存在 ..."),
    )
```

**条件命中。** 只有「试卷 ID 存在且属于当前租户」才继续；否则 400（不是 404），并删除刚写的临时文件。数据库异常没有捕获，会变成 FastAPI 的 500。

### 第 4 步：重复提交判断（L130–160）

```python
row = (await session.execute(
    text("""
        SELECT id, status
        FROM exam_submissions
        WHERE exam_id = :exam_id
          AND student_id = :student_id
    """),
    {...},
)).fetchone()

if row:
    _existing_id, _existing_status = str(row[0]), row[1]
    if _existing_status in ("pending_review", "reviewed", "published"):
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该试卷已有待确认或已发布的批改结果，无法重新提交。",
        )
    existing_id = _existing_id
```

**三种结果。**

| 旧记录状态 | 行为 |
|---|---|
| `pending_review` / `reviewed` / `published` | 409，删临时文件，不写库 |
| `ai_processing` / `submitted` | 允许重提：记住 `existing_id`，稍后先删旧再插新 |
| 没有旧记录 | 直接插入 |

注意查询只按 `exam_id + student_id`，没有租户条件；但 `exam_id` 已在第 3 步按租户校验过，所以不会跨租户匹配到别人的试卷。

**并发窗口。** 「先查后插」之间没有锁；如果数据库没有 `(exam_id, student_id)` 唯一约束，两个并发请求可能都通过检查并各插一条。是否真的发生取决于表结构，按代码推导。

### 第 5 步：事务内删除旧记录并插入新记录（L164–193）

```python
async with AsyncSessionLocal() as session:
    async with session.begin():
        if existing_id:
            await session.execute(
                text("DELETE FROM exam_submissions WHERE id = :id"),
                {"id": existing_id},
            )
        await session.execute(
            text("""
                INSERT INTO exam_submissions
                    (id, tenant_id, exam_id, student_id, status, submitted_at)
                VALUES
                    (:id, :tenant_id, :exam_id, :student_id,
                     'ai_processing', NOW())
            """),
            {...},
        )
```

删除与插入在同一事务里，要么都成功，要么都回滚。新记录状态固定 `ai_processing`，表示 AI 正在批改。**落库结果**：`exam_submissions` 新增一行，主键为 `submission_id`。

### 第 6–7 步：运行配置与初始 State（L199–232）

```python
config = build_config(current_user["user_id"], submission_id)

initial_state = {
    "messages":           [],
    "student_id":         current_user["user_id"],
    "tenant_id":          current_user["tenant_id"],
    "session_id":         submission_id,
    "exam_id":            exam_id,
    "submission_id":      submission_id,
    "word_file_path":     tmp_path,
    "parsed_questions":   [],
    "objective_results":  [],
    "subjective_results": [],
    "code_results":       [],
    "pre_review_summary": {},
    "weak_points":        [],
    "weak_points_summary": "",
    "teacher_decision":   None,
    "final_results":      [],
    "structured_output":  None,
    "fallback_used":      False,
    "teacher_notified":   False,
    "published":          False,
}
```

`build_config(user_id, submission_id)` 生成 `thread_id = student_{user_id}_session_{submission_id}`，这正是教师确认时找回 checkpoint 的键。`session_id` 在这里等于 `submission_id`，不是前端会话。`word_file_path` 是 `parse_word_node` 要读的临时文件。

### 第 8 步：后台任务与完成回调（L236–310）

```python
def _on_task_done(t: asyncio.Task):
    _background_tasks.discard(t)
    task_failed = (
        not t.cancelled()
        and t.exception() is not None
    )
    ...
    if task_failed:
        async def _cleanup():
            try:
                async with AsyncSessionLocal() as db_sess:
                    async with db_sess.begin():
                        await db_sess.execute(
                            text("""
                                UPDATE exam_submissions
                                SET status = 'submitted', updated_at = NOW()
                                WHERE id = :sid
                                  AND status = 'ai_processing'
                            """),
                            {"sid": submission_id},
                        )
            ...
        cleanup_task = asyncio.ensure_future(_cleanup())
        _background_tasks.add(cleanup_task)
        cleanup_task.add_done_callback(_background_tasks.discard)
    if os.path.exists(tmp_path):
        os.remove(tmp_path)

task = asyncio.create_task(
    _graph.ainvoke(initial_state, config=config))
_background_tasks.add(task)
task.add_done_callback(_on_task_done)
```

**三种任务结局。**

| 图的结果 | `task_failed` | DB 状态 | 临时文件 |
|---|---|---|---|
| 跑到 `teacher_review` 的 `interrupt` | False（`ainvoke` 正常返回） | 已是 `pending_review`（`notify_teacher` 写的） | 删除 |
| 抛异常 | True | `ai_processing → submitted` | 删除 |
| 被取消（进程关闭等） | False（`cancelled()` 为真） | 保持 `ai_processing` | 删除 |

**为什么 reset 带 `status='ai_processing'`。** 防止误改教师已经确认/发布的记录。代价是：如果图在 `notify_teacher` 把状态改成 `pending_review` 之后、`interrupt` 之前失败，reset 条件匹配不到，记录会停在 `pending_review`，但 checkpoint 可能不完整。这是代码中的边界情况。

**取消不重置。** 任务被取消时 `task_failed` 为假，`ai_processing` 会保留；学员再次提交时，第 4 步把它当成「允许重提」，删除旧记录后重建。

### 202 响应（L321–327）

```python
return {
    "submission_id": submission_id,
    "status":        "ai_processing",
    "message": "试卷已提交，AI 正在批改中，完成后等待教师确认。",
}
```

请求立即返回 202，不等待批改完成。前端后续轮询 `/my-submissions/{id}`。

## 学员列表 /my-submissions（L337–378）

```python
SELECT es.id AS submission_id,
       e.title AS exam_title,
       es.exam_id, es.status,
       es.submitted_at
FROM exam_submissions es
LEFT JOIN exams e ON e.id = es.exam_id
WHERE es.student_id = :student_id
ORDER BY es.submitted_at DESC
LIMIT 20
```

只按 `student_id` 过滤，不按租户；`LEFT JOIN` 保证试卷被删后记录仍能列出，`exam_title` 为空时返回 `""`。`submitted_at` 用 `.isoformat()`，为空返回 `None`。数据库异常未捕获 → 500。

## 学员详情 /my-submissions/{id}（L395–538）

```python
SELECT id, status, weak_points, weak_points_summary
FROM exam_submissions
WHERE id = :sid AND student_id = :student_id
```

**404 条件。** 查不到（不存在或不属于本人）→ 404「提交记录不存在」。查到了但 `status != "published"` → 200，只返回 `{"submission_id", "status"}`，前端继续轮询。只有 `published` 才走 `exam_reviews JOIN questions` 读逐题结果。

**已发布的组装逻辑。**

```python
final = (
    r["final_score"]
    if r["final_score"] is not None
    else r["ai_score"]
)
...
"score": r["ai_score"],
"final_score": final,
...
total_score      += final or 0
full_score_total += r["full_score"] or 0
```

- `score` 是 AI 原始分；`final_score` 优先教师分，没有教师分才用 AI 分；总分用 `final_score` 累加。
- `full_score` 来自 `questions.score`，为空按 0。
- `score_rate = round(total_score / full_score_total, 4)`，分母为 0 时返回 0。
- `ai_raw_result` 可能是 JSON 字符串，解析失败降级为 `{}`；`point_results/quality_feedback` 从里面取。
- `weak_points` 只在是 `list` 时使用，否则 `[]`；`weak_points_summary` 为空串兜底。

**重要区别。** 未发布时**不返回** AI 分数；因为 AI 结果此时只在 checkpoint 里，还没写 `exam_reviews`，必须等教师确认发布。

## 教师待审 /pending-reviews（L557–665）

```python
SELECT es.id AS submission_id,
       es.student_id,
       u.username AS student_name,
       e.title    AS exam_title,
       es.submitted_at
FROM exam_submissions es
JOIN users u ON u.id = es.student_id
JOIN exams e ON e.id = es.exam_id
WHERE es.tenant_id = :tenant_id
  AND es.status = 'pending_review'
ORDER BY es.submitted_at DESC
```

**数据来自两处。** 列表和学员姓名/试卷标题来自数据库；AI 预批改摘要和薄弱点来自 checkpoint：

```python
pre_review = {"total_score": 0, "full_score": 0, "needs_review_count": 0}
weak_points = []
try:
    thread_id = await _get_thread_id(submission_id)
    config = {"configurable": {"thread_id": thread_id}, ...}
    snapshot = await _graph.aget_state(config)
    if snapshot and snapshot.values:
        sv = snapshot.values
        summary = sv.get("pre_review_summary", {})
        pre_review = {
            "total_score": summary.get("total_score", 0),
            "full_score": summary.get("full_score", 0),
            "needs_review_count": summary.get("needs_review_count", 0),
        }
        weak_points = sv.get("weak_points", [])
except Exception as _e:
    logger.warning(...)
```

**容错。** checkpoint 读不到只记 warning，列表仍返回 200，用全 0 默认值；`weak_points` 只截前 3 条给列表页。**N+1 查询。** 每条记录都调一次 `_get_thread_id`（查一次 DB）再 `aget_state`，记录多时开销线性增长。

**权限。** 只按 `tenant_id` 过滤，不检查 `role`，也不限制 `student_id`；同租户的任何已登录用户都能看到待审列表和学员用户名。

## 教师详情 /submissions/{id}/review（L679–729）

```python
config = {
    "configurable": {
        "thread_id": await _get_thread_id(submission_id)
    },
    ...
}

try:
    state_snapshot = await _graph.aget_state(config)
except Exception as e:
    raise HTTPException(
        status_code=404,
        detail="找不到该提交记录的批改状态：" f"{e}")

if (not state_snapshot or not state_snapshot.values):
    raise HTTPException(status_code=404, detail="批改尚未完成或记录不存在")

sv = state_snapshot.values
return {
    "submission_id": submission_id,
    "student_id": sv.get("student_id", ""),
    "pre_review_summary": sv.get("pre_review_summary", {}),
    "weak_points": sv.get("weak_points", []),
    "weak_points_summary": sv.get("weak_points_summary", ""),
}
```

**404 的两种条件。** `aget_state` 抛异常，或快照为空/没有 values。图还没跑到 `interrupt` 时，checkpoint 可能不完整，也会返回 404。

**没有数据库归属校验。** 函数不查 `exam_submissions` 是否属于当前租户/教师，只通过 `_get_thread_id` 间接拿 `student_id`。只要知道 `submission_id` 且该 thread 有 checkpoint，就能读到内容。

### `_get_thread_id`（L743–768）

```python
async def _get_thread_id(submission_id: str) -> str:
    from backend.core.memory import build_thread_id
    try:
        async with AsyncSessionLocal() as session:
            result = await session.execute(
                text("SELECT student_id FROM exam_submissions WHERE id = :sid"),
                {"sid": submission_id},
            )
            row = result.fetchone()
            if row:
                return build_thread_id(str(row[0]), submission_id)
    except Exception as e:
        logger.warning(...)
    return f"student_unknown_session_{submission_id}"
```

**为什么需要它。** checkpoint 的键是 `student_{student_id}_session_{submission_id}`，而 API 只有 `submission_id`，所以先查 DB 拿 `student_id` 再拼。**兜底的风险。** 查不到或异常时返回 `student_unknown_session_{id}`；这个 thread 几乎肯定没有 checkpoint，于是详情返回 404、确认大概率 500，而不是明确报「记录不存在」。

## 教师确认 /submissions/{id}/confirm（L791–899）

```python
class ConfirmRequest(BaseModel):
    action:        str
    modifications: list[dict] = []
```

```python
if req.action not in ("approve", "modify"):
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="action 只能为 approve 或 modify",
    )

thread_id = await _get_thread_id(submission_id)
...
decision = {
    "action":        req.action,
    "modifications": req.modifications,
    "teacher_id":    current_user["user_id"],
}

try:
    result = await _graph.ainvoke(
        Command(resume=decision),
        config=config
    )
except Exception as e:
    logger.error(...)
    raise HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail=f"发布失败：{e}",
    )
```

**`Command(resume=decision)` 的语义。** 图在 `teacher_review_node` 的 `interrupt(display_data)` 处冻结，state 存在 checkpoint；`Command(resume=decision)` 把 `decision` 作为 `interrupt()` 的返回值，从暂停点继续执行 `apply_teacher_decision → publish_results`，`publish_results_node` 把 `exam_submissions.status` 改成 `published` 并写 `weak_points`（节点代码 L1338–1343）。

**状态码。** `action` 不是 `approve/modify`（大小写敏感）→ 400。图恢复/发布异常 → 500，`detail` 带原始异常。成功 → 200：

```python
return {
    "submission_id": submission_id,
    "status": "published",
    "final_score": structured.get("final_score", 0),
    "full_score": structured.get("full_score", 0),
    "score_rate": structured.get("score_rate", 0),
    "weak_points": structured.get("weak_points", []),
    "weak_points_summary": structured.get("weak_points_summary", ""),
}
```

**缺少的校验。** 没有校验记录是否存在、是否属于当前租户、调用者是否教师、当前状态是否已发布。重复确认时，能不能再次 resume 取决于 checkpoint 的最终状态和 LangGraph 的行为（按代码推导/取决于实际运行）；代码本身没有幂等保护。`modifications` 的结构也只校验到「列表里的元素是 dict」，具体字段由 `apply_teacher_decision_node` 处理。

## 状态机与失败路径

**数据库状态流转（按本文件与节点代码）：**

| 阶段 | 写入者 | status |
|---|---|---|
| 提交成功 | `/submit` | `ai_processing` |
| 后台任务异常 | `_on_task_done` | `ai_processing → submitted` |
| 图跑到通知节点 | `notify_teacher_node` | `ai_processing → pending_review` |
| 教师确认发布 | `publish_results_node` | `pending_review → published` |
| 教师允许重提 | `/submit` | 旧行删除，新行 `ai_processing` |

**接口状态码汇总：**

| 场景 | 状态码/结果 |
|---|---|
| 缺表单字段/请求体字段 | 422 |
| 无/坏 Token | 401（所有接口） |
| 非 `.docx`、试卷不存在、`action` 非法 | 400 |
| 已有待确认/已审/已发布结果再提交 | 409 |
| 学员详情/教师详情找不到记录或快照 | 404 |
| 成功提交 | 202 |
| 成功查询/确认发布 | 200 |
| DB/图未捕获异常 | 500 |
| 403 | 本文件不产生（无角色校验） |

## 面试题

### 题 1 · 重复提交如何判断？为什么后台失败要把状态改回 `submitted`？

**面试官问法。** 同一个学员对同一张试卷重复调用 `/submit`，什么情况下返回 409，什么情况下允许重提？允许重提时旧记录怎么处理？后台批改任务抛异常后，`_on_task_done` 为什么要执行 `UPDATE ... SET status='submitted' WHERE status='ai_processing'`？如果任务是被取消的，会重置吗？

**口述答案。** 旧记录状态是 `pending_review/reviewed/published` 时返回 409，因为结果已经出来或已发布，不允许覆盖。状态是 `ai_processing/submitted` 时允许重提：在同一个事务里先 `DELETE` 旧行再 `INSERT` 新行，避免出现两条有效记录。后台任务抛异常时把 `ai_processing` 改回 `submitted`，让学员可以重新提交；`WHERE status='ai_processing'` 是为了防止误改教师已经推进到 `pending_review` 或已发布的记录。任务被取消时 `task_failed` 为假，不会重置，记录会停在 `ai_processing`，但下次重提会把它删掉。

**展开推导。**

1. 第 4 步按 `exam_id + student_id` 查旧记录，取 `id/status`。
2. 状态在 `{pending_review, reviewed, published}` → 删临时文件、抛 409。
3. 否则把 `existing_id` 带到第 5 步。
4. 第 5 步在 `session.begin()` 事务里删旧插新，新状态 `ai_processing`。
5. 后台任务失败 → 回调里异步执行 UPDATE，条件带 `status='ai_processing'`。
6. 取消（`cancelled()`）不算失败，不触发 UPDATE。

| 旧状态 | 提交结果 |
|---|---|
| `pending_review` | 409 |
| `reviewed` | 409 |
| `published` | 409 |
| `ai_processing` | 删旧插新 |
| `submitted` | 删旧插新 |
| 无记录 | 直接插入 |

**递进追问。**

**追问 1 · 如果图在 `notify_teacher` 之后、`interrupt` 之前失败，状态会回滚吗？** 不会。那时状态已经是 `pending_review`，reset 的 `WHERE status='ai_processing'` 匹配不到，记录会停在 `pending_review`，可能出现「待审列表有记录但 checkpoint 不完整」的情况。

**追问 2 · 两个请求同时提交会怎样？** 代码是「先查后插」，没有唯一约束或锁时可能都通过检查并插入两条；是否发生取决于表结构，按代码推导。

**常见误答。** 「失败后删除提交记录。」不会删除；只把状态改回 `submitted`，记录仍在，临时文件才删除。

### 题 2 · 教师待审和详情为什么从 checkpoint 读，而不是从数据库读？

**面试官问法。** `/pending-reviews` 和 `/submissions/{id}/review` 都调用 `_graph.aget_state(config)`。AI 预批改结果为什么不直接写数据库？如果 checkpoint 读不到会怎样？`_get_thread_id` 的兜底 `student_unknown_session_...` 会带来什么后果？

**口述答案。** 图在 `teacher_review_node` 的 `interrupt()` 处暂停，AI 结果此时只在 LangGraph checkpoint 里，还没写 `exam_reviews` 和最终状态；要等教师确认后 `publish_results_node` 才落库。所以教师预览必须读 checkpoint。读不到时待审列表用全 0 默认值继续返回 200，详情返回 404。`_get_thread_id` 查不到学员时拼一个 `student_unknown_session_{id}`，这个 thread 没有存档，详情会 404、确认会 500，错误信息不够明确。

**展开推导。**

1. 图链路：`notify_teacher` 写 DB `pending_review` → `teacher_review` `interrupt` 冻结 state。
2. 此时 `pre_review_summary/weak_points` 只在 checkpoint，不在 `exam_reviews`。
3. 列表先用 DB 查 `pending_review` 行，再逐条 `aget_state` 补预览。
4. 详情直接 `aget_state`，空快照 → 404。
5. 只有 `publish_results` 才把逐题结果写 `exam_reviews`、把提交状态写 `published`。
6. 若 saver 是进程内 `MemorySaver`，重启/多 worker 会读不到；若实际绑定的是 PG saver 则可能保留，取决于启动时的 saver 类型。

| 数据 | 来源 | 何时可读 |
|---|---|---|
| 待审列表/学员名 | `exam_submissions/users/exams` | 提交后 |
| AI 预批改摘要 | checkpoint | `interrupt` 后 |
| 逐题结果（学员） | `exam_reviews` | `published` 后 |
| 最终状态/薄弱点 | `exam_submissions` | `published` 后 |

**递进追问。**

**追问 1 · 为什么本模块的图可能总是 MemorySaver？** `_graph = build_exam_graph()` 在 import 时执行，早于 `lifespan` 里的 `init_checkpoint_pool()`；此时连接池为 `None`，saver 被创建并缓存为 MemorySaver。这是按导入顺序推导，未实测。

**追问 2 · 多 worker 部署下教师确认会怎样？** 如果 checkpoint 在某个 worker 的内存里，确认请求打到另一个 worker 就找不到存档，`Command(resume=...)` 可能报错 → 500。要稳定必须用共享的 PG checkpointer，并确保建图发生在连接池初始化之后。

**常见误答。** 「AI 批改完就写数据库了，教师只是改状态。」不是；逐题结果要等 `publish_results_node` 才写。

### 题 3 · `/confirm` 为什么用 `Command(resume=...)`？它有哪些缺口？

**面试官问法。** `confirm_review` 里 `_graph.ainvoke(Command(resume=decision), config=config)` 和普通 `ainvoke(initial_state)` 有什么区别？`action` 非法返回什么？图恢复失败返回什么？同一个 submission 确认两次会怎样？代码有没有校验调用者是教师、记录是否属于本租户？

**口述答案。** 普通 `ainvoke(state)` 是从头跑图；`Command(resume=decision)` 是告诉 LangGraph「用这个值作为 `interrupt()` 的返回值，从暂停点继续」，所以会接着跑 `apply_teacher_decision → publish_results`。`action` 不是 `approve/modify` 返回 400；恢复/发布异常被捕获后返回 500，`detail` 带异常。重复确认没有幂等保护，第二次能否成功取决于 checkpoint 最终状态和 LangGraph 行为。代码不校验角色、租户、记录存在性和当前状态，只靠 `_get_thread_id` 拼 thread。

**展开推导。**

1. `ConfirmRequest` 只约束 `action: str`、`modifications: list[dict]`；具体取值在函数里校验。
2. `_get_thread_id` 查 `student_id`，拼 `student_{id}_session_{submission_id}`。
3. `decision` 包含 `action/modifications/teacher_id`，作为 `interrupt()` 返回值。
4. 图继续执行，`publish_results_node` 写 `published`。
5. 异常统一转 500；成功从 `result["structured_output"]` 取汇总返回 200。
6. 没有 `WHERE status='pending_review'` 之类的前置检查，也没有 `role` 检查。

| 输入/状态 | 结果 |
|---|---|
| `action="approve"`，checkpoint 正常 | 200，状态 `published` |
| `action="APPROVE"` | 400 |
| `action="modify"`，`modifications=[]` | 200，按空修改处理（由节点决定） |
| 记录不存在/thread 无存档 | 大概率 500（按代码推导） |
| 已发布后再次确认 | 取决于 checkpoint/LangGraph，代码无幂等保证 |
| 非教师用户调用 | 只要认证通过就能调用（无角色校验） |

**递进追问。**

**追问 1 · 如何补幂等？** 先查 `exam_submissions.status`，只有 `pending_review` 才允许 resume；或用状态机条件更新占位，再执行图；重复请求直接返回已发布结果。

**追问 2 · `modifications` 里的 `question_id` 不存在会怎样？** API 不校验；由 `apply_teacher_decision_node` 决定忽略还是报错，最终可能体现在 500 或结果缺项，按节点实现推导。

**常见误答。** 「`Command(resume=...)` 会重新跑整张图。」不会；它从 `interrupt` 暂停点恢复，之前的节点不会重跑。
