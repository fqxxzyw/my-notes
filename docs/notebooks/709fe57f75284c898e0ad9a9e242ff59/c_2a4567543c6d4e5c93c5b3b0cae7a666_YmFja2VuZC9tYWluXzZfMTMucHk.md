# backend/main_6_13.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/main_6_13.py`，共 55 行。从命名（`6_13`，像 6 月 13 日的版本）、README 未提及、没有任何模块导入它来看，它是 **FastAPI 入口的一个历史变体/备份**，不是项目实际运行入口。实际入口是 `backend/main.py`：

```bash
uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

它和 `backend/main_bak.py` 同一个骨架，差异主要有两处：

1. **少了 `interview` 路由**，只注册 `auth`、`resume`、`qa`、`exam` 四个；
2. **多了 CORS 中间件**，只放行 3000 端口，5173/8080 被注释掉。

L1 的 `# backend/main.py` 同样是复制后未改的注释，不能当作入口身份的依据。

前置概念：

- **`FastAPI(lifespan=...)`**：启动/关闭钩子；这里只用来手动驱动两个 MCP 子应用的会话管理器。
- **CORS**：浏览器同源策略下的跨域白名单；协议/域名/端口任一不同即跨域。
- **MCP 子应用**：`streamable_http_app()` 生成 Starlette 应用，`mount` 到 `/mcp/kb`、`/mcp/search`；端点是前缀 + `/mcp`。

## 导入与路由注册（L3–11、L25–29）

```python
import uvicorn
from fastapi import FastAPI
from backend.api.v1 import resume
from backend.api.v1 import auth
from backend.api.v1 import qa
from backend.api.v1 import exam
from backend.mcp_server.knowledge_base_server import mcp as kb_mcp
from backend.mcp_server.web_search_server import mcp as ws_mcp
from contextlib import asynccontextmanager
...
app = FastAPI(lifespan=lifespan)
app.include_router(auth.router,   prefix="/api/v1/auth")
app.include_router(resume.router,   prefix="/api/v1/resume")
app.include_router(qa.router,   prefix="/api/v1/qa")
app.include_router(exam.router,   prefix="/api/v1/exam")
```

**注册的四个业务路由：**

| 路由 | 是否存在 | 说明 |
|---|---|---|
| `/api/v1/auth` | 是 | 登录/认证 |
| `/api/v1/resume` | 是 | 简历审查 |
| `/api/v1/qa` | 是 | 同步问答/SSE/历史 |
| `/api/v1/exam` | 是 | 试卷批改 |
| `/api/v1/interview` | **否** | 模拟面试接口 404 |
| `/api/v1/chat` | **否** | `unified_chat` 统一入口 404 |

`backend/main.py` 通过 `api_router` 聚合了六个子路由（含 `unified_chat` 和 `interview`），并统一加 `/api/v1`；本文件是逐个注册、前缀写全。若前端调 `/api/v1/interview/setup` 或 `/api/v1/chat`，在这个入口下会直接 404，不是业务代码报错。

**没有导入 `get_settings`、日志配置、迁移、checkpoint、模型预热。** 与 `main_bak` 一样，它只保证 HTTP 与 MCP 端点能起来。

## 手动驱动 MCP lifespan（L16–22）

```python
@asynccontextmanager
async def lifespan(app: FastAPI):
    # app.mount() 不会自动传播子应用 lifespan，必须在这里手动启动
    # _session_manager.run() 初始化 anyio task group，MCP 请求依赖它
    async with ws_mcp._session_manager.run():
        async with kb_mcp._session_manager.run():
            yield
```

**行为。** 启动时进入 Web 搜索、知识库两个会话管理器的 `run()`，`yield` 期间 MCP 可用，关闭时逆序退出。

**为什么需要。** `app.mount()` 不会自动执行子应用 lifespan；FastMCP 的 Streamable HTTP 请求依赖会话管理器的 anyio task group。不进入就会话未初始化、端点不可用（按 FastMCP/ASGI 行为推导）。

**前提。** L32–33 的 `streamable_http_app()` 必须在 lifespan 执行前调用，否则 `_session_manager` 为 `None`，L20 会 `AttributeError`。当前代码在模块导入阶段就挂载，所以顺序成立；这是对私有属性的隐式依赖，升级 `mcp` 包时要重点回归。

**与 `backend/main.py` 的差异。** 主入口先保存 `_kb_app`/`_ws_app`，再用 `_kb_app.router.lifespan_context(_kb_app)` 进入公开的 Starlette 子应用 lifespan；本文件直接调私有 `_session_manager.run()`。两者都能启动传输，前者更稳、能执行子应用 lifespan 的其他初始化。

## 挂载 MCP 子应用（L32–33）

```python
app.mount("/mcp/kb", kb_mcp.streamable_http_app()) # /mcp/kb/mcp
app.mount("/mcp/search", ws_mcp.streamable_http_app())
```

**最终端点。** FastMCP 默认端点是 `/mcp`，所以：

- 知识库：`http://localhost:8000/mcp/kb/mcp`
- 联网搜索：`http://localhost:8000/mcp/search/mcp`

这与 `backend/config.py` 的 `kb_mcp_server_url="http://localhost:8000/mcp/kb"`、`web_search_mcp_url="http://localhost:8000/mcp/search"` 对应；客户端会再拼 `/mcp`。

**没有保存子应用引用。** 主入口把 `streamable_http_app()` 的返回值存成 `_kb_app`/`_ws_app`，供 lifespan 使用；本文件在 `mount` 参数里就地创建，之后没有再引用。因为 lifespan 走的是 `mcp` 对象的 `_session_manager`，所以仍能工作；但如果以后要进入子应用 lifespan 或做关闭清理，就拿不到这个 ASGI 对象了。

## CORS 配置（L35–52）

```python
# TODO 前后端分离、后端设置CORS跨域中间件
# CORS：允许前端开发端口跨域访问（3000/5173/8080）
from fastapi.middleware.cors import CORSMiddleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        # "http://localhost:5173",
        # "http://localhost:8080",
        "http://127.0.0.1:3000",
        # "http://127.0.0.1:5173",
        # "http://127.0.0.1:8080",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
```

**当前实际放行。** 只有 `http://localhost:3000` 和 `http://127.0.0.1:3000`。注释写着 5173/8080，但都被注释掉，**不生效**；前端若跑在 Vite 默认 5173，会被浏览器 CORS 拦截。

**`allow_credentials=True` 的限制。** 携带 Cookie/Authorization 时，浏览器不允许后端返回 `Access-Control-Allow-Origin: *`；必须回显具体 Origin。这里用的是具体白名单，符合规范；若改成 `["*"]` + credentials，浏览器会拒绝。

**`allow_methods=["*"]` / `allow_headers=["*"]`。** 开发期方便，预检请求会放行任意方法和头；生产应收窄到实际使用的 `GET/POST/PUT/DELETE` 和 `Authorization/Content-Type`。

**与 `main_bak` 对比。** `main_bak` 完全没有 CORS；本文件有 CORS 但只放行 3000；`backend/main.py` 的 CORS 与这里完全一致（也只放行 3000）。所以这不是“6_13 独有缺陷”，而是主入口也保留的开发期配置。

**中间件位置。** `add_middleware` 必须在应用开始处理请求前调用；这里在模块导入阶段执行，没问题。

## 直接运行入口（L54–55）

```python
if __name__ == '__main__':
    uvicorn.run(app, host="0.0.0.0", port=8000)
```

**运行方式。** 从项目根目录执行 `uvicorn backend.main_6_13:app --host 0.0.0.0 --port 8000`（或 `python -m uvicorn ...`、加 `--app-dir .`）通常可以启动；前提是项目根在 `sys.path`。直接 `python backend/main_6_13.py` 与 `main_bak` 一样，存在 `sys.path[0]=backend/` 导致 `import backend.api...` 失败的风险。

**没有注释启动命令。** `main_bak` 底部还留着 `uvicorn backend.main:app` 的注释，本文件没有，进一步说明它是阶段性副本。

**不是最新入口。** 不要用它启动后判断“项目没有 interview 接口”或“没有统一聊天入口”；这些能力在主入口里。排查路由问题时先确认启动的是 `backend.main:app`。

## 与另外两个入口的差异

| 能力 | main_6_13 | main_bak | backend/main.py |
|---|---|---|---|
| auth/resume/qa/exam | 有 | 有 | 有 |
| interview | **无** | 有 | 有 |
| unified_chat `/api/v1/chat` | **无** | **无** | 有 |
| CORS | 有（仅 3000） | **无** | 有（仅 3000） |
| `/health` | **无** | **无** | 有 |
| Selector 事件循环 | 无 | 无 | 有 |
| 日志配置 | 无 | 无 | 有 |
| DB 迁移 | 无 | 无 | 有 |
| checkpoint 池 | 无 | 无 | 有 |
| 模型预热 | 无 | 无 | 有 |
| MCP lifespan | `_session_manager.run()` | 同左 | 子应用 `lifespan_context` |
| 清理任务/关闭清理 | 无 | 无 | 有 |
| 应用元数据 | 无 | 无 | 有 |

## 执行前状态 → 条件命中/参数来源 → 执行后结果/异常

执行前：从项目根启动、依赖已装、`.env.local` 存在。

| 条件 | 代码路径 | 结果/异常 |
|---|---|---|
| `uvicorn backend.main_6_13:app` | 导入 → mount → lifespan | 8000 起 HTTP，MCP 端点可用 |
| `python backend/main_6_13.py` | `sys.path` 限制 | 可能 `ModuleNotFoundError: backend` |
| 前端 3000 访问 | CORS 白名单命中 | 正常跨域 |
| 前端 5173 访问 | 白名单未命中 | 预检失败，浏览器报 CORS |
| 请求 `/api/v1/interview/*` | 未注册 | 404 |
| 请求 `/api/v1/chat` | 未注册 | 404 |
| 请求 `/health` | 未定义 | 404 |
| 空库首个查库请求 | 无迁移 | `relation does not exist` |
| 首个 QA 请求 | 无预热 | 现场加载模型，延迟高/可能超时 |
| 带 credentials 且 Origin 不在白名单 | CORS | 浏览器拒绝响应 |
| 进程关闭 | lifespan 退出 | 无额外清理 |

## 面试题

### 题 1 · `main_6_13.py`、`main_bak.py`、`main.py` 是什么关系？怎么判断该启动哪个？

**面试官问法。** 三个文件都在 `backend/` 下，第一行都像主入口。`main_6_13` 比 `main_bak` 少了什么路由、多了什么中间件？实际部署应该用哪个？如果误用 `main_6_13` 启动，哪些接口会 404？为什么不能凭文件名或第一行注释判断？

**口述答案。** `backend/main.py` 是实际入口，README 的 `uvicorn backend.main:app` 和所有引用都指向它；`main_bak` 是备份，`main_6_13` 是历史变体。`main_6_13` 比 `main_bak` 少了 `interview` 路由，多了只放行 3000 的 CORS；两者都没有 `unified_chat`、`/health`、迁移、预热、checkpoint 清理。误用 `main_6_13` 时 `/api/v1/interview/*` 和 `/api/v1/chat` 会 404。判断依据是启动命令、引用关系、README，而不是文件名或复制残留的注释。

**展开推导。**

1. L1 注释是 `# backend/main.py`，但文件名是 `main_6_13.py`，说明复制后未改。
2. L5–8 只导入 `resume/auth/qa/exam`，没有 `interview`、`unified_chat`。
3. L26–29 只注册四个路由；主入口通过 `api_router` 注册六个。
4. L37–52 有 CORS；`main_bak` 没有。
5. 项目内没有模块导入 `main_6_13`；README L155 指定 `backend.main:app`。

| 文件 | 角色 | interview | unified_chat | CORS |
|---|---|---|---|---|
| `backend/main.py` | 实际入口 | 有 | 有 | 有 |
| `backend/main_bak.py` | 备份 | 有 | 无 | 无 |
| `backend/main_6_13.py` | 历史变体 | 无 | 无 | 有 |

**递进追问。**

**追问 1 · 为什么这些变体还能运行？** 它们共享同一批路由模块和 MCP Server，只是初始化步骤被裁剪；只要依赖和环境齐全，骨架就能起。能运行不等于功能完整。

**追问 2 · 如何避免误启动？** 部署脚本/文档只写 `backend.main:app`；CI 增加路由清单冒烟测试（如 `/health`、`/api/v1/chat`）；备份文件移出可部署目录或加显式报错。

**常见误答。** “`main_6_13` 日期更新，所以是最新入口。” 文件名里的日期不是版本控制；仓库只有一次提交，无法据此排序，且它缺少主入口的大量能力。

### 题 2 · 这段 CORS 放行了哪些源？前端跑在 5173 会怎样？`allow_credentials=True` 时能写 `*` 吗？

**面试官问法。** L41–48 的 `allow_origins` 实际生效的是哪些？注释里的 5173/8080 为什么没用？前端 Vite 默认 5173 调 8000，浏览器会报什么？`allow_credentials=True` 和 `allow_origins=["*"]` 能一起用吗？CORS 能防住服务端直接调用吗？

**口述答案。** 实际只放行 `http://localhost:3000` 和 `http://127.0.0.1:3000`；5173/8080 被注释，不生效。前端在 5173 时，预检响应没有匹配的 `Access-Control-Allow-Origin`，浏览器拒绝，控制台报 CORS 错误。`allow_credentials=True` 时不能把 `allow_origins` 写成 `["*"]`，规范禁止通配符与凭据组合，必须写具体源。CORS 只约束浏览器，curl/服务端调用不受限制，不能替代鉴权。

**展开推导。**

1. L41–48 列表里只有 3000 两项是活跃的。
2. 跨域判定看协议、域名、端口；5173 ≠ 3000。
3. 预检 `OPTIONS` 由 `CORSMiddleware` 处理；Origin 不在白名单就不回显允许头。
4. 浏览器收到响应后自己拦截，请求可能已到达后端。
5. `allow_methods`/`allow_headers` 用 `*` 只影响预检放行范围，不改变 Origin 白名单。

| 前端地址 | 结果 |
|---|---|
| `http://localhost:3000` | 放行 |
| `http://127.0.0.1:3000` | 放行 |
| `http://localhost:5173` | 拒绝 |
| `http://localhost:8080` | 拒绝 |
| 生产域名 | 拒绝，需加白名单 |

**递进追问。**

**追问 1 · 为什么 `main_bak` 没有 CORS 也能用 Postman 调？** Postman/curl 不执行浏览器同源策略，不受 CORS 限制；CORS 只影响浏览器页面里的 JS。

**追问 2 · 生产环境怎么配？** 白名单写实际前端域名（含 www/子域名），方法收窄到实际使用，头收窄到 `Authorization`/`Content-Type`；带 Cookie 时保持具体 Origin，不要图省事写 `*`。

**常见误答。** “CORS 是后端安全机制，能阻止别人调接口。” 它主要约束浏览器；真正的访问控制靠 JWT/网关/鉴权依赖。

### 题 3 · 这个入口没有迁移和模型预热，第一个请求会经历什么？MCP 端点为什么还能用？

**面试官问法。** `main_6_13` 的 lifespan 只进入两个 `_session_manager.run()`，没有 `run_migrations()`、`init_checkpoint_pool()`、模型预热。服务启动后第一个登录请求、第一个 QA 请求分别可能发生什么？MCP 端点为什么仍然可用？`_session_manager` 从哪来？

**口述答案。** 没有迁移：如果数据库是空的，第一个登录/查库请求会因表不存在报错；如果之前用主入口跑过迁移，表已存在则不受影响。没有预热：第一个 QA 请求会现场加载 BGE-M3/Reranker（懒加载单例），延迟明显升高，可能触发客户端超时。没有 checkpoint 池：`_checkpoint_pool` 保持 `None`，`get_memory_saver()` 降级 `MemorySaver`，会话记忆只在进程内。MCP 端点仍可用，是因为 L32–33 调用了 `streamable_http_app()`，创建了 `_session_manager`，lifespan L20–21 又手动 `run()` 了它。

**展开推导。**

1. L16–22 只做会话管理器初始化，没有其他启动逻辑。
2. 迁移在主入口 L54–59；本文件没有，空库首个业务请求失败。
3. 预热在主入口 L70–91；本文件没有，模型在首次 `get_instance()` 时加载。
4. checkpoint 池在主入口 L62–67；本文件没有，`memory.py` L51–59 走 `MemorySaver` 分支。
5. `streamable_http_app()` 在 L32–33 于导入期执行，设置 `_session_manager`；lifespan 随后 `run()`。
6. 关闭时只退出上下文，不取消清理任务、不关池、不清 LLM 缓存（本来也没创建）。

| 首个请求 | 缺少的初始化 | 可能结果 |
|---|---|---|
| 登录/查库 | 迁移 | 表不存在 → 500/DB 错误 |
| QA | 模型预热 | 加载慢，首问延迟高/超时 |
| 多轮对话 | checkpoint 池 | MemorySaver，重启丢历史 |
| MCP 工具 | 无（已手动 run） | 正常，前提是子应用已创建 |
| 进程关闭 | 清理逻辑 | 无额外资源可清，但不优雅 |

**递进追问。**

**追问 1 · 为什么不在每个入口都复制主入口的 lifespan？** 复制会带来维护漂移；正确做法是只保留一个入口，把初始化抽成可复用函数。备份文件应明确不可部署，而不是维护三套启动逻辑。

**追问 2 · 没有预热，模型会加载几次？** 单例只加载一次；并发首请求可能同时触发 `get_instance()`，存在重复加载/竞争风险（取决于单例实现是否有锁）。预热的价值就是把这次加载提前到启动期并串行化。

**常见误答。** “lifespan 里没写迁移，FastAPI 也会自动建表。” 不会；建表来自显式 `run_migrations()`，本文件没有调用。
