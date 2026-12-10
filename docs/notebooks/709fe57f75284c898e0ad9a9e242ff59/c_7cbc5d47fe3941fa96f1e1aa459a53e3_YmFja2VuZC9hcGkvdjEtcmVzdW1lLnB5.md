# backend/api/v1/resume.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/resume.py`，共 378 行。它在 `backend/api/router.py` 以 `/resume` 聚合，最终挂在 `/api/v1` 下，共 4 个业务接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/v1/resume/upload` | 上传 PDF，202 立即返回 `review_id`，后台跑六维审查 |
| GET | `/api/v1/resume/reviews/{review_id}` | 查询 `processing/done/failed` 或 404 |
| DELETE | `/api/v1/resume/reviews/{review_id}` | 删除本人记录，204 或 404 |
| GET | `/api/v1/resume/reviews` | 本人最近 50 条审查摘要 |

文件末尾的 `if __name__ == '__main__'`（L269–370）是本地自测脚本，不是生产入口；被 `main.py` 导入时不会执行。

前置知识：

- 审查是异步任务：接口先写 `resume_reviews`（`status='processing'`），再用 `asyncio.create_task(graph.ainvoke(...))` 后台跑图，请求立即返回 202。
- 状态机只有三种：`processing → done` 或 `processing → failed`；`_mark_review_failed` 只更新仍为 `processing` 的记录。
- 所有接口 `Depends(get_current_user)`：无/坏 Token → 401。没有角色校验，也没有 403。
- 数据库查询都带 `student_id`，所以学员只能看到/删除自己的记录。

## 线程本地图与后台任务（L19–32）

```python
import threading
_graph_local = threading.local()

def _get_graph():
    if not hasattr(_graph_local, "graph"):
        _graph_local.graph = build_resume_graph()
    return _graph_local.graph

_background_tasks: set[asyncio.Task] = set()
RESUME_REVIEW_TIMEOUT_SECONDS = 15 * 60
```

**为什么用 `threading.local`。** 注释说是「每个线程一份独立的图实例，避免并发竞争」。注意这是**线程**本地，不是任务本地：asyncio 默认在同一个事件循环线程里跑协程，所以正常情况下同一 worker 仍共用一个图；真正隔离会话的是图的 checkpointer 按 `thread_id` 区分。是否真的做到多线程隔离，取决于是否用线程池跑同步代码或部署多个进程。

**懒加载的好处。** 与 exam/interview 在模块导入时编译不同，这里第一次请求才 `build_resume_graph()`，此时 `lifespan` 已经执行过 `init_checkpoint_pool()`，因此**可能**拿到 `AsyncPostgresSaver` 而不是 `MemorySaver`。这取决于启动顺序和配置，按代码推导。

**超时阈值。** 15 分钟；不是任务层的 `wait_for` 取消，而是查询接口发现 `processing` 超过 15 分钟时「补记」失败。

## 上传 /upload（L52–157）

```python
@router.post("/upload", status_code=202)
async def upload_resume(
    file: UploadFile = File(...),
    current_user: dict = Depends(get_current_user),
):
```

### 参数校验与文件读取（L58–71）

```python
if not file.filename.lower().endswith(".pdf"):
    raise HTTPException(status_code=400, detail="仅支持 PDF 格式")

review_id  = str(uuid.uuid4())
student_id = current_user["user_id"]
tenant_id  = current_user["tenant_id"]

MAX_PDF_SIZE = 20 * 1024 * 1024
file_bytes = await file.read()
if len(file_bytes) > MAX_PDF_SIZE:
    raise HTTPException(status_code=413, detail="文件过大，最大支持 20MB")
if not file_bytes:
    raise HTTPException(status_code=400, detail="上传文件为空")
```

**状态码与顺序。**

| 条件 | 状态码 |
|---|---|
| 缺 `file` 字段 | 422（FastAPI 校验，进函数前） |
| 无/坏 Token | 401（进函数前） |
| 后缀不是 `.pdf`（先 `.lower()`，`.PDF` 可通过） | 400 |
| 内容超过 20MB | 413 |
| 内容为空 | 400 |
| `file.filename` 为 `None` | `.lower()` 抛异常，500（代码未兜底） |

**先读后判大小。** `await file.read()` 会把整个文件读进内存再比较 20MB，不是流式限制；上传本身仍可能消耗内存。后缀校验在读取之前，所以非 PDF 不会读大文件。

### 暂存路径与数据库初始记录（L77–96）

```python
from backend.config import get_abs_path
tmp_path = get_abs_path(f"tmp/{review_id}_upload.pdf")

with open(tmp_path, "wb") as f:
    f.write(file_bytes)
...
async with AsyncSessionLocal() as session:
    await session.execute(
        text("""
            INSERT INTO resume_reviews (id, tenant_id, student_id, pdf_minio_path, status)
            VALUES (:id, :tenant_id, :student_id, :pdf_minio_path, 'processing')
        """),
        {"id": review_id, "tenant_id": tenant_id, "student_id": student_id,
         "pdf_minio_path": f"resumes/{student_id}/{review_id}.pdf"},
    )
    await session.commit()
```

**路径。** `get_abs_path` 只做「工程根 + 相对路径」的拼接（`backend/config.py` L17–22），**不会创建目录**。如果项目根下没有 `tmp/`，`open(..., "wb")` 会抛 `FileNotFoundError` → 500。这是环境相关的代码事实。

**`pdf_minio_path` 只是字符串。** 本文件没有真正上传 MinIO，写的是逻辑路径 `resumes/{student_id}/{review_id}.pdf`；图实际读的是 state 里的 `pdf_local_path`（临时文件）。

**落库。** 插入一行 `resume_reviews`，主键 `review_id`，状态 `processing`；失败会抛异常 → 500。此处没有 `thread_id` 列，线程号只在图的 config 里。

### 初始 State 与图配置（L99–147）

```python
initial_state = {
    "messages": [], "student_id": student_id, "tenant_id": tenant_id,
    "review_id": review_id, "pdf_minio_path": "", "pdf_local_path": tmp_path,
    "raw_text": "", "page_count": 0, "structured": None,
    "dimension_scores": [], "weighted_score": 0.0, "issues": [],
    "summary": None, "fallback_used": False, "structured_output": None,
}

graph = _get_graph()
config = {
    "configurable": {
        "thread_id": f"student_{student_id}_session_{review_id}",
    },
    "callbacks": [langfuse_handler],
    "metadata": {
        "langfuse_user_id": student_id,
        "langfuse_session_id": review_id,
    },
}
```

注意 `pdf_minio_path` 在 state 里是空串，`pdf_local_path` 才是临时文件；`thread_id` 用 f-string 手拼，没有调用 `build_config`，但格式与 `build_thread_id` 一致。

### 启动后台任务与 202 响应（L148–157）

```python
task = asyncio.create_task(graph.ainvoke(initial_state, config=config))
_background_tasks.add(task)
task.add_done_callback(_on_task_done)
logger.info("upload_resume.task_started", review_id=review_id)

return {
    "review_id": review_id,
    "status": "processing",
    "message": "简历已上传，正在审查中，预计 30-60 秒完成。",
}
```

**执行后状态。** HTTP 202 + `processing`；图在后台跑 `upload_to_minio（本地模式跳过）→ download_pdf（跳过）→ extract_text → ... → save_results`，成功时由 `save_results_node` 把 `resume_reviews` 更新为 `done` 并写 `scores/issues/summary`（`backend/agents/resume/nodes.py` L537–568）。图失败不会影响已经返回的 202，只会由回调把状态标成 `failed`。

### 完成回调（L107–135）

```python
def _on_task_done(t: asyncio.Task):
    _background_tasks.discard(t)
    if os.path.exists(tmp_path):
        try:
            os.remove(tmp_path)
        except OSError:
            pass
    mark_failed_msg = None
    if t.cancelled():
        mark_failed_msg = "审查任务被服务重启中断，请重试。"
        logger.warning(...)
    else:
        exc = t.exception()
        if exc:
            mark_failed_msg = f"审查任务执行失败：{exc}"
            logger.error(...)
    if mark_failed_msg:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(_mark_review_failed(review_id, mark_failed_msg))
        except RuntimeError:
            pass
```

**三种结局。**

| 任务结局 | 临时文件 | `resume_reviews` |
|---|---|---|
| 正常完成 | 删除 | `save_results` 已写 `done` |
| 抛异常 | 删除 | 异步 UPDATE `processing → failed` |
| 被取消（进程关闭等） | 删除 | 同上，`failed`，文案是「服务重启中断」 |

**`get_running_loop()` 的意义。** 回调在事件循环线程执行，能拿到运行中的 loop 才能 `create_task`；如果循环已关闭（服务退出），捕获 `RuntimeError` 后什么也不做，记录就停在 `processing`，只能靠查询接口的 15 分钟超时兜底。

**一个细节。** `loop.create_task(_mark_review_failed(...))` 返回的 Task 没有加进 `_background_tasks`，理论上有被 GC 提前回收的风险；实际影响取决于事件循环调度，按代码推导，未实测。

## 查询 /reviews/{review_id}（L160–220）

```python
SELECT id, status, scores, issues, summary, error_msg, created_at, updated_at
FROM resume_reviews
WHERE id = :review_id AND student_id = :student_id
```

**分支一：404。** 查不到（不存在或不属于本人）→ 404「审查记录不存在」。

**分支二：`processing`，带超时兜底。**

```python
last_ts = row["updated_at"] or row["created_at"]
if isinstance(last_ts, datetime):
    elapsed = (datetime.now(timezone.utc) - last_ts).total_seconds()
    if elapsed >= RESUME_REVIEW_TIMEOUT_SECONDS:
        timeout_msg = "审查任务超时或被中断，请重新上传后重试。"
        await _mark_review_failed(review_id, timeout_msg)
        return {"review_id": review_id, "status": "failed",
                "error_msg": timeout_msg}
return {"review_id": review_id, "status": "processing"}
```

- 用 `updated_at` 优先，没有再用 `created_at`；超过 15 分钟就**主动**把 `processing` 改成 `failed`，并立刻返回 `failed`。
- **时区风险。** `datetime.now(timezone.utc)` 是 aware；如果驱动返回 naive datetime，相减会抛 `TypeError` → 500。是否 aware 取决于列类型（`timestamptz`/`timestamp`）和驱动，按代码推导。
- 超时不是真正的取消：后台图可能还在跑。之后 `save_results_node` 的 UPDATE 只按 `id` 匹配，不看状态（节点 L541–548），可能把 `failed` 又覆盖成 `done`。这是代码层面的竞态。

**分支三：`failed`。**

```python
return {"review_id": review_id, "status": "failed",
        "error_msg": row.get("error_msg") or "审查任务失败，请重新上传。"}
```

**分支四：`done`。**

```python
scores_data = _to_dict(row["scores"])
return {
    "review_id": review_id, "status": "done",
    "weighted_score": scores_data.get("weighted_score", 0),
    "dimension_scores": scores_data.get("dimension_scores", []),
    "issues": _to_dict(row["issues"])
              if not isinstance(row["issues"], list)
              else row["issues"],
    "summary": _to_dict(row["summary"]),
}
```

`_to_dict` 的规则：`None → {}`；已经是 `dict/list` 就原样返回；否则 `json.loads`。`scores` 里存 `{weighted_score, dimension_scores}`，`issues` 是列表，`summary` 可能是对象或 `None`。如果 `scores` 是坏 JSON 字符串，`json.loads` 抛异常且未捕获 → 500。

## 删除 /reviews/{review_id}（L223–237）

```python
@router.delete("/reviews/{review_id}", status_code=204)
async def delete_review(...):
    result = await session.execute(
        text("""
            DELETE FROM resume_reviews
            WHERE id = :review_id AND student_id = :student_id
        """),
        {...},
    )
    await session.commit()
    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="记录不存在")
```

成功 → 204，无响应体；`rowcount == 0`（不存在或不是本人）→ 404。`WHERE` 带 `student_id`，所以不能删别人的记录，也不会出现 403。

**只删数据库行。** 临时 PDF 在后台任务完成时已经删除；如果任务还在跑，删除记录不会取消任务，任务结束后回调仍会尝试 UPDATE 一条已不存在的记录（`rowcount` 为 0，不报错）。

## 列表 /reviews（L240–266）

```python
SELECT id, status, created_at,
       (scores::jsonb ->> 'weighted_score')::float AS weighted_score
FROM resume_reviews
WHERE student_id = :student_id
ORDER BY created_at DESC
LIMIT 50
```

只返回摘要：`review_id/status/created_at/weighted_score`。`scores` 为 NULL 时 `weighted_score` 也是 `None`。`total` 是本次返回条数（最多 50），不是全表总数。`created_at` 用 `.isoformat()`，为空返回 `None`。

## 自测入口 `__main__`（L269–370）

这段不是线上逻辑，但能解释几个设计：

- 单独建 `FastAPI()`，只 `include_router(auth_router)` 和 `include_router(router, prefix="/resume")`，所以测试路径是 `/login`、`/resume/upload`，没有 `/api/v1`。
- 用 `httpx.ASGITransport` 在进程内发请求，先用 `student01/Student@123456` 登录拿 Bearer Token。
- 用 PyMuPDF 生成一个中文测试 PDF，上传后每 1 秒轮询，最多 60 次；然后验证非 PDF 400、无 Token 401、删除 204、删后查询 404。
- 最后启动 uvicorn。注意：它会先跑完整个自测再监听 8000 端口。

## 状态码与失败路径汇总

| 场景 | 结果 |
|---|---|
| 缺 `file` 字段 | 422 |
| 无/坏 Token | 401 |
| 非 `.pdf`（含空文件名异常） | 400 / 500 |
| 文件为空 | 400 |
| 文件 > 20MB | 413 |
| 上传成功 | 202 + `processing` |
| 查询不存在/不属于本人 | 404 |
| 删除不存在/不属于本人 | 404 |
| 删除成功 | 204 |
| `processing` 未超时 | 200 + `processing` |
| `processing` 超 15 分钟 | 200 + `failed`（同时落库） |
| `failed` | 200 + `error_msg` |
| `done` | 200 + 分数/维度/问题/总结 |
| 临时目录不存在、DB 异常、坏 JSON、时区相减异常 | 500 |
| 403 | 本文件不产生 |

## 面试题

### 题 1 · 上传接口的状态码是怎么排的？`.PDF`、空文件、21MB 分别返回什么？

**面试官问法。** `/resume/upload` 里后缀校验、读取、大小校验、空文件校验的先后顺序是什么？`resume.PDF`、`x.txt`、空 PDF、21MB 的 PDF、不带文件字段、不带 Token 分别返回什么？为什么 `pdf_minio_path` 写了路径但文件其实在本地？

**口述答案。** 顺序是：FastAPI 先校验 `file` 字段（缺失 422），依赖先验 Token（缺失/无效 401），然后函数里先 `file.filename.lower().endswith(".pdf")`（非 PDF 400），再一次性 `await file.read()`，内容超过 20MB 返回 413，空内容返回 400，最后写临时文件并插库，成功 202。`.PDF` 因为先 `lower()` 会通过；`x.txt` 400；空 PDF 400；21MB 413。`pdf_minio_path` 只是写入 DB 的逻辑路径，本文件没有真正上传 MinIO，图读的是 `pdf_local_path` 临时文件。

**展开推导。**

1. `UploadFile = File(...)` 缺失 → FastAPI 422。
2. `get_current_user` 失败 → 401，早于函数体。
3. 后缀校验不通过 → 400；不读文件。
4. `file.read()` 全量读入；`len > 20*1024*1024` → 413。
5. `not file_bytes` → 400。
6. 写 `tmp/{review_id}_upload.pdf`；目录不存在则 `FileNotFoundError` → 500（按代码推导）。
7. INSERT `processing` 并 commit；成功返回 202。
8. state 里 `pdf_local_path=tmp_path`，`pdf_minio_path=""`；DB 里的 `pdf_minio_path` 只是字符串。

| 输入 | 状态码 |
|---|---|
| `resume.PDF` | 202 |
| `x.txt` | 400 |
| 空 PDF | 400 |
| 21MB PDF | 413 |
| 不带 file | 422 |
| 不带 Token | 401 |
| `tmp/` 目录不存在 | 500 |

**递进追问。**

**追问 1 · 为什么先读文件再判断 20MB？有什么问题？** 代码顺序如此；大文件会先完整进内存，限制的是「读完后是否继续」，不是上传带宽/内存峰值。要做到真正限流，应在读取过程中分块累计或在 ASGI 层限制 body 大小。

**追问 2 · 如果 `file.filename` 是 `None` 会怎样？** `file.filename.lower()` 会抛 `AttributeError`，未捕获 → 500。对比 `exam.py` 用了 `(file.filename or "")`，这里没有防护。

**常见误答。** 「`pdf_minio_path` 说明文件已经上传到 MinIO。」没有；本文件只写本地临时文件，MinIO 路径只是数据库字段值。

### 题 2 · `processing` 卡住时如何兜底？超时标记 `failed` 后任务又完成会怎样？

**面试官问法。** `/reviews/{id}` 查到 `processing` 时会做什么？为什么用 `updated_at or created_at`？15 分钟从哪来？如果查询接口刚把记录标成 `failed`，后台图随后跑完并写入 `done`，最终状态是什么？如果时间戳是 naive datetime 呢？

**口述答案。** 查到 `processing` 时，取 `updated_at`，为空取 `created_at`，用 `datetime.now(timezone.utc)` 相减；超过 `RESUME_REVIEW_TIMEOUT_SECONDS = 15*60` 就调用 `_mark_review_failed` 把仍为 `processing` 的记录改成 `failed`，并返回 `failed` 和提示。否则返回 `processing`。超时只是状态补偿，不会取消后台任务；`save_results_node` 的 UPDATE 只按 id 匹配、不看状态，所以晚到的成功可能把 `failed` 覆盖成 `done`。如果时间戳是 naive，aware 减 naive 会抛 `TypeError` → 500。

**展开推导。**

1. `_mark_review_failed` 的 WHERE 是 `id = :review_id AND status = 'processing'`，只改处理中记录。
2. 超时路径 `await` 它，然后直接返回 `failed`，不再查一次。
3. 后台任务没有被取消，仍可能继续跑。
4. `save_results` 的 UPDATE 没有状态条件，可能覆盖 `failed`。
5. 反过来，如果记录已经 `done`，`_mark_review_failed` 的 `status='processing'` 匹配不到，不会破坏结果。
6. 时间戳类型由列定义和驱动决定；`timestamptz` 通常 aware，`timestamp` 通常 naive。

| 时刻 | 状态 |
|---|---|
| 上传后 | `processing` |
| 15 分钟内查询 | `processing` |
| 超过 15 分钟查询 | `failed`（落库） |
| 超时后图又成功 | 可能被 `save_results` 改回 `done` |
| 图失败且记录仍 processing | `failed` + error_msg |

**递进追问。**

**追问 1 · 为什么 `_mark_review_failed` 要带 `status='processing'`？** 防止把已经 `done` 或已经 `failed` 的记录改坏；尤其是回调晚到或重复执行时。

**追问 2 · 如何让超时真正终止任务？** 需要保存 Task 引用并 `cancel()`，或在图内部检查截止时间；当前代码只做状态补偿。

**常见误答。** 「超时后后台任务会被杀掉。」不会；只是数据库状态被改成 `failed`，任务可能还在跑。

### 题 3 · 后台任务失败/取消时，临时文件和数据库分别怎么处理？

**面试官问法。** `_on_task_done` 在任务正常、异常、取消三种情况下分别做什么？为什么要把 Task 放进 `_background_tasks`？临时文件什么时候删？`asyncio.get_running_loop()` 抛 `RuntimeError` 时为什么直接 `pass`？`loop.create_task(_mark_review_failed(...))` 有没有被强引用？

**口述答案。** 回调先把 Task 从 `_background_tasks` 移除，然后无论成败都删临时 PDF。正常完成时 `save_results` 已经把记录写成 `done`，回调不再改状态。异常时取 `t.exception()` 生成失败文案，取消时用「服务重启中断」文案；有文案就用当前运行中的 loop 创建 `_mark_review_failed` 任务，把仍为 `processing` 的记录改成 `failed`。如果 loop 已关闭，`get_running_loop()` 抛 `RuntimeError`，只能 `pass`，记录留在 `processing`，等查询接口的 15 分钟超时兜底。`_background_tasks` 是防止 Task 被 GC 的强引用；但 `_mark_review_failed` 返回的 Task 没有再放进去，理论上可能被提前回收，按代码推导。

**展开推导。**

1. `asyncio.create_task(graph.ainvoke(...))` 后立刻 `add` 到模块级 set。
2. 完成回调 `discard`，释放强引用。
3. `os.remove(tmp_path)` 在失败判断之前执行，所以三种结局都会删文件。
4. `t.cancelled()` 为真 → 不调用 `t.exception()`（避免 `CancelledError`），文案为重启中断。
5. 否则 `t.exception()` 非空 → 失败文案。
6. `loop.create_task` 异步 UPDATE；`RuntimeError` 时放弃，依赖超时兜底。
7. 正常完成没有文案，不 UPDATE。

| 结局 | 删临时文件 | 回调写 DB |
|---|---|---|
| 正常 | 是 | 否（`save_results` 已写 done） |
| 异常 | 是 | `processing → failed` |
| 取消 | 是 | `processing → failed`（若 loop 可用） |
| loop 已关闭 | 是 | 否，等超时 |

**递进追问。**

**追问 1 · 为什么删除记录不会取消后台任务？** `delete_review` 只执行 SQL DELETE，没有保存/查找 Task；任务继续跑，结束时 UPDATE 一条不存在的行，`rowcount=0`，不会报错。

**追问 2 · 多 worker 部署下这个回调可靠吗？** 每个进程只知道自己创建的 Task；进程被强杀时回调不会执行，记录会停在 `processing`，只能靠查询超时兜底。要更可靠需要任务队列/持久化状态。

**常见误答。** 「任务失败后删除数据库记录，让用户重传。」不会删除记录；只把状态改成 `failed`，记录保留，用户可以重新上传生成新的 `review_id`。
