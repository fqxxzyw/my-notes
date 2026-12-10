# backend/dependencies.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/dependencies.py`，共 153 行。它提供两类 FastAPI 依赖：

1. `get_db()`：异步 SQLAlchemy 会话，正常结束自动 commit，异常自动 rollback；
2. `get_current_user()`：从 `Authorization: Bearer <jwt>` 解析用户，校验失败返回 401。

文件末尾还有一段 `__main__` 自测，直接连库、手签 JWT 验证。

## 异步引擎与会话工厂（L1–36）

```python
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    create_async_engine,
    async_sessionmaker
)
from backend.config import get_settings
settings = get_settings()

engine = create_async_engine(
    settings.database_url,
    pool_size=10,
    max_overflow=20,
    pool_pre_ping=True,
    echo=False,
)

AsyncSessionLocal = async_sessionmaker(
    engine,
    expire_on_commit=False
)

async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
```

**引擎参数。** `pool_size=10` 是常驻连接数，`max_overflow=20` 是高峰时最多额外开的连接；`pool_pre_ping=True` 在借连接前 ping，避免 MySQL/PostgreSQL 的 `wait_timeout` 断线；`echo=False` 不打印 SQL，调试时可临时打开。

**惰性连接。** `create_async_engine` 只解析 URL、准备连接池，通常不立即建立连接；第一个 `session.execute` 才借连接并认证。所以密码错、库不存在，通常在这里的第一次请求才暴露。

**`get_db` 的事务边界。** `yield` 之前只是拿会话；接口正常返回 → `commit()`；接口抛异常 → `rollback()` 后重新抛出。`async with` 退出时关闭会话。注意：如果接口内部已经手动 `commit`，这里的 `commit` 是第二次提交（通常是空事务），不会报错但要注意语义。

## JWT 鉴权 get_current_user（L38–85）

```python
from fastapi.security import (HTTPBearer,
                              HTTPAuthorizationCredentials)
from fastapi import Depends, HTTPException, status
from jose import JWTError, jwt

bearer_scheme = HTTPBearer()

async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
) -> dict:
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="无效的认证凭证",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = jwt.decode(
            credentials.credentials,
            settings.jwt_secret_key,
            algorithms=[settings.jwt_algorithm],
        )
        user_id: str = payload.get("sub")
        role: str = payload.get("role", "student")
        tenant_id: str = payload.get(
            "tenant_id", settings.default_tenant_id)

        if not user_id:
            raise credentials_exception

    except JWTError:
        raise credentials_exception

    return {"user_id": user_id,
            "role": role,
            "tenant_id": tenant_id}
```

**HTTPBearer。** 自动解析 `Authorization: Bearer <token>`；没有头或格式不对时，`HTTPBearer()` 默认直接返回 401/403，路由函数不会执行。默认 `auto_error=True`，所以缺失头在进入 `get_current_user` 之前就被拦截。

**解码。** `jwt.decode` 用 `jwt_secret_key` 和 `jwt_algorithm` 验签，同时校验 `exp`；签名错、过期、格式错都会抛 `JWTError`，统一转 401。

**字段。** `sub` 是用户 ID，必须存在；`role` 缺省 `student`，`tenant_id` 缺省 `tenant_default`。这意味着 Token 里没写 role/tenant 时会被当成学生/默认租户，不是拒绝。

**不查库。** 这里只信 Token 里的信息，不再查 `users` 表。所以管理员禁用账号、修改角色后，旧 Token 在过期前仍然有效；这是无状态 JWT 的取舍。

## 自测入口（L87–153）

```python
if __name__ == '__main__':
    import asyncio
    from sqlalchemy import text
    async def main():
        async for db in get_db():
            r = await db.execute(text(
                "SELECT current_database(), count(*) "
                "FROM information_schema.tables "
                "WHERE table_schema = :s"
                ),
                {"s": "public"}
            )
            row = r.fetchone()
            print("get_db 连到库:", row[0])
            print("在public中，表的数量:", row[1])

    asyncio.run(main())
```

**手动迭代依赖。** `get_db()` 是异步生成器；这里用 `async for db in get_db()` 模拟 FastAPI 注入。它只能迭代一次，因为生成器只 `yield` 一次。真实 FastAPI 请求里由框架负责推进和清理。

**JWT 自测。** 后面手签一个 `sub/role/tenant_id/exp` 的 Token，构造 `MockCredentials` 调 `get_current_user`；再用 `fake.token.123` 验证 401。这个自测不启动 HTTP 服务，适合单独排查鉴权。

## 面试题

### 题 1 · 接口正常返回和抛异常时，`get_db` 分别做什么？

**面试官问法。** 看 `get_db`：`yield session` 之后有 `commit()`，`except` 里有 `rollback()`。接口正常返回时，commit 在什么时候执行？接口抛异常时，rollback 会执行吗？如果接口内部已经手动 `commit`，外层再 commit 会怎样？如果接口返回的是流式响应，commit 的时机有什么不同？

**口述答案。** 正常返回时，FastAPI 在路由函数结束后恢复依赖生成器，执行 `commit()`；异常时把异常抛回 `yield`，`except` 捕获后 `rollback()` 再重新抛出。接口内部已手动 commit 时，外层再 commit 通常是空事务，不会报错，但事务边界不清晰。流式响应下，依赖清理的时机取决于响应完成/断开，不能假设 commit 一定在“路由函数返回”那一刻执行。

**展开推导。**

1. `yield session` 把会话交给路由；路由的 SQL 都在这个事务里。
2. 正常返回 → 生成器恢复 → `await session.commit()` → `async with` 退出关闭会话。
3. 路由抛异常 → 异常被抛回 `yield` → `except Exception` → `rollback()` → `raise`，异常继续给 FastAPI。
4. 内部已 commit → 事务已提交；外层 commit 开启并提交一个空事务，通常无害，但如果内部还想回滚之前的修改，已经晚了。
5. 流式响应：依赖的退出代码可能在响应完成后才执行；客户端断开/取消时，`CancelledError` 是 `BaseException`，`except Exception` 不捕获，但 `async with` 关闭会话通常会回滚未提交事务。

| 场景 | commit | rollback |
|---|---|---|
| 正常返回 | 执行 | 不执行 |
| 路由抛 Exception | 不执行 | 执行后重抛 |
| 内部已 commit | 外层空 commit | 之前已提交，无法回滚 |
| 流式/断开 | 取决于完成/取消 | 会话关闭时可能回滚 |

**递进追问。**

**追问 1 · 为什么不在每个接口里手动 commit？** 依赖统一管理事务边界，减少漏 commit/漏 rollback；但复杂业务可能需要更细的 savepoint/事务分段，这时要显式设计，不能完全依赖默认行为。

**追问 2 · `expire_on_commit=False` 有什么影响？** commit 后 ORM 对象不过期，仍可读属性，不会触发额外 SELECT；代价是对象可能持有旧值，需要自己判断是否 refresh。

**常见误答。** “`execute` 成功就已经提交。” 不会，提交在 `get_db` 的 commit；没有 commit 的修改会在会话关闭/回滚时丢失。

### 题 2 · JWT 验签通过后，为什么还要查 `sub`？禁用账号后旧 Token 还能用吗？

**面试官问法。** `get_current_user` 里 `payload.get("sub")` 为空时为什么要 401？`role`/`tenant_id` 缺省值是什么？如果管理员把用户 `is_active` 改成 false，或者把 role 从 student 改成 teacher，用户已经签发的 Token 会立刻失效/更新吗？

**口述答案。** `sub` 是用户身份的主键，没有它就无法定位用户，必须 401。`role` 缺省 student，`tenant_id` 缺省 `tenant_default`。禁用/改角色不会影响旧 Token：这里只验签和读 payload，不查 `users` 表；旧 Token 在 `exp` 之前仍然有效，role 也还是签发时的值。要立即失效，需要短 TTL + 刷新令牌、Token 版本号/黑名单，或每次请求查一次用户状态。

**展开推导。**

1. `jwt.decode` 只保证 Token 是服务端签发的、未过期；不保证用户仍然存在/启用。
2. `sub` 空 → 401；`role`/`tenant_id` 缺失 → 默认值，不是错误。
3. 禁用账号只改数据库，Token 不变；`get_current_user` 不查库，所以继续放行。
4. 改角色同理；下游用 `current_user["role"]` 做权限判断时，用的是旧角色。

| 操作 | 旧 Token |
|---|---|
| 禁用账号 | 仍有效到 exp |
| 修改角色 | 仍用旧 role |
| 修改密码 | 仍有效（除非有 token version） |
| 轮换 `jwt_secret_key` | 全部失效 |

**递进追问。**

**追问 1 · 怎么让禁用立即生效？** 在 `get_current_user` 里按 `sub` 查一次 `users.is_active`/`token_version`，或维护 Redis 黑名单；代价是每次请求多一次查库/缓存。也可以把 access token TTL 设短，用 refresh token 续期。

**追问 2 · JWT payload 能放敏感信息吗？** 不能。JWT 是签名不是加密，payload 可被 Base64URL 解码；密码、密钥、身份证等不要放。

**常见误答。** “JWT 验签通过就代表用户当前有效。” 验签只证明签发来源和完整性，不代表账号状态；账号状态要额外查。
