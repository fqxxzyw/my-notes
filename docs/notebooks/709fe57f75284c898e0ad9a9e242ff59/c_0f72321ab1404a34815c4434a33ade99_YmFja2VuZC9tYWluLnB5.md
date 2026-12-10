# backend/main.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/main.py`，共 214 行。它是 FastAPI 应用入口：创建 `app`、注册 CORS、挂 `/api/v1` 总路由、挂两个 MCP 子应用，并用 `lifespan` 管理迁移、checkpoint 池、本地模型预热、MCP 生命周期和关闭清理。

## Windows 事件循环策略（L1–20）

```python
import sys
import asyncio
if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
```

**为什么放在最前。** Windows 默认的 Proactor 事件循环与 psycopg/asyncpg 的某些组合不兼容；`WindowsSelectorEventLoopPolicy` 改成 Selector 实现，保证异步 PostgreSQL 驱动可用。必须在创建任何事件循环之前设置。

**注释里的 conda 补丁。** L11–20 是给 Windows conda 环境补 `liblzma.dll` 搜索路径的代码，当前被三引号注释掉；如果运行环境报 `_lzma.pyd` 找不到 `liblzma.dll`，可以按注释启用。

## 配置、日志与 MCP 子应用（L22–43）

```python
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.config import get_settings
settings = get_settings()
from backend.core.logger import configure_logging, get_logger
from backend.api.router import api_router

from backend.mcp_server.knowledge_base_server import mcp as kb_mcp
from backend.mcp_server.web_search_server import mcp as ws_mcp

_kb_app = kb_mcp.streamable_http_app()
_ws_app = ws_mcp.streamable_http_app()
```

**执行顺序。** 导入 `get_settings` 时构造/缓存 `Settings`；如果 `.env.local` 缺必填项，这里就会抛 `ValidationError`，应用起不来。`api_router` 导入六个子路由；两个 MCP 模块各自创建 `FastMCP` 对象，再转换成 ASGI 子应用 `_kb_app`/`_ws_app`。这两个子应用在 `lifespan` 和 `app.mount` 之间共享同一实例。

## lifespan 前半：迁移、checkpoint 池、模型预热（L46–91）

```python
@asynccontextmanager
async def lifespan(app: FastAPI):
    configure_logging()
    logger = get_logger(__name__)
    logger.info("app.starting | env=%s port=%s",
                settings.app_env, settings.app_port)

    try:
        from backend.db.migrations import run_migrations
        await run_migrations()
    except Exception as e:
        logger.warning("app.migrations_failed | error=%s", e)

    try:
        from backend.core.memory import init_checkpoint_pool
        await init_checkpoint_pool()
    except Exception as e:
        logger.warning("app.checkpoint_pool_init_failed | error=%s", e)

    import asyncio
    try:
        from backend.core.reranker import BGEReranker
        from backend.core.query_classifier import QueryClassifier
        from backend.core.knowledge_base import BGEMEmbedder
        loop = asyncio.get_running_loop()
        await asyncio.gather(
            loop.run_in_executor(None, BGEReranker.get_instance),
            loop.run_in_executor(None, QueryClassifier.get_instance),
            loop.run_in_executor(None, BGEMEmbedder.get_instance),
        )
        logger.info("app.local_models_warmed_up")
    except Exception as e:
        logger.warning("app.local_models_warmup_failed | error=%s", e)
```

**迁移。** `run_migrations()` 失败只 warning，不拦启动；所以数据库密码错、表建不出来时，服务仍然会起来，直到第一个真正查库的请求才暴露。

**checkpoint 池。** `init_checkpoint_pool()` 内部会判断 `LANGGRAPH_CHECKPOINT_URL`；为空或初始化失败就把 `_checkpoint_pool` 置 `None`，后续 `get_memory_saver` 降级为 `MemorySaver`。

**模型预热。** 三个本地模型都是单例，首次加载慢；这里用 `run_in_executor` 并行加载，避免阻塞事件循环。预热失败也只 warning；第一次真正用到模型时，`get_instance()` 会再懒加载一次。

## lifespan 后半：MCP 生命周期、清理任务、关闭（L93–127）

```python
    async with _kb_app.router.lifespan_context(_kb_app):
        async with _ws_app.router.lifespan_context(_ws_app):
            import backend.core.memory as memory_module
            from backend.core.memory import _checkpoint_cleanup_loop
            memory_module._cleanup_task = asyncio.create_task(
                _checkpoint_cleanup_loop()
            )
            logger.info("app.checkpoint_cleanup_started")

            logger.info("app.started")
            yield

            logger.info("app.shutting_down")
            if memory_module._cleanup_task:
                memory_module._cleanup_task.cancel()
                try:
                    await memory_module._cleanup_task
                except asyncio.CancelledError:
                    pass
            logger.info("app.checkpoint_cleanup_stopped")

            from backend.core.memory import close_checkpoint_pool
            await close_checkpoint_pool()

            from backend.core.llm_factory import LLMFactory
            LLMFactory.clear_cache()
            logger.info("app.shutdown_complete")
```

**为什么手动嵌套 MCP lifespan。** `app.mount()` 只把子应用挂到路由上，不会自动调用子应用的 `lifespan`；FastMCP 的 `streamable_http_app()` 需要在启动时初始化会话管理器。这里用 `async with _kb_app.router.lifespan_context(_kb_app)` 手动进入，再进入搜索 MCP 的 lifespan。

**清理任务。** `_checkpoint_cleanup_loop` 每 24 小时清理 15 天前的 checkpoint。关闭时必须 `cancel()` 并 `await`，否则任务可能挂在旧循环上；随后关闭 checkpoint 连接池、清空 LLM 缓存。

## FastAPI 实例、CORS、路由与 MCP 挂载（L131–194）

```python
app = FastAPI(
    title="EduAgent API",
    description="AI 助教智能体系统 API",
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_router, prefix="/api/v1")
app.mount("/mcp/kb", _kb_app)
app.mount("/mcp/search", _ws_app)
```

**路由前缀。** `api_router` 自己在 `backend/api/router.py` 里给六个子路由加了 `/auth`、`/chat`、`/qa`、`/exam`、`/resume`、`/interview`；这里再统一加 `/api/v1`。所以最终路径是 `/api/v1/auth/login`、`/api/v1/qa/chat` 等。

**CORS。** 只放行本地开发端口 3000；`allow_credentials=True` 时不能把 `allow_origins` 写成 `"*"`，否则浏览器会拒绝。上线要换成实际前端域名。

**MCP 路径。** `app.mount("/mcp/kb", _kb_app)`，而 FastMCP 的端点是 `/mcp`，所以完整 URL 是 `/mcp/kb/mcp`；搜索 MCP 是 `/mcp/search/mcp`。这和 `config.py` 里的 `kb_mcp_server_url="http://localhost:8000/mcp/kb"` 对应，客户端再拼 `/mcp`。

## 健康检查与直接运行（L196–213）

```python
@app.get("/health", tags=["系统"])
async def health_check():
    return {"status": "ok", "env": settings.app_env}

if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
```

**健康检查只证明进程活着。** 它不查 PostgreSQL、Milvus、本地模型或 LLM；迁移失败时它仍然返回 `ok`。生产环境应另外做 readiness 检查。

**直接运行。** `python backend/main.py` 会走 `uvicorn.run(app, ...)`；更常用的是 `uvicorn backend.main:app --host 0.0.0.0 --port 8000`。

## 面试题

### 题 1 · 数据库密码写错，服务会启动吗？`/health` 会返回什么？

**面试官问法。** 假设 `.env.local` 里 `DB_PASSWORD` 写错，执行 `uvicorn backend.main:app`。`lifespan` 里的 `run_migrations()` 会怎样？服务会启动吗？`GET /health` 返回什么？第一个 QA 请求会在哪一步失败？

**口述答案。** `run_migrations()` 会抛连接/认证异常，但 `lifespan` 捕获后只 `logger.warning`，所以服务仍然启动。`/health` 返回 `{"status":"ok","env":...}`，因为它不查数据库。第一个 QA 请求在 `classify_query` 读 `qa_sessions.summary` 时失败，但那段有 try/except，只会 warning；如果 Milvus 也不可用，检索失败后走低置信度直答。登录请求会在 `get_db()` 借连接时失败。

**展开推导。**

1. L54–59：`run_migrations()` 包在 try/except 里，异常只 warning。
2. L196–208：`/health` 只读 `settings.app_env`，不触发任何依赖。
3. `get_db()` 在第一次 `async with AsyncSessionLocal()` 时借连接；密码错 → 认证失败。
4. QA 的 `classify_query` 读摘要失败被捕获；`retrieve` 的 Milvus 异常在 `_hybrid_search` 里被捕获并返回空，最终低置信度直答。

| 请求 | 结果 |
|---|---|
| 启动 | 成功 |
| `/health` | 200，ok |
| `/api/v1/auth/login` | 500/连接错误 |
| QA 问答 | 可能降级直答 |

**递进追问。**

**追问 1 · 这是不是应该改成启动失败？** 开发环境希望先起来看日志；生产环境应该把依赖健康放到 readiness，让编排系统摘流量。不要让 `/health` 假装依赖都正常。

**追问 2 · 迁移失败只 warning，表不存在时第一个请求会怎样？** 查询会报 `relation does not exist`；如果该段有 try/except，可能被吞掉；写库请求则会直接失败。迁移日志要能在启动日志里看到。

**常见误答。** “`/health` 返回 ok 就说明数据库正常。” 不对，它只是进程 liveness。

### 题 2 · 为什么 MCP 子应用要手动进入 lifespan？不进入会怎样？

**面试官问法。** `app.mount("/mcp/kb", _kb_app)` 之后，FastAPI 会不会自动调用 `_kb_app` 的 lifespan？代码为什么写 `async with _kb_app.router.lifespan_context(_kb_app)`？如果不写，MCP 端点会怎样？关闭时为什么还要取消 checkpoint 清理任务？

**口述答案。** 不会自动调用；`mount` 只挂 ASGI 应用，不管理子应用生命周期。FastMCP 的 `streamable_http_app()` 需要 lifespan 初始化会话管理器，所以必须手动进入。不进入的话，MCP 端点可能在运行时报“会话管理器未初始化”或直接不可用。关闭时取消并 await 清理任务，是为了让后台循环退出、释放连接池；否则任务可能挂在旧事件循环上。

**展开推导。**

1. L42–43 先创建 `_kb_app`/`_ws_app`；L192–194 mount 到 `/mcp/kb`、`/mcp/search`。
2. L95–96 用 `async with` 嵌套两个子应用的 `lifespan_context`；`yield` 期间子应用处于启动状态。
3. 不进入 lifespan，子应用的会话管理器/任务组没有初始化，`/mcp/.../mcp` 请求会失败。
4. 关闭时 L112–118 取消 `_cleanup_task` 并 await；L121–122 关闭 checkpoint 池；L125–126 清空 LLM 缓存。

| 操作 | 不做的后果 |
|---|---|
| 不进入 MCP lifespan | MCP 端点不可用/会话管理器未初始化 |
| 不取消清理任务 | 后台任务悬挂、资源不释放 |
| 不关 checkpoint 池 | 连接泄漏、关闭不干净 |
| 不清 LLM 缓存 | 进程退出时客户端未释放（影响较小） |

**递进追问。**

**追问 1 · 为什么两个 MCP 子应用要嵌套而不是并列 `gather`？** `lifespan_context` 是异步上下文管理器，嵌套 `async with` 能保证退出顺序；用 `gather` 进入/退出容易在异常时漏掉清理。嵌套写法简单、顺序明确。

**追问 2 · 清理任务里捕获了 `CancelledError` 吗？** `_checkpoint_cleanup_loop` 捕获 `CancelledError` 后 `break`；外层再 `await` 任务并吞掉 `CancelledError`，保证关闭不报错。

**常见误答。** “`app.mount` 会自动管理子应用生命周期。” 不会；这是 FastAPI/Starlette 的常见坑。

### 题 3 · Windows 下为什么要改事件循环策略？CORS 配置有什么限制？

**面试官问法。** L4–7 在 Windows 上设置 `WindowsSelectorEventLoopPolicy`，不设置会怎样？L141–155 的 CORS 只允许 3000 端口，`allow_credentials=True` 时能不能把 `allow_origins` 写成 `["*"]`？前端 5173 端口访问会怎样？

**口述答案。** Windows 默认 Proactor 事件循环与 psycopg/asyncpg 的某些组合不兼容，可能报事件循环/套接字错误；Selector 策略能避开。`allow_credentials=True` 时浏览器不允许 `Access-Control-Allow-Origin: *`，必须写具体源；代码只放行 3000，5173 会被 CORS 拒绝，需要把 5173 加进白名单或改前端端口。

**展开推导。**

1. L4–7 在导入 FastAPI/数据库驱动前设置策略；如果放到创建循环之后，可能不生效。
2. CORS 是浏览器行为：协议、域名、端口任一不同就是跨域；后端必须返回匹配的 `Access-Control-Allow-Origin`。
3. `allow_credentials=True` 用于携带 Cookie/Authorization；规范禁止与 `*` 组合。
4. 代码注释里给了上线白名单示例，但当前只启用 3000。

| 配置 | 结果 |
|---|---|
| Windows 不改策略 | psycopg 可能报循环不兼容 |
| `allow_origins=["*"]` + credentials | 浏览器拒绝 |
| 前端 5173 未在白名单 | CORS 预检失败 |

**递进追问。**

**追问 1 · 为什么把策略设置放在文件最前？** 事件循环策略要在创建循环前设置；FastAPI/uvicorn 启动时可能已经创建循环，晚了就不生效。

**追问 2 · CORS 能防住服务端到服务端的请求吗？** 不能。CORS 是浏览器同源策略的一部分，curl/服务端调用不受它限制；真正的鉴权要靠 JWT/网关。

**常见误答。** “CORS 是后端安全机制，能阻止别人调接口。” 它主要约束浏览器；不能替代认证。
