# main.py 源码精讲

## 文件定位与前置知识

这个 FastAPI 入口将请求解析、响应模型、数据库依赖、上传和 SSE 放在同一应用对照。HTTP 参数可能来自路径、查询串、JSON、multipart，或由依赖提供。数据库例子以下使用假设数据。

对应原文件 `07-Fastapi/main.py`。以下代码块从第一行到最后一行依次给出原文。

## 应用注册与健康检查（L1–24）

```python
from fastapi import FastAPI

app = FastAPI(title="EduAgent Demo")


@app.get("/")  # 首页：告诉访问者服务信息
async def root():
    return {
        "service": "EduAgent Demo",
        "docs": "/docs",
        "health": "/health",
    }


@app.get("/health")
async def health_check():
    return {"status": "ok"}


# todo 定义请求体响应体的数据类型
from pydantic import BaseModel, Field


# 请求体模型：前端要发来的数据长这样
```

FastAPI 实例持有路由表。装饰器在导入时登记方法与路径，函数到请求命中才运行。健康检查只反映该处理器能响应。

**分步推演**

1. GET /
2. 200 与 {"service":"EduAgent Demo","docs":"/docs","health":"/health"}
3. GET /health 返回200与 {"status":"ok"}

## 请求模型和成功、访客分支（L25–55）

```python
class LoginRequest(BaseModel):
    # ... 表示必填
    username: str = Field(..., description="用户名或邮箱")
    password: str = Field(..., description="密码")


# 响应模型：我们会返回的数据长这样
class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"  # 会自动填入默认值
    role: str


# todo 模型登录接口，使用自定义的请求体和响应体数据类型
@app.post("/login", response_model=TokenResponse)
async def login(req: LoginRequest):  # 参数类型是 Pydantic 模型
    # req 已经是解析并校验好的对象，直接用 req.username / req.password
    if req.username == "101" and req.password == "123456":
        return TokenResponse(
            access_token="fake-token-abc",
            role="student"
        )  # 没写token_type，会自动填入默认值
    # 登录失败：访客模式
    return {
        "access_token": "",
        "token_type": "bearer",
        "role": "guest"
    }


# todo 路径参数
```

username 和 password 由 JSON 体进入 Pydantic。路由比较两个固定示例值。成功时响应模型补 bearer，错误凭据返回教学用 guest。

**分步推演**

1. 101/123456
2. 200 与 {"access_token":"fake-token-abc","token_type":"bearer","role":"student"}
3. 改错密码得到 role=guest、空 token
4. 缺 password 在比较前返回422

## 路径标识与查询分页（L56–71）

```python
@app.get("/reviews/{review_id}")
async def get_review(review_id: str):
    # 访问 GET /reviews/abc-123 → review_id 自动等于 "abc-123"
    print(f"➡️ 收到review_id: {review_id}")
    return {"review_id": review_id, "status": "completed"}


# todo 查询参数
@app.get("/reviews")
async def list_reviews(page: int = 1, size: int = 10):
    # 访问 GET /reviews?page=2&size=20 → page=2, size=20
    # 不传则用默认值 page=1, size=10
    print(f"➡️ 列表页码: {page}, 每页数量: {size}")
    return {"page": page, "size": size}


```

路径中的字符串定位某条示例记录。列表路由从查询串读取整数，未传字段走默认。源码返回分页值作为演示。

**分步推演**

1. GET /reviews/r1
2. review_id='r1'
3. 200 {"review_id":"r1","status":"completed"}。GET /reviews?page=2
4. size 默认10
5. 200 {"page":2,"size":10}

## 异步会话的配置（L72–90）

```python
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import (
    create_async_engine, async_sessionmaker
)
from sqlalchemy import text

PG_USER = 'root'
PG_PASSWORD = '123456'
PG_HOST = '192.168.88.101'
PG_PORT = 5432
PG_DB = 'postgres'
engine = create_async_engine(
    f"postgresql+asyncpg://"
    f"{PG_USER}:{PG_PASSWORD}"  # 账号密码
    f"@{PG_HOST}:{PG_PORT}/{PG_DB}")  # IP 端口 数据库名
AsyncSessionFactory = async_sessionmaker(engine, expire_on_commit=False)


# todo 依赖函数
```

引擎依据模块常量配置 PostgreSQL 与 asyncpg，sessionmaker 统一创建会话。创建对象未必发起连接，老师查询才会使用连接。

**分步推演**

1. 导入应用
2. 注册工厂
3. 访问无需数据库的健康路由仍能直接返回

## 依赖先查数据，再交出会话（L91–125）

```python
async def get_teacher_withdb():
    async with AsyncSessionFactory() as session:
        try:
            # yield之前准备
            result = await session.execute(
                text("select * from users where role = 'teacher'"))
            ret = result.mappings().all()  # 获取全部查询结果
            # TODO 把结果或其他对象返回给接口
            yield (ret, session)  # 注意：只能返回一个整体
            # yield之后 接口函数执行完毕执行这里
            await session.commit()  # 接口正常结束后：提交事务
        except Exception:
            await session.rollback()  # 出错则回滚
            raise


# todo 依赖注入视图函数
from fastapi import Depends


@app.get("/my-reviews")
async def my_reviews(
        # 自动注入，执行函数，返回一个整体，只能用一个变量接收
        depends_ret=Depends(get_teacher_withdb),
):
    ret, session = depends_ret  # 拆开依赖函数的返回
    print("➡️ 在视图函数中，可以直接使用注入的依赖函数传递过来的结果和对象", ret)
    print(f'➡️ 数据库的session对象:', session)
    return {"content": ret}


# todo 文件上传
from fastapi import File, UploadFile


```

查询条件固定为 teacher，mappings 把列封装为映射。yield 将结果与会话交给 my_reviews，正常恢复时提交，异常进入 rollback 再传播。GET 中这个样例只有读操作。

**分步推演**

1. 假设 users 有 student01 与 teacher01
2. 查询只得到 teacher01 的行映射
3. 把 (老师列表,session) 给路由
4. 响应 content 为老师列表，依赖退出时清理

## 上传字段和字节计数（L126–137）

```python
@app.post("/upload", status_code=202)
async def upload(file: UploadFile = File(...)):  # ...表示必须有文件
    content = await file.read()  # 异步读取文件内容（bytes）
    return {"filename": file.filename, "size": len(content)}


# todo SSE流式响应
import asyncio
import json
from sse_starlette.sse import EventSourceResponse


```

multipart 字段 file 由框架解析为 UploadFile，一次 read 得到全部字节，len 计算字节数。

**分步推演**

1. 上传 a.txt，内容 b'abc'
2. 读出三字节
3. 202 {"filename":"a.txt","size":3}，缺 file 则422

## 把异步生成器接入 SSE（L138–155）

```python
@app.post("/chat/stream")
async def chat_stream():
    # event_generator 异步生成器函数
    async def event_generator():
        answer = "装饰器是一种包装函数的语法。"
        for char in answer:  # 模拟逐字生成
            await asyncio.sleep(0.1)
            # 每个事件是一个字典，data 里放 JSON 字符串
            yield {"data": json.dumps({"type": "token", "content": char})}
        yield {"data": json.dumps({"type": "done"})}  # 结束标志

    return EventSourceResponse(event_generator())


# todo 错误处理
from fastapi import HTTPException


```

响应对象按需推进生成器。固定答案逐字符产生 data，JSON 内区分 token 与 done。这里是 POST，可用支持读取响应流的客户端。

**分步推演**

1. 首块解码 {"type":"token","content":"装"}
2. 后续字符拼成“装饰器是一种包装函数的语法。”
3. 末块 {"type":"done"}

## 业务异常和启动入口（L156–174）

```python
@app.get("/404/{review_id}")
async def get_review(review_id: str):
    # 这个视图函数必返回404错误！模拟异常返回的情况
    print(review_id)
    review = None
    if review is None:
        raise HTTPException(status_code=404, detail="审查记录不存在")
    return review


# 在虚拟环境终端运行：uvicorn main:app --host 0.0.0.0 --port 8000 --reload
if __name__ == '__main__':
    import uvicorn

    uvicorn.run(
        app=app,
        host="0.0.0.0",
        port=8000
    )
```

路径参数用于演示查询，review 固定 None 进入404。第二个同名 get_review 会重绑模块名，旧路由仍引用原函数。文件直接运行时保护块启动 Uvicorn。

**分步推演**

1. GET /404/r1
2. review=None
3. 404 {"detail":"审查记录不存在"}

## 面试题

### 题 1 · 正确密码、错误密码、缺字段，分别是什么状态码和响应体？

**面试官问法。** 对 L63–76 的 `/login`，分别发送三种 JSON：`{"username":"101","password":"123456"}`、`{"username":"101","password":"wrong"}`、`{"username":"101"}`。三次请求的 HTTP 状态码、响应体和 `role` 分别是什么？缺字段的错误是在进入 `login` 函数之前还是之后产生的？如果处理函数返回的字典少了 `access_token`，而路由声明了 `response_model=TokenResponse`，又会怎样？

**口述答案。** 正确凭据返回 200，响应体是 `{"access_token":"fake-token-abc","token_type":"bearer","role":"student"}`；错误密码也返回 200，但响应体是 `{"access_token":"","token_type":"bearer","role":"guest"}`，这是代码里显式的“访客模式”，不是 401。缺 `password` 时，FastAPI 在调用 `login` 之前就完成请求体校验，返回 422，`detail` 里指出 `body`、`password`、`missing`，处理函数根本不会执行。如果处理函数返回的字典缺少 `TokenResponse` 的必填字段，响应模型校验会失败，通常返回 500（ResponseValidationError），而不是 422。

**展开推导。**

1. L49–52 的 `LoginRequest` 把 `username`、`password` 都声明为必填（`...`）。FastAPI 在进入路由前用 Pydantic 解析 JSON，缺字段直接产生 422。
2. L66 比较固定值；匹配时返回 `TokenResponse`，L58 的 `token_type` 默认值补成 `bearer`，所以成功响应包含三个字段。
3. 不匹配时 L72–76 返回一个普通字典，`role="guest"`、`access_token=""`；因为路由有 `response_model=TokenResponse`，FastAPI 仍会按模型校验并序列化这个字典，恰好字段齐全，所以是 200。
4. 如果返回的字典缺少必填字段，响应模型校验在“处理函数返回之后”失败，这是服务端契约错误，通常表现为 500；它和请求校验的 422 是不同阶段。

| 请求 | 状态码 | 响应体要点 | 发生阶段 |
|---|---|---|---|
| 正确凭据 | 200 | student、fake-token | 处理函数 |
| 错误密码 | 200 | guest、空 token | 处理函数 |
| 缺 password | 422 | detail: body/password/missing | 进入处理函数前 |
| 返回缺字段 | 500 | ResponseValidationError | 处理函数返回后 |

**递进追问。**

**追问 1 · 为什么错误密码不返回 401？** 因为这段代码把“凭据错误”设计成了访客模式，仍然返回 200。401 是认证失败的语义，但这里没有使用；要做真实登录，应在凭据不匹配时 `raise HTTPException(status_code=401, ...)`，而不是返回 guest。

**追问 2 · 这能作为真实认证吗？** 不能。用户名和密码是硬编码的，token 是 `fake-token-abc`，没有签名、过期时间、权限校验；它只演示请求体、响应模型和分支。真实认证要验证密码哈希、签发/校验 JWT 或会话，并在受保护路由上校验身份。

**常见误答。** “缺字段和密码错误都会返回 4xx。” 缺字段是 422，密码错误在本例是 200 guest；两者发生在不同阶段。这个误答在只测试成功路径时容易产生。

### 题 2 · 依赖里的 `yield` 之后，commit 和 rollback 分别什么时候执行？

**面试官问法。** L157–170 的 `get_teacher_withdb` 在 `yield (ret, session)` 之后写了 `await session.commit()`，异常分支写 `await session.rollback()`。`/my-reviews` 正常返回时，commit 在路由函数之前还是之后执行？如果路由函数抛异常，rollback 会执行吗？如果查询在 `yield` 之前就失败，路由函数还会被调用吗？如果客户端在流式响应中途断开，依赖的清理一定会执行吗？

**口述答案。** 正常返回时，路由函数先执行，依赖在 `yield` 处恢复，然后执行 commit；也就是说 commit 发生在响应处理完成之后。路由函数抛异常时，异常被抛回 `yield`，`except` 捕获后执行 rollback 并重新抛出，响应变成错误。查询在 `yield` 之前失败时，依赖没有交出值，路由函数不会被调用，`except` 回滚后异常继续向上。客户端断开/任务取消时，情况更复杂：`CancelledError` 在现代 Python 中属于 `BaseException`，`except Exception` 不一定捕获它；但 `async with` 退出时通常会关闭会话并回滚未提交事务，不能假设 commit 一定执行。

**展开推导。**

1. FastAPI 的 `Depends` 对异步生成器依赖的处理是：先执行 `yield` 之前的代码，拿到 yield 的值，调用路由；路由结束后，再恢复生成器执行 `yield` 之后的代码。
2. 正常路径：查询得到 `ret`，`yield (ret, session)` 把结果和会话交给 `my_reviews`；路由返回后，生成器恢复，L167 的 commit 执行。
3. 异常路径：路由抛异常，FastAPI 把异常抛回生成器的 yield 处；L168 的 `except Exception` 捕获，L169 rollback，L170 `raise` 继续传播，最终由 FastAPI 转成 500 或对应的 HTTP 错误。
4. 查询失败发生在 yield 之前，生成器直接进入 `except`，没有值交给路由，路由不会执行；rollback 后异常传播。
5. 取消/断开是 `CancelledError`，它通常是 `BaseException` 的子类，`except Exception` 不捕获；但 `async with AsyncSessionFactory()` 的退出会关闭会话，未提交事务通常回滚。具体清理行为要看 SQLAlchemy/驱动版本，不能把 commit 当成“一定执行”。

| 场景 | 路由是否执行 | commit | rollback |
|---|---|---|---|
| 正常返回 | 是 | 执行 | 不执行 |
| 路由抛 Exception | 是 | 不执行 | 执行后重抛 |
| 查询在 yield 前失败 | 否 | 不执行 | 执行后重抛 |
| 客户端取消/断开 | 已开始 | 通常不执行 | 由会话清理/实现决定 |

**递进追问。**

**追问 1 · 为什么把查询放在 `yield` 之前？** 这样路由拿到的是已经查好的结果，不需要自己再执行查询；同时把“获取资源”和“退出清理”放在同一个依赖里，路由只关心业务。代价是查询失败时路由不会执行，错误要在依赖或全局异常处理里转换。

**追问 2 · 测试时怎样不连数据库？** 用 `app.dependency_overrides[get_teacher_withdb] = fake_dependency`，让 fake 返回 `(固定行, 假会话)`；测试结束后清理 override。这样路由逻辑和响应格式可以独立验证，不需要真实 PostgreSQL。

**常见误答。** “`yield` 之后的 commit 一定会执行，因为它写在依赖里。” 只在正常完成时成立；路由异常、查询提前失败、取消/断开都可能跳过它。这个误答在只测成功路径时看起来成立。

### 题 3 · 两个同名 `get_review`，为什么 `/reviews/r1` 和 `/404/r1` 行为不同？

**面试官问法。** L94–98 定义了 `get_review` 并注册 `/reviews/{review_id}`；L262–269 又定义了同名 `get_review` 并注册 `/404/{review_id}`。文件加载后，`GET /reviews/r1` 返回什么？`GET /404/r1` 返回什么？模块里的名字 `get_review` 最终指向哪个函数？如果直接调用 `get_review("r1")`，结果是什么？

**口述答案。** `/reviews/r1` 仍返回 200 和 `{"review_id":"r1","status":"completed"}`；`/404/r1` 返回 404 和 `{"detail":"审查记录不存在"}`。第二个 `def get_review` 只重绑了模块名，已经注册的路由仍然持有第一个函数对象，所以不会被替换。文件加载后，模块名 `get_review` 指向第二个函数；直接调用它会走 404 分支。

**展开推导。**

1. L94 的装饰器在定义第一个函数时执行，把“路径 + 方法 + 函数对象”登记进 `app` 的路由表；此时路由表保存的是第一个函数对象。
2. L262 再定义同名函数时，Python 只是把模块命名空间里的 `get_review` 重新绑定到新函数；它不会自动修改已经登记的路由。
3. 因此两个路径各自调用各自登记的函数：`/reviews/{review_id}` 用第一个，返回 200；`/404/{review_id}` 用第二个，固定 `review=None`，抛 404。
4. 直接调用 `get_review("r1")` 时，查找的是模块名，指向第二个函数，所以抛 `HTTPException(404)`；这和路由行为不同，容易让人误判。

| 入口 | 使用的函数 | 结果 |
|---|---|---|
| `GET /reviews/r1` | 第一个 `get_review` | 200，review_id/status |
| `GET /404/r1` | 第二个 `get_review` | 404，detail |
| 直接调用 `get_review("r1")` | 第二个（模块名最新绑定） | 抛 404 |

**递进追问。**

**追问 1 · 如果想让两个路由调用同一个函数，应该怎么写？** 用不同的函数名，或让一个函数根据参数/路径决定行为；不要依赖同名重定义。路由表保存的是函数对象，名字重复只会让阅读和调试更混乱。

**追问 2 · 这个现象和“Python 函数是一等对象”有什么关系？** 装饰器接收的是函数对象，路由表保存的是这个对象；模块名只是指向对象的标签。重新绑定标签不会改变已经保存的对象。理解这一点，才能解释为什么“同名覆盖”没有影响旧路由。

**常见误答。** “同名函数会覆盖前一个路由，所以 `/reviews` 也会变成 404。” 不会，路由表在装饰时就保存了旧函数对象；被覆盖的只是模块名。这个误答在只看源码顺序、不区分“注册”和“名字绑定”时最容易出现。

## 验证记录

使用进程内 ASGI 客户端验证健康检查、分页查询、登录及请求缺字段、上传、完整 SSE 数据与 404。老师查询依赖的真实库使用文中的假设数据推演。
