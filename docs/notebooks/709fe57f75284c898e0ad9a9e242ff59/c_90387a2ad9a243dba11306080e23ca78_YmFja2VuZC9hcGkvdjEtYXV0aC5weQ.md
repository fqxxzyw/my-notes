# backend/api/v1/auth.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/v1/auth.py`，共 180+ 行。它提供：

- `POST /api/v1/auth/login`：用户名/邮箱 + 密码登录，签发 JWT；
- `GET /api/v1/auth/me`：验证 Token，返回当前用户；
- 文件末尾有 bcrypt 哈希、JWT 编解码和接口自测。

## bcrypt/passlib 兼容补丁（L18–34）

```python
import bcrypt as _bcrypt_mod
import types as _types
if not hasattr(_bcrypt_mod, "__about__"):
    _about = _types.SimpleNamespace(
        __version__=getattr(_bcrypt_mod, "__version__", "4.x")
    )
    _bcrypt_mod.__about__ = _about
```

**为什么需要。** `passlib 1.7.4` 会读 `bcrypt.__about__.__version__`，而 `bcrypt>=4` 删掉了 `__about__`；不补会在导入/哈希时报警/报错。这里用 `SimpleNamespace` 注入一个假版本号，兼容新旧 bcrypt。

**代价。** 这是 monkey patch，升级 passlib/bcrypt 后要重新确认；更干净的做法是换 `pwdlib`/直接 `bcrypt`。

## 请求/响应模型（L43–53）

```python
class LoginRequest(BaseModel):
    username: str = Field(..., description="用户名或邮箱")
    password: str = Field(..., description="密码")

class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    role: str
    user_id: str
```

**请求。** 两个字段都必填；缺一个 FastAPI 在进入 `login` 前返回 422。**响应。** `token_type` 默认 bearer；`expires_in` 是秒；`role/user_id` 方便前端直接用。

## 签发 JWT（L55–67）

```python
def _create_access_token(data: dict, expires_minutes: int) -> str:
    settings = get_settings()
    payload = data.copy()
    expire = (datetime.now(timezone.utc) +
              timedelta(minutes=expires_minutes))
    payload["exp"] = expire
    return jwt.encode(payload,
                      settings.jwt_secret_key,
                      algorithm=settings.jwt_algorithm)
```

**payload。** 调用方传 `sub`（用户 ID）、`role`、`tenant_id`；函数补 `exp`。`datetime.now(timezone.utc)` 带时区，避免本地时区/UTC 混用。**签名。** HS256 对称密钥；`jwt_secret_key` 泄露等于所有 Token 可伪造。**不是加密。** payload 可被 Base64URL 解码，不要放密码/密钥。

## 登录流程（L70–132）

```python
@router.post("/login", response_model=TokenResponse)
async def login(req: LoginRequest, db: AsyncSession = Depends(get_db)):
    settings = get_settings()
    result = await db.execute(
        text("SELECT id, password_hash, role, tenant_id, is_active "
             "FROM users WHERE username = :val OR email = :val LIMIT 1"),
        {"val": req.username},
    )
    row = result.fetchone()

    if not row:
        raise HTTPException(401, "用户名或密码错误")
    if not row.is_active:
        raise HTTPException(403, "账号已被禁用，请联系管理员")

    loop = asyncio.get_running_loop()
    password_ok = await loop.run_in_executor(
        None, pwd_context.verify, req.password, row.password_hash)
    if not password_ok:
        raise HTTPException(401, "用户名或密码错误")

    token = _create_access_token(
        data={"sub": str(row.id), "role": row.role,
              "tenant_id": row.tenant_id},
        expires_minutes=settings.jwt_access_token_expire_minutes,
    )
    return TokenResponse(
        access_token=token,
        expires_in=settings.jwt_access_token_expire_minutes * 60,
        role=row.role,
        user_id=str(row.id),
    )
```

**参数化查询。** `:val` 同时匹配 `username`/`email`，防 SQL 注入；`LIMIT 1` 避免重复用户返回多行。**401 vs 403。** 用户不存在/密码错 → 401；账号禁用 → 403。**bcrypt 线程池。** `pwd_context.verify` 是 CPU 慢操作，放 `run_in_executor`，避免阻塞事件循环。**Token 内容。** `sub` 用字符串（JWT 标准建议），`role/tenant_id` 来自数据库。

## /me（L135–141）

```python
@router.get("/me")
async def get_me(current_user: dict = Depends(get_current_user)):
    return current_user
```

**作用。** 只做鉴权验证：Token 有效就返回 `{user_id, role, tenant_id}`；无效由 `get_current_user` 抛 401。它不查数据库，所以禁用/改角色不会反映在这里（见 dependencies 精讲）。

## 面试题

### 题 1 · 用户不存在、账号禁用、密码错误分别返回什么？

**面试官问法。** `/login` 收到三种请求：用户名不存在、`is_active=False`、密码错误。状态码和 `detail` 分别是什么？缺 `password` 字段呢？如果用户用邮箱登录，SQL 怎么匹配？

**口述答案。** 用户名不存在 → 401“用户名或密码错误”；账号禁用 → 403“账号已被禁用”；密码错误 → 401“用户名或密码错误”；缺 `password` → 422（请求体校验，进入函数前）。邮箱登录靠 `WHERE username = :val OR email = :val`，同一个 `:val` 同时匹配两列。

**展开推导。**

1. `result.fetchone()` 为空 → 401；不区分“用户不存在”和“密码错”，避免枚举用户。
2. 有行但 `is_active=False` → 403；这是明确的账号状态，不是凭据错。
3. `pwd_context.verify` 返回 False → 401。
4. 缺字段由 `LoginRequest` 的必填校验拦截，返回 422，`login` 不执行。

| 条件 | 状态码 | detail |
|---|---|---|
| 用户不存在 | 401 | 用户名或密码错误 |
| 密码错误 | 401 | 用户名或密码错误 |
| 账号禁用 | 403 | 账号已被禁用 |
| 缺 password | 422 | 请求体校验错误 |

**递进追问。**

**追问 1 · 为什么用户不存在也返回“用户名或密码错误”？** 防止攻击者枚举哪些用户名存在；统一提示更安全。代价是排障时用户不知道是用户名还是密码错。

**追问 2 · 为什么密码校验要放线程池？** bcrypt 故意慢（~100ms CPU），在 `async def` 里直接跑会占住事件循环；`run_in_executor` 让其他请求继续。

**常见误答。** “账号禁用也返回 401。” 代码明确用 403，语义是“认证通过但禁止访问”。

### 题 2 · JWT 里装了什么？禁用账号后旧 Token 还能用吗？

**面试官问法。** `_create_access_token` 的 payload 有哪些字段？`exp` 是什么时区？JWT 是加密的吗？如果管理员在用户登录后禁用账号，旧 Token 还能调 `/me` 吗？如果改角色呢？

**口述答案。** payload 有 `sub`（用户 ID）、`role`、`tenant_id`、`exp`；`exp` 用 UTC 时间。JWT 是签名（JWS），不是加密，payload 可解码。禁用/改角色后旧 Token 仍然有效：`/me` 只走 `get_current_user`，验签和过期，不查 `users` 表；role 还是签发时的值。要立即失效，需要短 TTL、token version/黑名单，或每次请求查用户状态。

**展开推导。**

1. `_create_access_token` 复制 `data`，补 `exp`；`jwt.encode` 用 HS256 签名。
2. `get_current_user` 用同一密钥验签，读 `sub/role/tenant_id`；不查库。
3. 禁用账号只改数据库；Token 不变，`/me` 继续返回旧 role。
4. 改角色同理；下游权限判断用旧 role。

| 操作 | 旧 Token |
|---|---|
| 禁用账号 | 仍有效到 exp |
| 修改角色 | 仍用旧 role |
| 修改密码 | 仍有效 |
| 轮换密钥 | 全部失效 |

**递进追问。**

**追问 1 · 怎么让禁用立即生效？** 在 `get_current_user` 里按 `sub` 查 `is_active`/`token_version`，或用 Redis 黑名单；也可以把 access token TTL 设短，用 refresh token 续期。

**追问 2 · payload 能放敏感信息吗？** 不能。JWT 只签名不加密，`sub/role/tenant_id` 可被解码；密码、密钥不要放。

**常见误答。** “JWT 是加密的，用户看不到 payload。” 不是，Base64URL 解码就能看；签名只保证完整性/来源。
