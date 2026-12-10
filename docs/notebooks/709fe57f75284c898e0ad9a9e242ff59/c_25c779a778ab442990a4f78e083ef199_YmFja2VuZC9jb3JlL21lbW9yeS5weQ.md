# backend/core/memory.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/memory.py`，共 399 行。它负责四件事：

1. 按 Agent 隔离 checkpointer（`AsyncPostgresSaver` 或 `MemorySaver`）；
2. 初始化/关闭 checkpoint 连接池，定时清理过期 checkpoint；
3. 生成 `thread_id`/`config`，把学员+会话映射到 LangGraph 存档；
4. 对话窗口裁剪、摘要触发与压缩。

## 按 Agent 隔离 checkpointer（L19–63）

```python
_checkpoint_pool: Optional[AsyncConnectionPool] = None
_checkpoint_savers: dict[str, object] = {}

def get_memory_saver(agent_type: str = "default") -> object:
    if agent_type not in _checkpoint_savers:
        if _checkpoint_pool is not None:
            _checkpoint_savers[agent_type] = AsyncPostgresSaver(_checkpoint_pool)
            logger.info("memory.saver_initialized",
                        agent=agent_type, type="AsyncPostgresSaver")
        else:
            _checkpoint_savers[agent_type] = MemorySaver()
            logger.info("memory.saver_initialized",
                        agent=agent_type, type="MemorySaver")
    return _checkpoint_savers[agent_type]
```

**为什么要按 Agent 隔离。** 不同 Agent 的 State schema 不同；共用同一个 checkpointer 会在 msgpack 序列化时字段冲突。按 `agent_type` 各缓存一个 saver，既隔离 schema，又保证同一 Agent 的多次请求复用同一个存档。

**降级。** `_checkpoint_pool is None` → `MemorySaver`，进程内、重启丢；池存在 → `AsyncPostgresSaver(pool)`，持久化。

**顺序风险。** 如果某个 Agent 的图在 `init_checkpoint_pool()` 之前就被构建，`get_memory_saver` 会把 `MemorySaver` 缓存下来；后续池初始化不会替换它。当前图是懒加载，通常发生在 lifespan 之后，但要在改动启动顺序时注意。

## 连接池初始化/关闭（L66–109）

```python
async def init_checkpoint_pool() -> None:
    settings = get_settings()
    if not settings.langgraph_checkpoint_url:
        logger.warning("memory.checkpoint_pool_skipped",
                       reason="LANGGRAPH_CHECKPOINT_URL not configured, using MemorySaver")
        return
    try:
        _checkpoint_pool = AsyncConnectionPool(
            conninfo=settings.langgraph_checkpoint_url,
            min_size=2,
            max_size=5,
            kwargs={"autocommit": True},
        )
        await _checkpoint_pool.open()
        saver = AsyncPostgresSaver(_checkpoint_pool)
        await saver.setup()
        logger.info("memory.checkpoint_pool_initialized", ...)
    except Exception as e:
        logger.error("memory.checkpoint_pool_init_failed", error=str(e))
        _checkpoint_pool = None
```

**两个前提。** `LANGGRAPH_CHECKPOINT_URL` 必须是 psycopg 驱动格式（不是 SQLAlchemy 的 `postgresql+asyncpg://`）；池用 `autocommit=True`，因为 `AsyncPostgresSaver` 自己管理事务。`saver.setup()` 建/迁移 checkpoint 表；失败则池置 None，降级 MemorySaver。

**关闭。** `close_checkpoint_pool()` 在 lifespan 关闭时调用，`await _checkpoint_pool.close()` 后置 None。

## 定时清理（L112–178）

```python
CHECKPOINT_CLEANUP_INTERVAL = 86400
CHECKPOINT_RETENTION_DAYS = 15

async def cleanup_old_checkpoints(retention_days=15) -> int:
    if _checkpoint_pool is None:
        return 0
    cutoff_sql = """
        SELECT DISTINCT thread_id
        FROM checkpoints
        WHERE (metadata->>'created_at') IS NOT NULL
          AND (metadata->>'created_at')::timestamptz < NOW() - make_interval(days => %s)
    """
    delete_sql = "DELETE FROM {table} WHERE thread_id = ANY(%s)"
    ...
    for table in ("checkpoint_writes", "checkpoint_blobs", "checkpoints"):
        await cur.execute(delete_sql.format(table=table), (expired_threads,))
```

**清理逻辑。** 先查 `checkpoints.metadata->>'created_at'` 超过 15 天的 thread_id，再按 thread_id 批量删三张表。`thread_id = ANY(%s)` 是 psycopg 的数组参数写法。

**后台循环。** `_checkpoint_cleanup_loop` 每 24 小时跑一次；捕获 `CancelledError` 后 break，其他异常 warning 后等下一轮。lifespan 启动时 `create_task`，关闭时 cancel + await。

## thread_id、config、窗口与摘要（L181–336）

```python
def build_thread_id(student_id, session_id) -> str:
    return f"student_{student_id}_session_{session_id}"

def build_config(student_id, session_id) -> dict:
    return {
        "configurable": {"thread_id": build_thread_id(student_id, session_id)},
        "callbacks": [langfuse_handler],
        "metadata": {
            "langfuse_user_id": student_id,
            "langfuse_session_id": session_id,
        },
    }

def trim_messages_to_window(messages, window_size=10):
    system_messages = [m for m in messages if isinstance(m, SystemMessage)]
    dialogue_messages = [m for m in messages if not isinstance(m, SystemMessage)]
    max_dialogue_messages = window_size * 2
    if len(dialogue_messages) <= max_dialogue_messages:
        return messages
    trimmed = dialogue_messages[-max_dialogue_messages:]
    return system_messages + trimmed

def should_trigger_summary(messages, threshold=10) -> bool:
    dialogue_count = sum(
        1 for m in messages
        if isinstance(m, (HumanMessage, AIMessage))
    )
    return dialogue_count >= threshold * 2
```

**thread_id。** 学员 + 会话唯一确定一个存档；同一学员不同 session 不共享，同一 session 跨请求共享。**窗口。** 保留所有 SystemMessage + 最近 `window_size*2` 条对话；SystemMessage 不占窗口。**摘要触发。** 对话消息数 ≥ `threshold*2`（默认 10 轮 = 20 条）时为真。

**compress_to_summary。** 用 `summarize` 模型把历史压缩成学员画像摘要；传入 `existing_summary` 做增量压缩，避免重复记录已总结内容。Prompt 明确“保留不理解的知识点/反复薄弱点/项目新增信息，丢弃闲聊/已解决内容”。

## 面试题

### 题 1 · 为什么每个 Agent 一个 checkpointer？PG 初始化失败会怎样？

**面试官问法。** `get_memory_saver("qa")` 和 `get_memory_saver("exam")` 是同一个对象吗？如果共用一个会怎样？`LANGGRAPH_CHECKPOINT_URL` 为空或 `init_checkpoint_pool` 失败时，历史存哪里？进程重启后还在吗？如果 saver 在池初始化前创建，会怎样？

**口述答案。** 不是同一个；不同 Agent 的 State schema 不同，共用会在 msgpack 序列化时字段冲突。URL 为空/初始化失败 → `MemorySaver`，进程内、重启丢；成功后 → `AsyncPostgresSaver`，持久化。saver 在池初始化前创建会缓存 `MemorySaver`，后续池初始化不会替换，历史仍不持久。

**展开推导。**

1. `_checkpoint_savers` 按 `agent_type` 缓存 saver；首次创建后复用。
2. 不同 Agent 的 State 字段不同（QA 有 `ranked_chunks`，Exam 有 `objective_results` 等）；共用 saver 时，msgpack 反序列化可能按错误 schema 解析。
3. `init_checkpoint_pool` 失败 → `_checkpoint_pool=None`；`get_memory_saver` 走 `MemorySaver`。
4. saver 缓存后不会自动升级；要换持久化必须重启或显式清缓存。

| 条件 | saver | 历史 |
|---|---|---|
| 无 URL | MemorySaver | 进程内 |
| URL + 成功 | AsyncPostgresSaver | PostgreSQL |
| URL + 失败 | MemorySaver | 进程内 |
| saver 先创建 | MemorySaver 缓存 | 后续池也不替换 |

**递进追问。**

**追问 1 · 同一个 Agent 的不同 session 会共享历史吗？** 不会，`thread_id` 含 `session_id`；同一 Agent 的同一 session 才共享。不同 Agent 即使 thread_id 相同，也因 saver 隔离而互不影响。

**追问 2 · 生产必须用 PG 吗？** 多副本/重启不丢历史就需要；单进程开发可以用 MemorySaver。PG 方案还要考虑连接池大小、checkpoint 表增长和清理。

**常见误答。** “一个全局 saver 更省资源。” 省不了多少，还会串 schema；按 Agent 隔离是必要的。

### 题 2 · 窗口裁剪和摘要触发分别怎么算？

**面试官问法。** `trim_messages_to_window(messages, window_size=10)`：SystemMessage 会被裁掉吗？保留多少条对话？`should_trigger_summary(messages, threshold=10)` 在多少条消息时为真？如果对话有 9 轮（18 条）呢？摘要压缩的输入是什么？

**口述答案。** SystemMessage 始终保留，不占窗口；对话消息保留最近 `10*2=20` 条。`should_trigger_summary` 统计 Human/AI 消息，达到 `10*2=20` 条为真；9 轮 18 条不触发，10 轮 20 条触发。摘要压缩把 SystemMessage 排除，把 Human/AI 拼成“学员/AI”文本，连同上次摘要一起交给 `summarize` 模型。

**展开推导。**

1. `trim_messages_to_window` 先分出 SystemMessage 和其他消息；其他消息超过 `window_size*2` 才裁，保留最后 20 条；返回 `system + trimmed`。
2. `should_trigger_summary` 只数 `HumanMessage`/`AIMessage`，`>= threshold*2` 为真。
3. `compress_to_summary` 过滤掉 SystemMessage，按角色拼文本；`existing_summary` 作为“上一次摘要”传入，做增量。
4. 摘要存到 `qa_sessions.summary`/`interview_sessions.summary`（各 Agent 自己落库），下次 `classify_query`/`load_context` 读出来注入 SystemMessage。

| 输入 | 窗口结果 | 摘要触发 |
|---|---|---|
| 1 System + 6 轮 | 不裁 | 否 |
| 1 System + 10 轮 | 保留 20 条对话 | 是 |
| 1 System + 20 轮 | 保留最近 20 条 | 是 |
| 只有 System | 原样 | 否 |

**递进追问。**

**追问 1 · 为什么 SystemMessage 不参与裁剪？** 它承载角色/规则/摘要，丢了会改变模型行为；对话可以裁，系统提示不能裁。多个 SystemMessage 都会保留，可能重复；调用方要避免重复注入。

**追问 2 · 摘要和窗口同时用，会不会重复？** 摘要负责早期信息，窗口负责最近上下文；压缩后应该把早期消息从窗口里去掉，只保留摘要 + 最近几轮。当前 `compress_to_summary` 只生成摘要，是否删除旧消息由调用方决定；不删的话 token 还是会高。

**常见误答。** “窗口 10 就是保留 10 条消息。” 是 10 轮 = 20 条；`window_size*2`。
