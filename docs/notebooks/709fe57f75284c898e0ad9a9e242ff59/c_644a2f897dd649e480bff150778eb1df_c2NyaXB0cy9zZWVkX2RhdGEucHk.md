# scripts/seed_data.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/seed_data.py`，共 91 行。它是本地开发的“账号初始化脚本”：向 PostgreSQL 的 `users` 表写入 4 个测试账号（admin / teacher01 / student01 / student02），密码统一用 bcrypt 哈希，已存在则跳过。

前置知识：

- 脚本不经过项目的 SQLAlchemy 会话，直接用 `asyncpg` 连库，图的是轻量、少依赖；
- `passlib.CryptContext(schemes=["bcrypt"])` 负责哈希；
- `.env.local` 用 `python-dotenv` 加载，路径基于 `__file__` 推导，不依赖当前工作目录；
- `users` 表有 `UNIQUE (tenant_id, email)`（`scripts/init_db.sql` L28），这是幂等插入的依据。

## 路径与配置加载（L20–39）

```python
def get_project_root() -> str:
    current_file = os.path.abspath(__file__)
    current_dir = os.path.dirname(current_file)
    return os.path.dirname(current_dir)

def get_abs_path(relative_path: str) -> str:
    return os.path.join(get_project_root(), relative_path)

env_file = get_abs_path(".env.local")
load_dotenv(env_file)
```

`__file__` 是 `scripts/seed_data.py`，`dirname` 两次得到项目根目录，所以无论从哪个目录执行，都能找到根目录下的 `.env.local`。这比 `load_dotenv(".env.local")` 稳，后者依赖 cwd。

连接串：

```python
DB_DSN = (
    f"postgresql://{os.getenv('DB_USER')}:{os.getenv('DB_PASSWORD')}"
    f"@{os.getenv('DB_HOST', 'localhost')}:{os.getenv('DB_PORT', '5433')}"
    f"/{os.getenv('DB_NAME', 'eduagent')}")
```

注意两点：

1. asyncpg 要的是 `postgresql://`，不能带 SQLAlchemy 的 `+asyncpg`；
2. 这里 `DB_PORT` 默认 **5433**，而 `backend/config.py` 的 `db_port` 默认 **5432**。实际值由 `.env.local` 决定（当前是 5432），但两处默认值不一致，换环境且漏配端口时会连错（按代码推导）。

密码直接拼进 URL，没有 `urllib.parse.quote`；如果密码含 `@`、`:`、`/` 等字符，DSN 会被解析错（按代码推导）。

## bcrypt 兼容性补丁（L13–17）

```python
import bcrypt as _b
import types as _t
if not hasattr(_b, "__about__"):
    _b.__about__ = _t.SimpleNamespace(
        __version__=getattr(_b, "__version__", "4.x"))
```

`passlib 1.7.4` 读取 `bcrypt.__about__.__version__` 判断版本，而 `bcrypt 4.1+` 移除了 `__about__`。不补这一下，`pwd_context.hash()` 会打 warning 甚至抛 `AttributeError`。补丁只补元数据，不改哈希算法。

`CryptContext(schemes=["bcrypt"], deprecated="auto")`：新哈希用 bcrypt，校验时若遇到旧 scheme 会标记 deprecated。bcrypt 自带随机 salt，同一密码两次哈希结果不同，这是正常行为。

## 插入逻辑（L43–86）

```python
users = [
    {"username": "admin", "email": "admin@eduagent.local",
     "pwd": "Admin@123456", "role": "admin"},
    ...
]
for u in users:
    await conn.execute("""
        INSERT INTO users (id, tenant_id, username, email, password_hash, role)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (tenant_id, email) DO NOTHING
        """,
        str(uuid.uuid4()), TENANT_ID, u["username"], u["email"],
        pwd_context.hash(u["pwd"]), u["role"])
```

执行前：数据库可连、`users` 表已由 `init_db.sql` 建好。条件命中：`(tenant_id, email)` 冲突时 `DO NOTHING`；因此：

- 首次运行：插入 4 行，`id` 是新 UUID，`password_hash` 是新 bcrypt；
- 再次运行：4 行都冲突，全部跳过；**已存在账号的密码、角色不会被更新**；
- 若改了脚本里的密码再跑，不会生效，必须手动 UPDATE 或先删用户。

`finally: await conn.close()` 保证异常时也释放连接。注意脚本没有 `try/except`，数据库连接失败或 SQL 错误会直接抛到 `asyncio.run`，进程非零退出。

打印语句固定输出“灌入 4 个”，不区分实际插入几条；要做真实统计应使用 `INSERT ... RETURNING id` 或 `execute` 的返回状态。

## 执行前 → 条件 → 执行后

| 阶段 | 状态/条件 | 结果 |
|---|---|---|
| 导入 | `.env.local` 存在且有 DB_* | `DB_DSN` 拼好 |
| 连接 | PostgreSQL 可达 | `conn` 建立 |
| 逐条插入 | `(tenant_id,email)` 不存在 | 插入 1 行 |
| 逐条插入 | 已存在 | 跳过，不更新 |
| 结束 | 无论成败 | `conn.close()` |
| 失败 | 连接/SQL 异常 | 异常上抛，脚本退出 |

## 面试题

### 题 1 · `ON CONFLICT (tenant_id, email) DO NOTHING` 能保证什么、不能保证什么？

**面试官问法。** 这个 seed 脚本重复运行会不会插重复账号？为什么冲突键选 `(tenant_id, email)` 而不是 `username`？如果第一次跑完后改了脚本里的密码，再跑会更新密码吗？

**口述答案。** 重复运行不会插重复，因为 `users` 表上有 `UNIQUE (tenant_id, email)`，冲突时 `DO NOTHING`。选 email 是因为它是登录/业务上的唯一标识，且唯一约束就是这两个字段的组合；username 没有唯一约束。改密码再跑不会更新，因为冲突分支什么都不做，密码哈希保持第一次的值。

**展开推导。**

1. `init_db.sql` L28 定义 `UNIQUE (tenant_id, email)`，`ON CONFLICT` 的推断目标必须能匹配这个唯一索引。
2. 不同租户可以有相同 email，所以冲突键带 `tenant_id`。
3. `DO NOTHING` 只跳过，不执行 `DO UPDATE`，所以 role、password_hash、username 都不会刷新。
4. 首次插入时 `uuid.uuid4()` 生成主键；冲突时这个 UUID 被丢弃，不产生副作用。
5. 若要“存在则更新”，应写 `DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role`。

| 场景 | 结果 |
|---|---|
| 首次运行 | 4 行插入 |
| 原样重跑 | 0 行插入，无报错 |
| 改密码重跑 | 密码不变 |
| 改 email 重跑 | 新 email 作为新行插入 |

**递进追问。**

**追问 1 · 为什么密码每次都要重新 `hash()`，冲突时不是浪费吗？** 是在循环里先算参数再执行，冲突时哈希确实白算；但 bcrypt 成本不高（相对建库），且代码简单。要优化可以先查再插，或把哈希放到 `DO UPDATE` 里按需使用。

**追问 2 · 打印“灌入 4 个”准确吗？** 不准确，它打印的是列表长度，不是实际插入行数。真实统计需要 `RETURNING` 或 `cur.rowcount`。

**常见误答。** “`DO NOTHING` 会把旧行删掉重插。” 不会，冲突行原样保留。

### 题 2 · 为什么脚本用 asyncpg 而不是项目的 `AsyncSessionLocal`？bcrypt 补丁在补什么？

**面试官问法。** 项目里已经有 SQLAlchemy 异步会话，为什么这个脚本直接 `asyncpg.connect`？`bcrypt.__about__` 补丁解决什么问题？密码为什么不能存明文？

**口述答案。** seed 脚本只做一次性插入，不涉及 ORM 模型、关系加载和事务编排，直接用 asyncpg 更短、更少依赖；代价是 SQL 和参数要自己写，字段变更时不会像 ORM 那样有类型提示。bcrypt 4.1+ 删了 `__about__`，passlib 1.7.4 却要读它来判断版本，补一个 `SimpleNamespace(__version__=...)` 能让 passlib 正常工作。密码必须存哈希，数据库泄露时明文直接可用，bcrypt 还有 salt 和可调成本。

**展开推导。**

1. `asyncpg.connect(DB_DSN)` 建立单连接，`conn.execute` 直接跑参数化 SQL（`$1..$6`），天然防注入。
2. `pwd_context.hash()` 产出 `$2b$...` 格式，含 salt 和 cost；同一密码每次不同。
3. 补丁只在 `hasattr` 为假时执行，不覆盖真实 `__about__`。
4. 项目登录端用同一个 `CryptContext` 校验，所以哈希格式必须兼容。
5. 用 SQLAlchemy 的收益是模型/事务/连接池统一；代价是脚本要多初始化一套异步引擎。

| 方案 | 代码量 | 类型安全 | 事务/连接池 |
|---|---|---|---|
| asyncpg 直连 | 少 | 弱 | 手动 |
| AsyncSessionLocal | 多 | 强 | 内置 |

**递进追问。**

**追问 1 · 为什么不用 `uvicorn`/FastAPI 的依赖注入？** 这是离线脚本，没有请求上下文，直接连库最直接；依赖注入的 `get_db` 是为请求生命周期设计的。

**追问 2 · DSN 里密码含特殊字符怎么办？** 用 `urllib.parse.quote_plus` 编码，或改用 `asyncpg.connect(user=..., password=..., host=...)` 的关键字参数，避免 URL 解析歧义。

**常见误答。** “bcrypt 补丁是在改哈希算法。” 不是，它只补版本元数据，算法仍是 bcrypt。
