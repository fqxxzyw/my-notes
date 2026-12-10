# backend/main_bak.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/main_bak.py`，共 40 行。从文件名、README（“入口备份”）和代码内容看，它是 **FastAPI 入口的备份/早期版本**，不是项目实际运行入口。实际入口是 `backend/main.py`，README 的启动命令也是：

```bash
uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

项目里没有任何模块导入 `main_bak`，测试也没有引用它。学习它的价值在于对比：它保留了“最小可运行 FastAPI + MCP 挂载”的骨架，可以清楚看到 `backend/main.py` 后来补了哪些生产化能力。

前置概念：

- **FastAPI `lifespan`**：应用启动/关闭时的异步上下文管理器；`yield` 前是启动逻辑，后是清理逻辑。
- **MCP 子应用**：`FastMCP.streamable_http_app()` 返回一个 Starlette 应用；`app.mount()` 只挂路由，不会自动执行子应用 lifespan。
- **`_session_manager.run()`**：FastMCP 内部的私有会话管理器上下文；进入后初始化 anyio task group，MCP 请求依赖它。

注意 L1 的注释写的是 `# backend/main.py`，是从主入口复制后未改，不能据此认为它就是主入口。

## 导入与路由注册（L3–12）

```python
import uvicorn
from fastapi import FastAPI
from backend.api.v1 import resume
from backend.api.v1 import auth
from backend.api.v1 import qa # qa agent 的 http api
from backend.api.v1 import exam # exam agent 的 http api
from backend.api.v1 import interview # interview agent 的 http api
from backend.mcp_server.knowledge_base_server import mcp as kb_mcp
from backend.mcp_server.web_search_server import mcp as ws_mcp
from contextlib import asynccontextmanager
```

**注册了 5 个业务路由**（L25–32）：`auth`、`resume`、`qa`、`exam`、`interview`；没有 `unified_chat`，所以没有 `/api/v1/chat` 统一入口。

**导入 `mcp` 对象。** `kb_mcp`/`ws_mcp` 是模块级单例，和 `backend/main.py` 导入的是同一类对象，但两个入口不会同时运行，各自进程内独立。

**没有导入 `get_settings`、日志、迁移、checkpoint、模型预热相关模块。** 这些都在 `backend/main.py` 里才出现。

## 用私有会话管理器驱动 MCP lifespan（L15–21）

```python
@asynccontextmanager
async def lifespan(app: FastAPI):
    # app.mount() 不会自动传播子应用 lifespan，必须在这里手动启动
    # _session_manager.run() 初始化 anyio task group，MCP 请求依赖它
    async with ws_mcp._session_manager.run():
        async with kb_mcp._session_manager.run():
            yield
```

**做的事。** 启动时先进入 Web 搜索的会话管理器，再进入知识库的；`yield` 期间两个 MCP 端点可用；关闭时按相反顺序退出。

**为什么必须手动进入。** `app.mount()` 只把 ASGI 子应用挂到路由表，Starlette 不会自动调用子应用的 lifespan。FastMCP 的 Streamable HTTP 传输需要会话管理器的 task group，不启动就会在请求时报“会话管理器未初始化”或直接不可用（按 FastMCP/ASGI 行为推导）。

**前提条件。** `streamable_http_app()` 必须已经调用过，`_session_manager` 才会被创建。本文件在 L33–34 挂载时调用了它，而挂载发生在模块导入阶段、uvicorn 启动 lifespan 之前，所以执行到 L19 时属性已存在。如果调整代码顺序（先跑 lifespan 再建子应用），这里会 `AttributeError: 'NoneType' object has no attribute 'run'`。

**私有 API 风险。** `_session_manager` 带下划线，不是 FastMCP 公开契约；升级 `mcp` 包可能改名/改语义。`backend/main.py` 后来改成 `_kb_app.router.lifespan_context(_kb_app)`，走 Starlette 公开的 lifespan 入口，更稳，也能执行子应用 lifespan 里的其他初始化。

**顺序。** 先 `ws` 后 `kb` 只影响启动/退出顺序，和 L33–34 的挂载顺序无关；没有资源共享，不存在依赖。

**没有做的事。** 没有日志初始化、数据库迁移、checkpoint 池、模型预热、后台清理任务、关闭时清缓存。它只负责“让 HTTP 和 MCP 端点能起来”。

## FastAPI 实例与挂载（L24–34）

```python
app = FastAPI(lifespan=lifespan)
app.include_router(auth.router, prefix="/api/v1/auth")
app.include_router(resume.router, prefix="/api/v1/resume")
app.include_router(qa.router, prefix="/api/v1/qa")
app.include_router(exam.router, prefix="/api/v1/exam")
app.include_router(interview.router, prefix="/api/v1/interview")
app.mount("/mcp/kb", kb_mcp.streamable_http_app())
app.mount("/mcp/search", ws_mcp.streamable_http_app())
```

**与 `backend/main.py` 的路由差异。**

| 路由 | main_bak | backend/main.py |
|---|---|---|
| `/api/v1/auth` | 有 | 有 |
| `/api/v1/resume` | 有 | 有 |
| `/api/v1/qa` | 有 | 有 |
| `/api/v1/exam` | 有 | 有 |
| `/api/v1/interview` | 有 | 有 |
| `/api/v1/chat`（unified_chat） | **无** | 有（经 `api_router`） |
| `/health` | **无** | 有 |
| `/docs`、`/redoc` | FastAPI 默认开启 | 显式配置 |

`backend/main.py` 用 `api_router` 一次性聚合六个子路由，再统一加 `/api/v1`；本文件是逐个 `include_router`，前缀直接写全。两者最终业务路径一致（除了缺失的 `/api/v1/chat`）。

**MCP 挂载。** 与主入口相同：`/mcp/kb` + FastMCP 默认 `/mcp` = `/mcp/kb/mcp`；搜索是 `/mcp/search/mcp`。

**没有 CORS。** 浏览器前端从 `localhost:3000` 调 `localhost:8000` 会被同源策略拦截，预检请求得不到 `Access-Control-Allow-Origin`。`backend/main.py` L141–155 补了只放行 3000 的 CORS。

**没有应用元数据。** `FastAPI(lifespan=lifespan)` 没传 `title`/`description`/`version`/`docs_url`/`redoc_url`；文档页仍可用，但信息是默认值。

## 直接运行入口（L36–40）

```python
if __name__ == '__main__':
    uvicorn.run(app, host="0.0.0.0", port=8000)

    # 如果在终端启动，进入项目路径下，输入命令：
    # uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

**实际怎么跑。** 从项目根目录执行 `uvicorn backend.main_bak:app --host 0.0.0.0 --port 8000`（或 `python -m uvicorn ...`、加 `--app-dir .`）通常可以运行：uvicorn 按导入字符串加载应用，前提是项目根在 `sys.path` 中。注释里给的命令仍然是 `backend.main:app`，进一步说明它是备份。

**`python backend/main_bak.py` 可能失败。** 直接运行脚本时，`sys.path[0]` 是 `backend/` 目录，不是项目根；`from backend.api.v1 import ...` 找不到顶层 `backend` 包，会 `ModuleNotFoundError`（除非设置了 `PYTHONPATH` 或在项目根以模块方式启动）。`backend/main.py` 也有同样问题，所以文档推荐 `uvicorn backend.main:app`。

**不是最新入口。** 没有版本号、没有迁移、没有预热；把它当成“能起 HTTP + MCP 的最小骨架”即可，不要假设它包含最新业务路由或生产配置。

## 与 `backend/main.py` 的差异总表

| 能力 | main_bak | backend/main.py |
|---|---|---|
| Windows Selector 事件循环 | 无 | L4–7 有 |
| `configure_logging()` | 无 | L48 有 |
| DB 幂等迁移 | 无 | L54–59 有 |
| checkpoint 连接池 | 无 | L62–67 有 |
| 三个本地模型并行预热 | 无 | L70–91 有 |
| MCP lifespan 驱动方式 | `_session_manager.run()`（私有） | `_kb_app.router.lifespan_context()`（公开） |
| checkpoint 定时清理任务 | 无 | L97–103 启动，关闭时取消 |
| 关闭时关池/清 LLM 缓存 | 无 | L120–127 有 |
| CORS | 无 | L141–155 有 |
| 总路由 `api_router` + unified_chat | 无 | L189 有 |
| `/health` | 无 | L196–208 有 |
| 应用元数据/docs 配置 | 无 | L131–138 有 |

## 执行前状态 → 条件命中/参数来源 → 执行后结果/异常

执行前：项目根目录、依赖已安装、`.env.local` 存在、PostgreSQL/Milvus 可能可用也可能不可用。

| 条件 | 代码路径 | 结果/异常 |
|---|---|---|
| `uvicorn backend.main_bak:app` | 模块导入 → mount → lifespan | 8000 端口起 HTTP，MCP 端点可用 |
| `python backend/main_bak.py` | `sys.path` 只有 `backend/` | 可能 `ModuleNotFoundError: backend` |
| `_session_manager` 尚未创建 | L19 访问 `None.run()` | `AttributeError` |
| 数据库表不存在 | 无迁移 | 首个查库请求报 `relation does not exist` |
| `LANGGRAPH_CHECKPOINT_URL` 已配 | 未调 `init_checkpoint_pool` | `_checkpoint_pool=None` → `MemorySaver`，重启丢会话 |
| 首次 QA 请求 | 未预热模型 | 现场加载 BGE-M3/Reranker，延迟高 |
| 浏览器前端 3000 调 8000 | 无 CORS | 预检失败，前端报跨域错误 |
| 请求 `/api/v1/chat` | 未注册 unified_chat | 404 |
| 请求 `/health` | 未定义 | 404 |
| 进程关闭 | lifespan 退出会话管理器 | 无清理任务/连接池需要关闭 |

## 面试题

### 题 1 · `main_bak.py` 是实际入口吗？直接 `python backend/main_bak.py` 会发生什么？

**面试官问法。** 看到 `backend/main_bak.py` 第一行写着 `# backend/main.py`，能说明它是主入口吗？README 的启动命令是什么？`python backend/main_bak.py` 和 `uvicorn backend.main_bak:app` 有什么区别？为什么后者能导入 `backend.api.v1`？

**口述答案。** 不能。文件名 `_bak`、README 标注“入口备份”、没有任何模块导入它，都说明不是实际入口；第一行注释是复制后没改。README 用的是 `uvicorn backend.main:app`。直接 `python backend/main_bak.py` 时 `sys.path[0]` 是 `backend/`，顶层 `backend` 包不可见，可能 `ModuleNotFoundError`；而 `uvicorn backend.main_bak:app` 按导入字符串加载，在项目根启动（或加 `--app-dir .` / 用 `python -m uvicorn`）能正常导入。

**展开推导。**

1. L1 注释与文件名矛盾，以文件名/README/引用关系为准。
2. `backend/main.py` 有迁移、预热、checkpoint、CORS、health 等，`main_bak` 都没有。
3. Python 直接运行脚本时把脚本所在目录放到 `sys.path[0]`；项目根不在路径里。
4. uvicorn 以导入字符串加载应用，工作目录在 `sys.path`，所以 `backend.*` 可导入。
5. 项目里 `grep main_bak` 只命中 README 的目录说明。

| 启动方式 | 能否导入 backend | 结果 |
|---|---|---|
| `uvicorn backend.main:app` | 能 | 实际入口 |
| `uvicorn backend.main_bak:app`（项目根） | 通常能 | 备份可运行 |
| `python backend/main_bak.py` | 通常不能 | 可能导入失败 |
| `PYTHONPATH=. python backend/main_bak.py` | 能 | 可运行 |

**递进追问。**

**追问 1 · 为什么保留 `_bak` 文件？** 作为回滚/对比参考，保留最小骨架，便于排查“主入口某段逻辑出问题时”是否是新增功能导致。生产仓库应明确标注或移出部署路径，避免误启动。

**追问 2 · 如果误把它部署上线，最先暴露什么问题？** 没有 CORS、没有迁移、没有 `/health`，前端和运维探活会先失败；Windows 上还可能因为没有 Selector 事件循环导致 asyncpg 不兼容。

**常见误答。** “文件头写着 `backend/main.py`，所以它就是入口。” 注释不是事实来源，要看启动命令和引用关系。

### 题 2 · `_session_manager.run()` 和 `_app.router.lifespan_context(_app)` 有什么区别？为什么必须手动进入？

**面试官问法。** `app.mount()` 之后，MCP 子应用的 lifespan 会自动执行吗？`main_bak` 为什么写 `async with ws_mcp._session_manager.run()`？`backend/main.py` 为什么改成 `_kb_app.router.lifespan_context(_kb_app)`？前者有什么风险？

**口述答案。** 不会自动执行；`mount` 只挂 ASGI 应用，不管理生命周期。FastMCP 的 Streamable HTTP 需要会话管理器的 anyio task group，所以必须手动进入。`main_bak` 直接调私有 `_session_manager.run()`，假设 `streamable_http_app()` 已经创建了管理器；`backend/main.py` 走 Starlette 子应用公开的 `router.lifespan_context`，会执行完整子应用 lifespan，不依赖私有属性，升级更安全。前者的风险是私有 API 变更、`_session_manager` 为 `None`、漏掉子应用 lifespan 里的其他初始化。

**展开推导。**

1. L33–34 `streamable_http_app()` 生成 ASGI 子应用，并创建/保存 `_session_manager`。
2. L19–20 手动 `run()`，初始化 task group。
3. `backend/main.py` L42–43 先保存 `_kb_app`/`_ws_app`，L95–96 进入它们的 `router.lifespan_context`。
4. 两种方式都能让端点可用；后者是 Starlette 公开机制，前者是 FastMCP 实现细节。
5. 如果 `streamable_http_app()` 在 lifespan 之后才调用，`main_bak` 会在 L19 访问 `None`。

| 方式 | 依赖 | 风险 |
|---|---|---|
| `_session_manager.run()` | FastMCP 私有属性 | 升级易碎、可能漏初始化 |
| `_app.router.lifespan_context(_app)` | Starlette 公开 API | 需要先创建子应用 |

**递进追问。**

**追问 1 · 两个子应用为什么要嵌套 `async with`？** 保证退出顺序确定；异常时上下文管理器会按相反顺序清理。用 `gather` 同时进入/退出容易在异常路径漏清理。

**追问 2 · 不进入 lifespan 具体会怎样？** 请求到达 MCP 端点时会话管理器/task group 未初始化，可能直接报错或挂起；具体错误取决于 FastMCP 版本，按代码推导是端点不可用。

**常见误答。** “`app.mount` 会自动传播 lifespan。” 不会，这是本项目两个入口都手写 lifespan 的原因。

### 题 3 · 用 `main_bak` 上线会缺什么？没有迁移、预热、CORS、清理任务分别有什么后果？

**面试官问法。** `main_bak` 能起 HTTP 和 MCP，为什么不能直接上线？没有 `run_migrations()` 时第一个请求会怎样？没有模型预热对首请求有什么影响？没有 CORS 前端会报什么？没有 checkpoint 池和清理任务，会话记忆会怎样？

**口述答案。** 它只有最小骨架。没有迁移：空库时首个查库请求报 `relation does not exist`，登录/问答都可能失败。没有预热：第一次 QA 请求才加载 BGE-M3/Reranker，延迟显著升高，可能触发客户端超时。没有 CORS：浏览器从 3000 调 8000 的预检失败。没有 `init_checkpoint_pool()`：`_checkpoint_pool` 保持 `None`，`get_memory_saver()` 降级 `MemorySaver`，会话记忆只在进程内，重启丢失；也没有定时清理任务和关闭时关池。

**展开推导。**

1. `main_bak` 的 lifespan 只有两个 `_session_manager.run()`，没有其他初始化。
2. `backend/main.py` L54–59 迁移失败只 warning，但至少会尝试建表；`main_bak` 完全不建。
3. L70–91 预热三个单例；`main_bak` 首次调用才懒加载。
4. L141–155 CORS 白名单；`main_bak` 没有中间件。
5. `memory.py` L51–59：`_checkpoint_pool is None` → `MemorySaver`。
6. `main_bak` 没有 `_checkpoint_cleanup_loop`，也没有 `close_checkpoint_pool`/`LLMFactory.clear_cache()`。

| 缺失 | 直接后果 | 影响面 |
|---|---|---|
| 迁移 | 表不存在，查库报错 | 登录、问答历史、业务写库 |
| 模型预热 | 首请求加载慢 | QA 首问延迟/超时 |
| CORS | 浏览器跨域失败 | 前端全部接口 |
| checkpoint 池 | 降级 MemorySaver | 会话记忆重启丢失 |
| 清理任务 | 无过期 checkpoint 清理 | 内存/存储增长（有池时） |
| 关闭清理 | 连接/客户端未释放 | 优雅关闭不彻底 |

**递进追问。**

**追问 1 · 为什么迁移失败只 warning 还能上线？** `backend/main.py` 的选择是“先让服务起来看日志”，依赖健康应放到 readiness；但 `main_bak` 连尝试都没有，连日志告警都没有，问题更隐蔽。

**追问 2 · `MemorySaver` 一定不能用吗？** 开发/单机可以；多副本、重启恢复、长对话需要 PostgreSQL checkpointer。当前 `LANGGRAPH_CHECKPOINT_URL` 为空时主入口也会降级，所以这是配置问题，不只是入口差异。

**常见误答。** “能启动就说明功能完整。” 启动只证明导入和 lifespan 没抛错，不证明数据库、模型、跨域、记忆都可用。
