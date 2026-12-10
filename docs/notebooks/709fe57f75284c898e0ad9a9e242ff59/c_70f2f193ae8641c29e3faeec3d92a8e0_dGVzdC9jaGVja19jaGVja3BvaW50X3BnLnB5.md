# test/check_checkpoint_pg.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_checkpoint_pg.py`，共 273 行。它验证 LangGraph checkpoint 从 `MemorySaver` 迁移到 `AsyncPostgresSaver` 的完整链路，共 10 项检查：配置、依赖、连接池、建表、saver 类型、Agent 隔离、写入/读回、清理、关闭、降级。

前置知识：

- `backend/core/memory.py` 用全局 `_checkpoint_pool` 和 `_checkpoint_savers` 管理连接池与每 Agent 的 saver；
- 配置了 `LANGGRAPH_CHECKPOINT_URL` 时，`init_checkpoint_pool()` 创建 `AsyncConnectionPool` 并调用 `AsyncPostgresSaver.setup()` 建表；否则 `get_memory_saver()` 降级为 `MemorySaver`；
- checkpoint 相关表：`checkpoint_migrations`、`checkpoints`、`checkpoint_blobs`、`checkpoint_writes`。

前置条件：`.env.local` 里 `LANGGRAPH_CHECKPOINT_URL` 是合法的 `postgresql://...`，PostgreSQL 可连，账号有建表/读写权限。

## Windows 事件循环与日志（L19–31）

```python
if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
from backend.core.logger import configure_logging
configure_logging()
```

**为什么换 Selector。** Windows 默认 `ProactorEventLoop` 与 psycopg 的异步实现不兼容；不换会在连接/等待时报错。这是脚本能在 Windows 跑的前提。

**路径。** 用 `__file__` 推导项目根后插入 `sys.path`，比依赖 CWD 稳。

## 十项检查

### check_1_config（L34–42）

```python
settings = get_settings()
url = settings.langgraph_checkpoint_url
assert url, "LANGGRAPH_CHECKPOINT_URL 不应为空"
assert "postgresql://" in url
```

断言：配置非空且是 psycopg 可用的 `postgresql://` 串（不是 `postgresql+asyncpg://`）。失败说明 `.env.local` 没配或格式用了 SQLAlchemy 驱动前缀。

### check_2_import（L45–49）

```python
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg_pool import AsyncConnectionPool
```

只验证依赖可导入，不连接。

### check_3_init_pool（L52–62）

```python
await memory_module.close_checkpoint_pool()
memory_module._checkpoint_savers.clear()
await memory_module.init_checkpoint_pool()
assert memory_module._checkpoint_pool is not None
```

先清干净再初始化；断言连接池对象存在，并打印 `min_size-max_size`（实现里是 2–5）。如果 URL 为空，`init_checkpoint_pool` 会静默 return，这里断言失败——这是有意的门禁。

### check_4_tables_exist（L65–90）

```python
expected_tables = [
    "checkpoint_migrations", "checkpoints",
    "checkpoint_blobs", "checkpoint_writes",
]
...
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' AND table_name = ANY(%s)
```

断言四张表全部存在，缺任何一张都失败。`setup()` 在 `init_checkpoint_pool` 里已执行，正常应全部建好。注意查询限定 `public` schema；如果连接串改了 `search_path`，这里会误报。

### check_5_saver_type（L93–104）

```python
memory_module._checkpoint_savers.clear()
saver = memory_module.get_memory_saver("test_check")
assert isinstance(saver, AsyncPostgresSaver)
```

连接池已存在，所以工厂返回 PG saver；清缓存是为了强制新建，避免拿到之前测试缓存的实例。

### check_6_saver_isolate（L107–118）

```python
saver_qa = get_memory_saver("qa_check")
saver_exam = get_memory_saver("exam_check")
saver_qa_dup = get_memory_saver("qa_check")
assert saver_qa is not saver_exam
assert saver_qa is saver_qa_dup
```

验证两点：不同 Agent 名字得到不同实例（避免不同 State schema 的 msgpack 冲突）；同一名字重复取是单例。

### check_7_write_read（L121–183）

```python
checkpoint = {
    "v": 1, "id": "check-cp-001", "ts": "2026-08-25T00:00:00+00:00",
    "channel_values": {}, "channel_versions": {},
    "versions_seen": {}, "pending_sends": [],
}
metadata = {"source": "check_test", "step": 0, "writes": {},
            "created_at": "2026-08-25T00:00:00+00:00"}
await saver.aput(config=config, checkpoint=checkpoint,
                 metadata=metadata, new_versions={})
result = await saver.aget(config)
assert result is not None
assert result.get("id") == "check-cp-001"
```

这是**直接调用 saver API**，不经过图。写入一个手工构造的最小 checkpoint，再读回校验 id。随后用连接池手动删除该 thread 的三张表数据（顺序：writes → blobs → checkpoints），避免污染。

**注意。** 手工 checkpoint 的字段必须满足 saver 的序列化期望；LangGraph 版本升级后字段形状可能变化，这是脚本的脆弱点。

### check_8_cleanup（L186–192）

```python
deleted = await memory_module.cleanup_old_checkpoints(retention_days=0)
```

用 0 天保留期触发清理，验证 SQL 能跑、返回删除的 thread 数。`cleanup_old_checkpoints` 按 `metadata->>'created_at' < NOW() - 0 days` 找过期 thread；测试数据的时间戳是 2026-08-25，运行当天通常已过期。它不校验具体删除数，只要求不报错。

### check_9_close（L195–201）

```python
await memory_module.close_checkpoint_pool()
assert memory_module._checkpoint_pool is None
```

验证关闭后全局池被置空，避免后续误用已关闭的连接池。

### check_10_degrade（L204–221）

```python
await memory_module.close_checkpoint_pool()
memory_module._checkpoint_savers.clear()
saver = memory_module.get_memory_saver("degrade_check")
assert isinstance(saver, MemorySaver)
...
await memory_module.init_checkpoint_pool()
```

池为 `None` 时工厂必须降级为 `MemorySaver`；最后重新初始化，恢复现场。

## 主流程与结果（L224–268）

```python
for name, func in checks:
    try:
        await func(); passed += 1
    except Exception as e:
        failed += 1; errors.append((name, str(e)))
```

逐项执行、捕获异常、汇总通过/失败和错误详情。**脚本没有 `sys.exit(1)`**：即使 10 项全失败，进程也以 0 退出，只在输出里显示“x 通过 / y 失败”。如果拿它做 CI 门禁，需要根据 `failed` 返回非零退出码。

最后：

```python
if memory_module._checkpoint_pool is None:
    await memory_module.init_checkpoint_pool()
```

确保脚本结束后连接池恢复初始化状态。

## 执行前状态 → 条件命中 → 执行后断言

| 检查 | 执行前 | 条件 | 执行后断言 |
|---|---|---|---|
| 1 配置 | `.env.local` 已加载 | URL 非空、含 `postgresql://` | 打印截断 URL |
| 2 导入 | 依赖已安装 | 能 import | 打印类名 |
| 3 池 | 池已关闭、缓存清空 | 初始化 | `_checkpoint_pool is not None` |
| 4 表 | 池可用 | `setup()` 已建表 | 4 张表齐全 |
| 5 类型 | 池存在、缓存清空 | `get_memory_saver` | `AsyncPostgresSaver` |
| 6 隔离 | 缓存清空 | 取 qa/exam/qa | 不同 Agent 不同实例、同名同实例 |
| 7 读写 | saver 可用 | `aput` 后 `aget` | id 等于 `check-cp-001` |
| 8 清理 | 池可用 | `retention_days=0` | 不抛异常，打印删除数 |
| 9 关闭 | 池可用 | `close` | `_checkpoint_pool is None` |
| 10 降级 | 池已关闭 | 取 saver | `MemorySaver`，最后重新 init |

## 面试题

### 题 1 · 为什么每个 Agent 要独立的 saver？共享一个会怎样？

**面试官问法。** `_checkpoint_savers` 为什么按 `agent_type` 分键？如果 QA 和 Exam 共用一个 `AsyncPostgresSaver`，会出什么问题？同一个 Agent 多次取 saver 为什么又是单例？连接池需要每个 Agent 一份吗？

**口述答案。** 不同 Agent 的 State schema 不同，checkpoint 序列化时如果共用一个 saver/命名空间，容易出现 schema 字段冲突或互相覆盖。按 Agent 分 saver 能把各自的 checkpoint 隔离。同一 Agent 重复取要单例，避免每次请求新建 saver。连接池不需要每 Agent 一份，所有 saver 共享同一个 `AsyncConnectionPool`，只隔离 saver 实例。

**展开推导。**

1. `get_memory_saver(agent_type)` 先查 `_checkpoint_savers`。
2. 没有则用全局 `_checkpoint_pool` 新建 `AsyncPostgresSaver`。
3. 不同 agent_type 得到不同 saver 实例。
4. saver 的 checkpoint 表相同，但 thread_id/namespace 和图结构不同；分实例主要避免框架层的 schema/序列化耦合。
5. 连接池是进程级资源，共享能控制连接数（2–5）。

| 方案 | 隔离性 | 资源 |
|---|---|---|
| 每 Agent 一个 saver + 共享池 | 好 | 连接数可控 |
| 所有 Agent 共用一个 saver | 差 | 最少 |
| 每 Agent 一个池 | 最好 | 连接数膨胀 |

**递进追问。**

**追问 1 · 为什么 `_checkpoint_savers.clear()` 不关连接池？** 它只清 saver 引用，池是独立全局资源；关闭池要用 `close_checkpoint_pool()`。清引用后旧 saver 由 GC 回收。

**追问 2 · PG saver 和 MemorySaver 的隔离语义一样吗？** 接口一样（`aput/aget`），但 MemorySaver 进程重启即丢，PG 持久化；多进程下 MemorySaver 各自独立，PG 共享。

**常见误答。** “每个 Agent 要一个数据库连接池。” 不需要，池共享即可。

### 题 2 · 这 10 项检查里，哪些是“环境门禁”，哪些是“行为验证”？

**面试官问法。** check_1/2/3/4 分别在验证什么？check_5/6/7 验证的是行为还是配置？check_10 为什么要在最后做？如果某项失败，脚本会以非零退出吗？这对 CI 有什么影响？

**口述答案。** 1–4 是环境门禁：配置、依赖、池、建表；5–7 是行为验证：saver 类型、实例隔离、真实写入读回；8–9 验证清理与关闭；10 验证降级并恢复现场。10 放最后是因为它要先把池关掉，再恢复。脚本捕获所有异常但不 `sys.exit(1)`，所以 CI 会误判为成功。

**展开推导。**

1. 门禁失败通常意味着环境没准备好，后续检查没有意义。
2. 行为验证依赖门禁；例如 check_4 需要 check_3 的池。
3. check_7 直接调用 saver，绕过图，验证的是持久化 API 而非 Agent 逻辑。
4. check_10 改变全局状态（关池），必须在 9 之后；结束时重新 init。
5. 汇总只打印，不设置退出码。

| 类别 | 检查 | 失败含义 |
|---|---|---|
| 环境 | 1–4 | 配置/依赖/DB/表不可用 |
| 行为 | 5–7 | saver 工厂或持久化异常 |
| 生命周期 | 8–9 | 清理/关闭异常 |
| 降级 | 10 | 回退路径失效 |

**递进追问。**

**追问 1 · 怎么改造成 CI 友好？** `sys.exit(1 if failed else 0)`；或者改用 pytest，把每项写成测试函数，用 fixture 管理池的初始化/关闭。

**追问 2 · 为什么 check_7 要手工清理三张表？** checkpoint 写入会同时落 `checkpoints`、`checkpoint_blobs`、`checkpoint_writes`；只删一张会留下孤儿记录或外键/数据残留。删除顺序也应按引用关系从写到主。

**常见误答。** “打印了 10 项通过就是测试通过。” 退出码仍是 0/非 0 才是 CI 的判断依据。
