# backend/db/migrations.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/db/migrations.py`，共 112 行。它维护一个按时间顺序追加的 SQL 补丁列表，应用启动时逐条执行；同时为 LangGraph 的 `AsyncPostgresSaver` 建 checkpoint 三张表。

## 补丁列表（L8–86）

```python
_MIGRATIONS: list[tuple[str, str]] = [
    (
        "exam_submissions.weak_points",
        "ALTER TABLE exam_submissions ADD COLUMN "
        "IF NOT EXISTS weak_points JSONB",
    ),
    (
        "exam_reviews.knowledge_tag",
        "ALTER TABLE exam_reviews ADD COLUMN "
        "IF NOT EXISTS knowledge_tag VARCHAR(128)",
    ),
    (
        "idx_exam_submissions_student_created",
        "CREATE INDEX IF NOT EXISTS "
        "idx_exam_submissions_student_created "
        "ON exam_submissions (student_id, created_at DESC)",
    ),
    (
        "checkpoint_migrations_table",
        "CREATE TABLE IF NOT EXISTS checkpoint_migrations ("
        "v INTEGER PRIMARY KEY)",
    ),
    ...
]
```

**结构。** 每项是 `(描述, SQL)`；描述用于日志，SQL 必须幂等（`IF NOT EXISTS`）。当前包含：

- `exam_submissions.weak_points`：存薄弱点 JSONB；
- `exam_reviews.knowledge_tag`：存知识点标签；
- `idx_exam_submissions_student_created`：学生 + 创建时间索引；
- `checkpoint_migrations`、`checkpoints`、`checkpoint_blobs`、`checkpoint_writes` 及三个 thread_id 索引：给 LangGraph `AsyncPostgresSaver` 用。

**为什么 checkpoint 表要在这里建。** `AsyncPostgresSaver.setup()` 也会建这些表；这里提前用 `IF NOT EXISTS` 建一遍，保证迁移脚本和 saver 的 schema 一致，也方便手工排查。两边都幂等，不会冲突。

## 执行器 run_migrations（L89–104）

```python
async def run_migrations() -> None:
    async with AsyncSessionLocal() as session:
        for desc, sql in _MIGRATIONS:
            try:
                await session.execute(text(sql))
                await session.commit()
            except Exception as e:
                await session.rollback()
                if "already exists" not in str(e):
                    logger.warning(
                        "db.migration_failed",
                        column=desc,
                        error=str(e)
                    )
    logger.info("db.migrations_done", count=len(_MIGRATIONS))
```

**逐条提交。** 每条 SQL 单独 `commit`；一条失败只回滚当前条，不影响后面的补丁。这样迁移是“部分成功”的，不是全有或全无。

**异常处理。** 捕获 `Exception`，回滚；如果错误信息包含 `already exists`，不记 warning（因为 `IF NOT EXISTS` 已经避免大部分，但某些对象可能仍报）。其他错误记 warning，继续下一条。

**启动行为。** `backend/main.py` 的 lifespan 又包了一层 try/except，所以 `run_migrations` 整体失败也只 warning；应用继续启动。

**没有版本表。** 这里不是 Alembic 那种版本化迁移，而是“每次启动把所有幂等补丁跑一遍”。优点是简单；缺点是补丁多了会变慢，且无法回滚/分支管理。

## 面试题

### 题 1 · 某条迁移失败，后面的补丁还会执行吗？应用会启动吗？

**面试官问法。** `run_migrations` 逐条 `execute/commit`，某条 SQL 因为列类型冲突失败。当前这条会怎样？后面的补丁还会跑吗？`run_migrations` 会向上抛吗？`backend/main.py` 会因此启动失败吗？

**口述答案。** 当前条 `except` 捕获、`rollback()`，如果错误不是 `already exists` 就 warning；循环继续，后面的补丁照跑。`run_migrations` 自己不向上抛（除非 `AsyncSessionLocal()` 创建会话就失败）；`backend/main.py` 外层还有 try/except，所以应用仍会启动。结果是“部分迁移成功”，需要看日志确认哪条失败。

**展开推导。**

1. `for desc, sql in _MIGRATIONS` 顺序执行；每条 `commit` 独立。
2. 失败 → `rollback()` 回滚当前事务；`"already exists"` 不 warning，其他 warning。
3. 循环不 break，继续下一条。
4. 外层 lifespan 再捕获一次；所以应用启动不受影响。

| 场景 | 当前条 | 后续条 | 应用 |
|---|---|---|---|
| 列已存在 | rollback，静默 | 继续 | 启动 |
| 类型冲突 | rollback，warning | 继续 | 启动 |
| 连接失败 | rollback，warning | 继续（可能都失败） | 启动 |

**递进追问。**

**追问 1 · 这样“部分成功”安全吗？** 对幂等补丁通常可接受，但业务要能容忍“新代码 + 旧 schema”的窗口。更严格的做法是版本表 + 失败即停 + readiness 失败，避免半迁移状态接流量。

**追问 2 · 为什么每条单独 commit，而不是全部一个事务？** PostgreSQL 的 DDL 可以事务化，但一条失败会让整个事务 aborted；逐条 commit 能让失败的补丁不影响其他补丁。代价是没有原子性。

**常见误答。** “迁移失败会阻止应用启动。” 当前代码不会；`run_migrations` 捕获，lifespan 再捕获。

### 题 2 · 这里建了 checkpoint 表，为什么 `AsyncPostgresSaver.setup()` 还要建？

**面试官问法。** `_MIGRATIONS` 里有 `checkpoints`、`checkpoint_blobs`、`checkpoint_writes`，`memory.init_checkpoint_pool()` 里又调 `AsyncPostgresSaver.setup()`。两边会不会冲突？如果表结构版本不一致会怎样？为什么不只依赖其中一边？

**口述答案。** 两边都用 `IF NOT EXISTS`/幂等 DDL，正常不会冲突。`setup()` 是 LangGraph 官方维护的 schema，版本可能随库升级；手写迁移是项目侧的兜底/显式可见。只依赖手写，可能在库升级后缺列；只依赖 `setup()`，则迁移脚本不完整、手工建库时看不到。更稳的是以 `setup()` 为准，手写迁移只做业务表补丁，或让两边版本严格对齐。

**展开推导。**

1. `_MIGRATIONS` 里的 checkpoint 表是 LangGraph 持久化的三张核心表 + 索引。
2. `init_checkpoint_pool` 创建 `AsyncPostgresSaver(pool)` 后调 `await saver.setup()`；官方会检查/创建自己的 schema。
3. 两边都幂等，重复执行不会报错；但如果手写 schema 与官方版本字段不一致，`setup()` 可能补列/报错，取决于版本。
4. 生产 upgrade 时要同时看 LangGraph 版本和迁移列表，不能只改一边。

| 策略 | 优点 | 风险 |
|---|---|---|
| 只手写迁移 | 可见、可控 | 库升级缺列 |
| 只 `setup()` | 跟官方 | 手工建库不完整 |
| 两边都做 | 兜底 | 需版本对齐 |

**递进追问。**

**追问 1 · `checkpoint_migrations` 表是干什么的？** LangGraph 用它记录已执行的 checkpoint schema 迁移版本；`setup()` 依赖它判断是否需要升级。手写建表时要保持字段和官方一致。

**追问 2 · 如果 checkpoint 表不存在，应用会怎样？** `get_memory_saver` 仍可能返回 `AsyncPostgresSaver`，但第一次读写 checkpoint 时会报表不存在；`setup()` 失败会让池初始化失败，降级为 MemorySaver。

**常见误答。** “`setup()` 会自动删表重建。” 不会，它是幂等建表/迁移，不会清空历史。
