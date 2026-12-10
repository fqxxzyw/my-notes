# test/check_env.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_env.py`，共 35 行。它是一个**最小连通性冒烟脚本**：用硬编码地址分别连 PostgreSQL、Milvus，并打印 Python 版本。

它和项目里的 `backend.config.Settings` **没有关系**：

- 不读 `.env.local`；
- 不复用 `settings.database_url`；
- 地址、账号、库名全部写死在代码里（L10–13、L22–23）。

因此它验证的是“这台机器到 `192.168.88.101` 的 PG/Milvus 是否通”，不是“项目的 `.env.local` 配置是否正确”。

## PostgreSQL 连通（L9–18）

```python
DB_URL = ("postgresql+asyncpg://"
          "root:123456"
          "@192.168.88.101:5432"
          "/eduagent")
engine = create_async_engine(DB_URL)
async with engine.connect() as conn:
    r = await conn.execute(text("SELECT 1"))
    print("✅ PostgreSQL 连通：", r.scalar())
await engine.dispose()
```

**执行前。** 需要 `asyncpg` 已安装、网络可达、账号密码正确、`eduagent` 库存在。
**条件。** 建立一条连接并执行 `SELECT 1`。
**执行后。** 打印标量 `1`；最后 `dispose()` 释放连接池。

失败时没有 `try/except`：DNS/拒绝连接/认证失败会直接 traceback，脚本以非零退出。没有显式设置连接超时，网络不通时可能要等驱动默认超时。

## Milvus 连通（L20–25）

```python
milvus = MilvusClient(
    f"http://192.168.88.101:19530",
    db_name='itcast',
)
print("✅ Milvus 连通，已有集合：", milvus.list_collections())
```

**参数来源。** 硬编码 URI 和 `itcast` 库；`MilvusClient` 的第一个参数是位置参数 URI。
**执行后。** `list_collections()` 会实际发请求，返回集合名列表；打印即证明连通且库存在。

注意：`list_collections()` 只证明“能列集合”，不证明目标 collection 的 schema/数据正确；也不检查 BGE-M3 模型是否可加载。

## Python 版本（L27–28）

```python
print('✅ Python版本：', sys.version[:6])
```

`sys.version` 形如 `3.11.9 (main, ...)`，`[:6]` 取前 6 个字符，通常得到 `3.11.9`；如果版本号位数不同（如 `3.12.10`），截断会不完整。它只打印，不校验最低版本。

## 主流程（L30–35）

```python
async def main():
    await check_postgres()
    check_milvus()
    check_python()

asyncio.run(main())
```

**顺序依赖。** 先 PG 后 Milvus；任一抛异常，后面的检查不会执行。`check_milvus` 是同步的，直接在事件循环里跑（会短暂阻塞，但只是建客户端+列集合）。文件底部没有 `if __name__ == "__main__"` 保护，**被 import 时会立即执行**。

## 执行前状态 → 条件命中 → 执行后断言

| 检查 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| PostgreSQL | asyncpg、网络、库 | `SELECT 1` | 打印 `1`，dispose |
| Milvus | pymilvus、网络、`itcast` 库 | `list_collections()` | 打印集合列表 |
| Python | 解释器可用 | 无 | 打印版本前 6 字符 |

**没有断言、没有汇总、没有退出码控制。** 它只是“跑通就打印 ✅”。任何一项失败都会以异常终止，但错误信息是驱动原始异常，不带“哪个检查失败”的上下文（除了 traceback 行号）。

## 面试题

### 题 1 · 为什么这个脚本不能替代配置检查？

**面试官问法。** `check_env.py` 用的数据库地址从哪里来？它读 `.env.local` 吗？如果 `.env.local` 写错了但 `192.168.88.101` 能连，脚本会通过吗？它和 `backend.config.Settings` 的必填项校验是什么关系？应该怎么改？

**口述答案。** 地址、账号、库名全部硬编码，不读 `.env.local`，也不经过 `Settings`。所以即使项目配置写错，只要硬编码的这台库能连，脚本仍会打印 ✅。它只能证明“某台固定服务器可达”，不能证明应用配置正确。应该改成 `get_settings()`，用 `settings.database_url` 和 `settings.milvus_*`，并对必填项、连接、目标 collection 做断言。

**展开推导。**

1. `DB_URL` 是字面量，`create_async_engine` 直接使用。
2. `MilvusClient` 的 URI 也是字面量。
3. `.env.local` 没有被 `load_dotenv` 加载。
4. `Settings` 的 `db_user/db_password/jwt_secret_key` 必填校验完全没触发。
5. 因此脚本通过 ≠ 应用能启动。

| 检查对象 | 本脚本 | 应用实际 |
|---|---|---|
| PG 地址 | 192.168.88.101 | `.env.local` 的 DB_HOST |
| PG 账号 | root/123456 | DB_USER/DB_PASSWORD |
| Milvus 库 | itcast | MILVUS_DB_NAME |
| 必填项 | 不检查 | Pydantic 必填 |

**递进追问。**

**追问 1 · 为什么冒烟脚本常硬编码？** 方便在陌生环境快速确认“服务是不是活着”，不依赖项目配置。但它只适合临时排障，不适合作为部署门禁。

**追问 2 · 连接失败为什么要 `dispose()`？** 即使 `connect()` 失败，引擎对象也可能持有资源；`finally` 里 dispose 更稳。当前代码在成功路径才 dispose。

**常见误答。** “它检查了应用的数据库配置。” 没有，它检查的是一组写死的地址。

### 题 2 · 一个合格的连通性检查应该断言什么？

**面试官问法。** 当前脚本只有 `print`，没有 `assert`。如果要放进 CI，应该补充哪些断言？PG 只查 `SELECT 1` 够吗？Milvus 只 `list_collections()` 够吗？失败时怎样给出可定位的错误？

**口述答案。** 至少断言连接成功、`SELECT 1` 返回 1、目标库/表存在、Milvus 目标 collection 存在且 schema 含关键字段。还应设置连接超时、用 `try/except` 给每项检查加名称和上下文，最后汇总并以非零退出码表示失败。`SELECT 1` 只证明认证和网络，不证明业务表；`list_collections` 只证明库可达，不证明 collection 可用。

**展开推导。**

1. `SELECT 1` 不访问业务表，权限/表结构问题查不出。
2. 可以查 `information_schema.tables` 确认 `users/exam_submissions/...`。
3. Milvus 应 `has_collection(name)` 并 `describe_collection` 检查字段。
4. 加 `asyncio.wait_for` 或连接参数控制超时，避免 CI 挂死。
5. 每项包 `try/except`，记录检查名；最后 `sys.exit(1 if failed else 0)`。

| 层级 | 当前 | 建议 |
|---|---|---|
| 网络/认证 | 有 | 保留 |
| 业务表 | 无 | 查关键表 |
| 向量集合 | 只列名 | has/describe |
| 退出码 | 异常即非零 | 汇总后显式退出 |

**递进追问。**

**追问 1 · 为什么不用 `SELECT 1` 判断读写权限？** 它只需连接/执行权限；写权限要 `INSERT/UPDATE` 到临时表或事务回滚验证。

**追问 2 · Milvus 连接成功但 collection 为空，算通过吗？** 连通性算通过，业务就绪不算；要区分 liveness 和 readiness。

**常见误答。** “打印 ✅ 就是断言通过。” 没有断言就没有可编程的失败信号。
