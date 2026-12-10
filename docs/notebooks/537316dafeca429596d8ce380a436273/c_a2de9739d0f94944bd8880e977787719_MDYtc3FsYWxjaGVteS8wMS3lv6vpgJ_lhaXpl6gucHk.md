# 01-快速入门.py 源码精讲

## 文件定位与前置知识

引擎负责连接资源，AsyncSession 负责工作单元，asyncpg 是 PostgreSQL 驱动。本篇只执行只读目录查询。

对应原文件 `06-sqlalchemy/01-快速入门.py`。以下代码块从第一行到最后一行依次给出原文。

## 从配置形成会话工厂（L1–24）

```python
import asyncio
from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    create_async_engine,
    async_sessionmaker
)

PG_USER = 'root'
PG_PASSWORD = '123456'
PG_HOST = '192.168.88.101'
PG_PORT = 5432
PG_DB = 'eduagent'

# todo 1. 创建异步引擎
# postgresql+asyncpg://账号:密码@IP:端口/数据库名
engine = create_async_engine(
    f"postgresql+asyncpg://"
    f"{PG_USER}:{PG_PASSWORD}" # 账号密码
    f"@{PG_HOST}:{PG_PORT}/{PG_DB}") # IP 端口 数据库名

# todo 2. 创建「会话工厂」，之后每次操作数据库都从它拿出一个会话
AsyncSessionFactory = async_sessionmaker(engine, expire_on_commit=False)
# expire_on_commit=False 》》》 commit 后对象留在内存里用，不再偷偷回数据库查。

```

连接参数来自模块常量，地址为教学配置。URL 的 postgresql+asyncpg 选定数据库协议和驱动。sessionmaker 给每次使用新会话，expire_on_commit=False 针对 ORM 对象，本例不依赖它。

**分步推演**

1. 指定数据库 eduagent
2. 建立异步引擎和会话工厂
3. 实际连接通常延迟到首条查询

## 查目录并取完结果（L25–38）

```python
async def main():
    # todo 3. 从会话池中获取一个会话对象
    async with AsyncSessionFactory() as session:
        sql_str = """
            SELECT datname
            FROM pg_database
            WHERE datistemplate = false
            ORDER BY datname;""" # 查看所有数据库
        # todo 4. 执行 SQL
        ret = await session.execute(text(sql_str))
        # todo 5. ret.fetchall() 获取结果
        print("➡️ 所有数据库：", ret.fetchall())

asyncio.run(main())
```

text 把 SQL 交给 SQLAlchemy。pg_database 给出库名，WHERE 排除模板。MySQL 同类查看用 SHOW DATABASES。await execute 获取缓冲结果，fetchall 读结果行。

**分步推演**

1. 假设目录含 eduagent、postgres、template1
2. 过滤并排序
3. 输出“➡️ 所有数据库：”及 [('eduagent',),('postgres',)] 的行列表

## 面试题

### 题 1 · 密码错误或数据库不存在，哪一行才会报错？

**面试官问法。** L27–30 创建 `engine`，L33 创建 `AsyncSessionFactory`，L51 进入 `async with` 拿会话，L58 执行 `await session.execute(...)`。假设 `PG_PASSWORD` 写错，或者 `PG_DB='eduagent'` 不存在，分别会在哪一行报错？`create_async_engine` 会不会在创建时就连接数据库并验证？如果查询返回零行，L60 的 `fetchall()` 返回什么？

**口述答案。** 密码错误和数据库不存在通常都在 L58 的 `session.execute` 才暴露：引擎和会话工厂是惰性配置，真正借连接、发查询时才建立网络连接并认证。`create_async_engine` 不会立即验证密码；`AsyncSessionFactory()` 也不一定马上连接。零行时 `fetchall()` 返回空列表 `[]`，不是 `None`。

**展开推导。**

1. L27 的 `create_async_engine` 解析 URL、准备连接池和驱动，通常不建立实际连接；它不会在这里发现密码错误。
2. L33 的 `async_sessionmaker` 只是保存“如何创建会话”的配置；L51 的 `async with` 创建会话对象，也可能延迟到第一条语句才借连接。
3. L58 的 `session.execute` 需要连接，连接池在这里建立连接并完成认证；密码错误、数据库不存在、网络不可达都在这一步以异常形式出现。
4. 查询成功但零行时，结果集是空的；`fetchall()` 返回 `[]`，循环/长度判断可以正常处理。

| 条件 | 可能报错的位置 | 说明 |
|---|---|---|
| 密码错误 | L58 `execute` | 连接认证失败 |
| 数据库不存在 | L58 `execute` | 连接时找不到库 |
| 主机不可达 | L58 `execute` | 建立连接失败 |
| 查询零行 | 不报错 | `fetchall()` 返回 `[]` |

**递进追问。**

**追问 1 · 怎样在启动时主动验证配置？** 在应用启动阶段执行一条最小查询（例如 `SELECT 1`），捕获连接/认证异常并快速失败；不要等到第一个业务请求才暴露。也可以配置连接池的 `pool_pre_ping`，在借连接时检查可用性。

**追问 2 · `expire_on_commit=False` 在这个例子里有影响吗？** 这个例子只执行 `text()` 查询，没有 ORM 对象，也没有 commit，所以这个参数不影响结果。它主要影响 ORM 对象在 commit 后是否过期；用 `text()` 时不要把它当成“查询结果缓存”的开关。

**常见误答。** “`create_async_engine` 会立即连接数据库，所以密码错误在 L27 就报。” 不会，引擎是惰性的；错误通常延迟到第一次真正执行语句。这个误答在本地数据库已启动、配置正确时无法验证。

### 题 2 · `fetchall()` 调两次，第二次还有数据吗？

**面试官问法。** L58 执行查询后，L60 调用 `ret.fetchall()` 并打印。如果紧接着再调用一次 `ret.fetchall()`，第二次返回什么？如果先调用 `ret.fetchone()`，再调用 `ret.fetchall()`，第二次返回的是全部行还是剩余行？返回的行对象打印出来是什么样子？

**口述答案。** 第二次 `fetchall()` 返回空列表 `[]`，因为第一次已经把结果游标读到底；`fetchall()` 读取的是“剩余行”，不是每次重新查询。先 `fetchone()` 再 `fetchall()` 时，`fetchall()` 只返回剩下的行，第一行已经被取走。行对象是 `Row`，打印出来像元组，例如 `[('eduagent',), ('postgres',)]`。

**展开推导。**

1. `session.execute` 返回一个结果对象，内部维护当前读取位置；`fetchall()` 从当前位置读到末尾，并推进位置。
2. 第一次 `fetchall()` 读走所有行，位置到末尾；第二次没有剩余行，返回 `[]`。
3. `fetchone()` 只读下一行并推进一位；之后再 `fetchall()`，从第二行开始读，所以不包含第一行。
4. `Row` 支持下标和属性访问；打印时通常显示为元组样式。需要重复遍历时，先把结果物化成列表（如 `rows = result.fetchall()`），再遍历 `rows`。

| 调用顺序 | 返回 |
|---|---|
| `fetchall()` 第一次 | 全部行 |
| `fetchall()` 第二次 | `[]` |
| `fetchone()` 后 `fetchall()` | 除第一行外的剩余行 |
| 查询零行时 `fetchone()` | `None` |

**递进追问。**

**追问 1 · 想多次遍历同一批结果，应该怎么做？** 先 `rows = result.fetchall()` 或 `result.all()` 把行取到一个列表，然后反复遍历这个列表；不要反复调用结果对象的 `fetchall()`。如果数据量大，考虑流式读取或分页，而不是一次性物化。

**追问 2 · 行对象和 `mappings()` 有什么区别？** 默认的 `Row` 可以按下标取值，也可以按列名属性访问；`mappings()` 返回 `RowMapping`，按列名键访问，适合不依赖列顺序的代码。两者都不等于普通 `dict`，需要普通字典时显式 `dict(row)`。

**常见误答。** “`fetchall()` 可以重复调用，每次都会重新查询并返回全部行。” 不会，它只读当前结果集的剩余行；重复调用第二次就是空列表。这个误答在只调用一次时无法发现。
