# demo.py 源码精讲

## 文件定位与前置知识

这是可以独立测试的 FastAPI 示例应用，模拟数据库和用户依赖。练习断言 HTTP 契约与响应流。

对应原文件 `10-fastapi的测试/demo.py`。以下代码块从第一行到最后一行依次给出原文。

## 建立无数据库的健康基线（L1–15）

```python
import asyncio
import json
from fastapi import FastAPI, Depends, HTTPException, File, UploadFile
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

app = FastAPI(title="EduAgent Demo")

# ---------- 健康检查 ----------
@app.get("/health")
async def health_check():
    return {"status": "ok"}

# ---------- 登录（请求体 + 响应模型） ----------
```

FastAPI 实例收集路由，health 只返回常量，用来确认应用分发可用。

**分步推演**

1. 请求 GET /health
2. 匹配异步处理函数
3. 200 {"status":"ok"}

## 验证登录数据并断言角色（L16–30）

```python
class LoginRequest(BaseModel):
    username: str = Field(..., description="用户名或邮箱")
    password: str = Field(..., description="密码")
class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    role: str
@app.post("/login", response_model=TokenResponse)
async def login(req: LoginRequest):
    if req.username == "student01" and req.password == "Student@123456":
        return TokenResponse(access_token="fake-token-abc", role="student")
    # 为了演示，错误的也返回 guest
    return TokenResponse(access_token="", token_type="bearer", role="guest")

# ---------- 路径参数与查询参数 ----------
```

必填字段来自 JSON，TokenResponse 给 token_type 默认值。学生示例与 main.py 的账号不同，错误凭据走 guest。

**分步推演**

1. student01/Student@123456
2. 200、student、fake-token-abc
3. 错误密码得到 guest 与空 token
4. 缺字段422

## 区分两种参数来源（L31–42）

```python
@app.get("/reviews/{review_id}")
async def get_review(review_id: str):
    return {"review_id": review_id, "status": "completed"}

@app.get("/reviews")
async def list_reviews(page: int = 1, size: int = 10):
    return {"page": page, "size": size}

# ---------- 依赖注入（模拟数据库 + 模拟鉴权） ----------
# 为了让你能直接测通，这里不强制要求传 Token，而是直接返回模拟用户。
# 但为了演示真实鉴权流程，加了一个可选的 Bearer Token 校验（非必须，以便测试）。
# 这里get_db和get_current_user分别模拟获取数据库会话对象和用户信息。
```

路径参数保持字符串。列表 page 和 size 从查询串解析成整数，未给用1和10。

**分步推演**

1. GET /reviews/r1
2. 200 {"review_id":"r1","status":"completed"}
3. GET /reviews?page=2 得 {"page":2,"size":10}

## 用模拟依赖隔离外部资源（L43–59）

```python
async def get_db():
    return {"db": "fake_session"}

# 模拟的当前用户（不校验 Token，直接返回）
async def get_current_user():
    return {"user_id": "test_user", "role": "student"}

@app.get("/my-reviews")
async def my_reviews(
    db = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    return {"user": current_user["user_id"], "data": "这是受保护的数据"}

# 如果你想知道带上真实 Authorization 头怎么测，这里额外写一个真实的 Bearer 校验示例（选看）
# 为了简化，依然不验签，只从Header取token展示
# auto_error=False 允许不带Token
```

get_db 提供假 session，get_current_user 返回 test_user。my_reviews 只从后者读 user_id。测试可覆盖依赖来替换用户。

**分步推演**

1. GET /my-reviews，未加 token
2. 注入 test_user
3. 200 {"user":"test_user","data":"这是受保护的数据"}

## 检验缺失请求头的行为（L60–72）

```python
bearer_scheme = HTTPBearer(auto_error=False)
@app.get("/secure-endpoint")
async def secure_endpoint(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme)
):
    if credentials is None:
        raise HTTPException(status_code=401, detail="请提供 Token")
    token = credentials.credentials
    # 真正的项目里，这里会补上这一行：
    # user = verify_jwt(token)  # 验签，如果失败就抛 401
    return {"message": f"收到您的 Token: {token[:10]}..."}

# ---------- 文件上传 ----------
```

HTTPBearer 负责提取可识别的 Bearer 头。auto_error=False 让路由自己处理缺失。成功分支只截取前十字符用于展示，没有签名验证。

**分步推演**

1. 无头
2. credentials=None
3. 401 {"detail":"请提供 Token"}
4. 示例头 Bearer abcdefghijkl 使 token[:10]='abcdefghij'，返回200

## 判断体积与状态码（L73–78）

```python
@app.post("/upload", status_code=202)
async def upload(file: UploadFile = File(...)):
    content = await file.read()
    return {"filename": file.filename, "size": len(content)}

# ---------- SSE 流式响应 ----------
```

文件来自 multipart 的 file 字段，read 交回 bytes。状态202由装饰器配置。

**分步推演**

1. 上传 a.txt 的 b'abc'
2. len=3
3. 202 {"filename":"a.txt","size":3}

## 断言完整流协议（L79–89）

```python
@app.post("/chat/stream")
async def chat_stream():
    async def event_generator():
        answer = "装饰器是一种包装函数的语法。"
        for char in answer:
            await asyncio.sleep(0.1)  # 模拟逐字生成
            yield {"data": json.dumps({"type": "token", "content": char})}
        yield {"data": json.dumps({"type": "done"})}
    return EventSourceResponse(event_generator())

# ---------- 错误处理 ----------
```

异步生成器读取固定答案并逐字符产出 data，最后给 done。测试解析事件中 JSON 值，避免把 HTTP 分块与应用事件混在一起。

**分步推演**

1. 首事件 content='装'
2. 拼接获得“装饰器是一种包装函数的语法。”
3. 最后收到 {"type":"done"}

## 让业务查询明确失败（L90–102）

```python
def find_review(review_id: str):
    return None  # 模拟查不到

@app.get("/reviews-with-error/{review_id}")
async def get_review_with_error(review_id: str):
    review = find_review(review_id)
    if review is None:
        raise HTTPException(status_code=404, detail="审查记录不存在")
    return review


# 在终端，进入当前文件所在路径，运行：
# uvicorn demo:app --reload --host 0.0.0.0 --port 8000
```

find_review 接收路径值，演示恒返回 None。路由把缺记录翻译成 HTTPException，而不是空的200。

**分步推演**

1. GET /reviews-with-error/r1
2. find_review('r1') 得 None
3. 404 {"detail":"审查记录不存在"}

## 面试题

### 题 1 · 登录、缺字段、缺 Token 分别该断言什么状态码？

**面试官问法。** 用测试客户端分别请求：`POST /login` 发送正确凭据 `student01/Student@123456`；发送错误密码；发送缺少 `password` 的 JSON；`GET /secure-endpoint` 不带 `Authorization`；带 `Authorization: Bearer abcdefghijkl`；`GET /my-reviews`。请分别说出状态码和响应体的关键字段。哪些是请求校验失败，哪些是业务分支，哪些是依赖/认证失败？

**口述答案。** 正确登录 200，`role=student`、`access_token=fake-token-abc`；错误密码 200，`role=guest`、空 token；缺 `password` 是 422，`detail` 指向 `body/password/missing`，处理函数不执行；`/secure-endpoint` 无头是 401，`detail="请提供 Token"`；带 Bearer 头是 200，`message` 里包含 token 前 10 个字符；`/my-reviews` 是 200，返回 `test_user` 和受保护数据。422 是请求校验失败，200 guest 是业务分支，401 是缺少凭据的依赖/认证失败，404 则是资源不存在。

**展开推导。**

1. L47–52 的 `/login` 用 `LoginRequest` 校验请求体；字段缺失在进入函数前由 FastAPI 返回 422。
2. 凭据匹配时返回 `TokenResponse(role="student")`；不匹配时返回 `TokenResponse(role="guest", access_token="")`，两者都是 200。
3. L124–134 的 `/secure-endpoint` 用 `HTTPBearer(auto_error=False)`；没有头时 `credentials is None`，路由主动 `raise HTTPException(401)`；有头时只取 `credentials.credentials` 并截断展示，没有验签。
4. L101–106 的 `/my-reviews` 依赖 `get_db` 和 `get_current_user`；后两者是模拟依赖，返回 `test_user`/`fake_session`，所以 200。

| 请求 | 状态码 | 关键响应 | 类型 |
|---|---|---|---|
| 正确登录 | 200 | student/fake-token | 业务成功 |
| 错误密码 | 200 | guest/空 token | 业务分支 |
| 缺 password | 422 | body/password/missing | 请求校验 |
| 无 Bearer | 401 | 请提供 Token | 认证依赖 |
| 有 Bearer | 200 | token 前十字符 | 业务成功 |
| `/my-reviews` | 200 | test_user | 模拟依赖 |

**递进追问。**

**追问 1 · 怎样测试“不同用户”而不连数据库？** 用 `app.dependency_overrides[get_current_user] = lambda: {"user_id": "other", "role": "teacher"}` 替换依赖，测试结束后清理 override；如果路由还依赖 `get_db`，可以只覆盖需要改变的那个，或两个都覆盖成假对象。这样测试只验证路由逻辑和响应契约。

**追问 2 · Bearer 头解析成功就能证明用户可信吗？** 不能。这里只提取了 token 字符串并截断展示，没有验签、过期检查或权限判断；真实系统必须校验签名和 claims，失败时返回 401/403。

**常见误答。** “错误密码应该断言 401。” 这个 demo 把错误密码设计成 200 guest；401 只出现在缺 Bearer 的 `/secure-endpoint`。测试要按当前应用的契约断言，不能按“通常的登录语义”想当然。

### 题 2 · 怎么测 `/chat/stream` 的 SSE？为什么不直接断言 HTTP 分块？

**面试官问法。** L170–178 的 `/chat/stream` 返回 `EventSourceResponse(event_generator())`，生成器逐字符 `yield {"data": json.dumps({"type":"token","content":char})}`，最后 `yield {"data": json.dumps({"type":"done"})}`。测试应该断言什么？能不能把整个响应体当普通 JSON 解析？为什么不能断言“每个 HTTP 分块等于一个字符”？如果测试里用两个不同的事件循环/TestClient，可能遇到什么问题？

**口述答案。** 应该按 SSE 协议解析：响应体由若干 `data: ...` 帧组成，帧之间用空行分隔；对每个 `data` 的 JSON 解码，收集 `type="token"` 的 `content`，拼接后应等于固定答案“装饰器是一种包装函数的语法。”，最后断言收到 `{"type":"done"}`。不能把整个响应体当一个 JSON，因为它有多帧、每帧带 `data:` 前缀。不能断言 HTTP 分块等于一个字符，因为 TCP/HTTP 分块边界和应用的 SSE 事件边界不是一回事，可能合并或拆分。文档的验证记录还提到：用两个不同 TestClient 事件循环测 SSE 时，sse-starlette 的进程级事件绑定可能留在旧循环；把请求放到同一个异步事件循环/ASGITransport 里更稳。

**展开推导。**

1. `EventSourceResponse` 把生成器产出的字典序列化成 SSE 帧，通常是 `data: {json}\n\n`；一个字符一帧，但网络层可能把多帧合在一次读取里。
2. 测试应使用支持流式读取的客户端（如 `httpx.AsyncClient` + `ASGITransport`），按 `\n\n` 切帧，解析每帧的 `data:` 行，再 `json.loads`。
3. 断言应用层语义：token 内容拼接等于固定答案，事件类型序列以 done 结束；不要断言字节数、分块数量或首帧时间，这些受缓冲/网络/实现影响。
4. 事件循环问题：`sse-starlette` 可能有进程级的事件/循环绑定；不同 TestClient 各自创建循环时，第二次可能引用旧循环。把测试放在同一个 async 循环里，或用 `ASGITransport` 避免跨循环。

| 断言对象 | 是否稳定 | 说明 |
|---|---|---|
| 拼接后的 token 文本 | 稳定 | 应用层答案 |
| 最后的 `type=done` | 稳定 | 协议结束标志 |
| HTTP 分块边界 | 不稳定 | 受传输/缓冲影响 |
| 首帧到达时间 | 不稳定 | 需真实流式连接另测 |

**递进追问。**

**追问 1 · 如果少了一个字符，测试会怎样？** 拼接后的文本与固定答案不相等，断言失败；这能定位到内容问题。如果只是分帧方式不同（例如两帧合并），按协议解析后仍能得到相同文本，测试不应因此失败。

**追问 2 · 为什么要单独断言 `done`？** 因为它表示“正常结束”，与“只收到部分 token 就断开”区分开；只看文本前缀可能把半截回答当成成功。生产测试还应记录异常/取消状态。

**常见误答。** “直接 `response.json()` 解析 SSE 响应。” SSE 不是单个 JSON 文档，而是多帧文本；`response.json()` 会失败或只解析到部分内容。这个误答在只看一帧手写响应时可能碰巧成立。

## 验证记录

实测健康检查、登录与缺字段校验、分页、模拟用户、缺少 Bearer 头、上传、SSE 和 404。当前虚拟环境里，两个应用分别用不同 TestClient 事件循环测试 SSE 时，第二次遇到 sse-starlette 的进程级事件绑定在旧循环的问题。把两套请求放到同一个异步事件循环，以 httpx.ASGITransport 发送请求后，均收到完整正文和 done。这里验证事件内容，首帧到达时间需通过实际流式连接另测。
