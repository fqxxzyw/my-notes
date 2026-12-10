# backend/mcp_server/web_search_server.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/mcp_server/web_search_server.py`，共 125 行。它把“联网搜索”包装成 MCP 工具 `web_search`，内部有两个后端：

1. **Tavily**（首选）：结构化搜索结果，需要 `TAVILY_API_KEY`；
2. **DuckDuckGo**（降级）：免费、无需 key，使用 `ddgs` 包的同步 `DDGS`。

集成模式下由 `backend/main.py` 挂到 `/mcp/search`，端点是 `/mcp/search/mcp`；独立模式下监听 `8002`，端点是 `/mcp`。

前置概念：

- **MCP 工具**：`@mcp.tool()` 注册的函数，参数注解 + docstring 生成 schema；返回值被 FastMCP 包装成 `content` 文本。
- **降级策略**：Tavily 失败不抛出，继续尝试 DuckDuckGo；DuckDuckGo 也失败则返回空列表，让 Agent 继续走“无外部资料”的直答分支。
- **同步库异步化**：`ddgs` 9.x 只提供同步 `DDGS`，用 `asyncio.to_thread` 包到线程里执行。

## FastMCP 实例（L10–14）

```python
mcp = FastMCP(
    name="EduAgent-WebSearch",
    stateless_http=True,
    json_response=True,
)
```

与知识库 Server 完全一致：无会话、JSON 响应。工具本身也不依赖会话状态，天然适合无状态模式。

## Tavily 后端（L19–42）

```python
async def _search_tavily(
        query: str, max_results: int, api_key: str) -> list[dict]:
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(
            "https://api.tavily.com/search",
            json={
                "api_key":             api_key,
                "query":               query,
                "max_results":         max_results,
                "include_answer":      False,
                "include_raw_content": False,
            },
        )
        resp.raise_for_status()
    return [
        {
            "title":   r.get("title", ""),
            "url":     r.get("url", ""),
            "snippet": r.get("content", "")[:500],
            "content": r.get("content", ""),
        }
        for r in resp.json().get("results", [])
    ]
```

**请求方式。** `POST https://api.tavily.com/search`，`api_key` 放在 JSON body；响应取 `results` 数组。Tavily 的真实鉴权方式/字段可能随服务版本变化（例如改用 `Authorization: Bearer`），本文件按当前代码推导，未实测。

**超时 15 秒。** 注意这是**服务端到 Tavily** 的超时，不是客户端到 MCP Server 的超时。QA 的 `web_search_node` 给 `call_mcp_tool` 只传了 `10.0` 秒；Tavily 若在 10–15 秒之间才返回，客户端会先超时，服务端线程/协程仍在跑，结果被丢弃。

**`trust_env` 没有关。** 与 `backend/mcp_server/client.py` 不同，这里 `httpx.AsyncClient(timeout=15.0)` 使用默认 `trust_env=True`，会读取环境代理。访问外网 Tavily 通常正需要代理；如果代理配置错误，这里也会失败并触发 DuckDuckGo 降级。

**`raise_for_status()`。** 401（key 无效）、429（限流）、5xx 都会抛 `httpx.HTTPStatusError`，由上层 `web_search` 捕获后降级。

**字段映射。** `title`/`url` 直接取；`snippet` 是 `content[:500]`，`content` 保留全文。`content` 缺失时 `""[:500]` 仍是空串，不会抛错。`max_results` 原样传给 Tavily，代码不再截断。

## DuckDuckGo 后端（L45–66）

```python
async def _search_duckduckgo(query: str, max_results: int) -> list[dict]:
    # from duckduckgo_search import DDGS
    from ddgs import DDGS

    def _sync_search() -> list[dict]:
        results = []
        with DDGS() as ddgs:
            for r in ddgs.text(query, max_results=max_results):
                results.append({
                    "title":   r.get("title", ""),
                    "url":     r.get("href", ""),
                    "snippet": r.get("body", "")[:500],
                    "content": r.get("body", ""),
                })
        return results

    return await asyncio.to_thread(_sync_search)
```

**为什么用 `to_thread`。** `ddgs` 9.x 移除了 `AsyncDDGS`，只剩同步 `DDGS`；直接在协程里循环会阻塞 MCP Server 事件循环。`asyncio.to_thread` 把整个同步搜索丢到线程池，效果与 `run_in_executor` 相同，写法更简洁。

**上下文管理器。** `with DDGS() as ddgs` 负责关闭底层 HTTP 会话；`ddgs.text(...)` 是生成器，逐条产出结果。

**字段映射。** DuckDuckGo 用 `href` 表示 URL、`body` 表示摘要；这里统一映射成和 Tavily 一样的 `url`/`snippet`/`content`，保证工具输出结构稳定。

**没有显式超时/地区/安全搜索。** 超时、region、safesearch 都用库默认值；如果 DDG 响应慢，线程会一直占用，客户端只能靠自己的 `call_mcp_tool` 超时断开，服务端线程仍可能继续跑。是否被限流、返回多少条取决于 DuckDuckGo 实际服务。

**导入位置。** `from ddgs import DDGS` 放在函数内，属于延迟导入：没装 `ddgs` 时，只有真正走降级才报 ImportError，不会影响 Tavily 路径和 Server 启动。注释里保留了旧的 `duckduckgo_search` 导入，说明做过包名迁移。

## `web_search` 工具的降级逻辑（L71–111）

```python
@mcp.tool()
async def web_search(
    query: str,
    max_results: int = 5,
) -> list[dict]:
    ...
    settings = get_settings()

    # 优先 Tavily，失败后降级 DuckDuckGo
    if settings.tavily_api_key:
        try:
            results = await _search_tavily(query, max_results, settings.tavily_api_key)
            logger.info("web_search_mcp.tavily_done", hits=len(results))
            return results
        except Exception as e:
            logger.warning("web_search_mcp.tavily_failed", error=str(e))

    try:
        results = await _search_duckduckgo(query, max_results)
        logger.info("web_search_mcp.ddgs_done", hits=len(results))
        return results
    except Exception as e:
        logger.error("web_search_mcp.ddgs_failed", error=str(e))
        return []
```

**输入。** `query` 必填；`max_results` 默认 5。QA 节点调用时传 `max_results=3`。

**参数来源。** `settings = get_settings()` 是 `lru_cache` 单例，`tavily_api_key` 来自 `.env.local` 的 `TAVILY_API_KEY`（大小写不敏感），默认空串。

**三个分支。**

| 条件 | 行为 | 返回 |
|---|---|---|
| `tavily_api_key` 非空且 Tavily 成功 | 直接返回 Tavily 结果 | Tavily list（可能为空） |
| key 非空但 Tavily 抛异常 | warning，继续 DDG | DDG list 或 `[]` |
| key 为空 | 跳过 Tavily，直接 DDG | DDG list 或 `[]` |
| DDG 也抛异常 | error，吞掉异常 | `[]` |

**关键细节：空结果不触发降级。** 只有 Tavily **抛异常**才会走 DuckDuckGo；如果 Tavily 正常返回 `[]`（没有命中、或服务返回空 `results`），代码在 L101 直接 `return results`，不会尝试 DDG。若希望“空结果也降级”，需要在 `return` 前判断 `if results:`。

**工具永远不向 MCP 抛搜索异常。** 两个后端都被 `try/except Exception` 包住，最坏返回 `[]`。只有参数 schema 错误、`get_settings()` 校验失败、导入失败等发生在 try 之外的异常才会变成工具错误。

**日志。** 用项目结构化 logger：`tavily_done`/`tavily_failed`/`ddgs_done`/`ddgs_failed`，`hits` 是结果条数，`error` 是异常字符串。

## 独立运行入口（L115–124）

```python
if __name__ == "__main__":
    import uvicorn
    from dotenv import load_dotenv

    sys.path.insert(0, str(__file__).split("/backend/")[0])
    load_dotenv(".env.local")

    port = int(os.getenv("WEB_SEARCH_MCP_SERVER_PORT", "8002"))
    print(f"Web Search MCP Server → http://localhost:{port}/mcp")
    uvicorn.run(mcp.streamable_http_app(), host="0.0.0.0", port=port)
```

**端口。** `WEB_SEARCH_MCP_SERVER_PORT`，默认 `8002`；不经过 `Settings`。

**和知识库 Server 相同的 Windows 路径坑。** `str(__file__).split("/backend/")[0]` 依赖正斜杠；Windows 下 `__file__` 是反斜杠，切分失败，插入的是文件路径，`from backend.config import get_settings` 可能 ImportError。项目里没有为这条独立入口做 Windows 兼容。

**`load_dotenv(".env.local")`** 相对当前工作目录，应从项目根目录启动。Web 搜索也依赖 `Settings`（至少 `tavily_api_key`），配置缺失时 `get_settings()` 可能因数据库/JWT 必填项直接校验失败——`Settings` 不只包含搜索配置。

**集成模式不需要这段入口。** `backend/main.py` 导入 `mcp` 后自己挂载；这段只在单独调试搜索服务时使用。

## 执行前状态 → 条件命中/参数来源 → 执行后结果/异常

执行前：MCP Server 已启动；`Settings` 可读；网络可达 Tavily 或 DuckDuckGo。

| 条件 | 代码位置 | 结果/异常 |
|---|---|---|
| 有 key，Tavily 成功 | L97–101 | 返回 Tavily 结果，0–`max_results` 条 |
| 有 key，Tavily 401/429/5xx/超时 | L102–103 | warning，降级 DDG |
| 无 key | L97 条件为假 | 直接 DDG |
| DDG 成功 | L105–108 | 返回 DDG 结果 |
| DDG  import/网络异常 | L109–111 | error，返回 `[]` |
| Tavily 返回空列表 | L99–101 | 直接返回 `[]`，**不降级** |
| 客户端 10s 超时、Tavily 15s 才返回 | 客户端侧 | 客户端抛 `TimeoutException`，服务端结果被丢弃 |
| 参数 `max_results` 非法（如负数） | 取决于后端 | 可能空结果或后端报错，未做本地校验 |

## 面试题

### 题 1 · Tavily 什么时候会降级到 DuckDuckGo？Tavily 返回空列表会降级吗？

**面试官问法。** `web_search` 里 `if settings.tavily_api_key` 和 `try/except` 分别控制什么？Tavily key 无效、限流、超时、正常但零结果，这四种情况分别走哪条分支？两个后端都失败时工具返回什么？QA 图会受什么影响？

**口述答案。** `if` 控制有没有 key：没 key 直接跳过 Tavily。`try/except` 只捕获 Tavily 的异常：401/429/5xx/超时都会 warning 后降级 DuckDuckGo。Tavily 正常返回空列表不算异常，会在 `return results` 处直接返回 `[]`，不会降级。DDG 也异常时 `error` 后返回 `[]`，工具本身不抛错。QA 的 `web_search_node` 拿到空列表后继续 `generate_direct`，只是没有外部资料可注入。

**展开推导。**

1. L90–94 延迟导入配置和 logger，`get_settings()` 取 `tavily_api_key`。
2. L97 只有 key 非空才进入 Tavily 分支。
3. L98–101 `try` 内成功就 `return`，包括空列表。
4. L102–103 任意 `Exception` → warning，不 `return`，继续往下。
5. L105–111 DDG 的 `try/except` 同样吞异常，最坏 `return []`。

| Tavily 情况 | 是否降级 | 最终结果 |
|---|---|---|
| 无 key | 是（直接 DDG） | DDG 结果/`[]` |
| key 无效 401 | 是 | DDG 结果/`[]` |
| 限流 429 | 是 | DDG 结果/`[]` |
| 超时 | 是（若在 15s 内） | DDG 结果/`[]` |
| 正常返回 `[]` | 否 | `[]` |
| 正常返回结果 | 否 | Tavily 结果 |

**递进追问。**

**追问 1 · 想让空结果也降级怎么改？** 把 `return results` 改成 `if results: return results`，否则记一条 warning 继续走 DDG；同时要考虑“Tavily 认为无结果”与“DDG 可能更差”的取舍。

**追问 2 · 降级会不会把错误藏起来？** 会。工具层只留日志，调用方只看到空列表，无法区分“没搜到”和“两个后端都挂了”。需要可观测性时应在返回值里带后端/错误标记，或让 `web_search_node` 记录 MCP 调用失败率。

**常见误答。** “Tavily 没结果会自动用 DuckDuckGo。” 代码只对异常降级，空列表直接返回。

### 题 2 · 为什么 DuckDuckGo 要用 `asyncio.to_thread`？客户端 10 秒、Tavily 15 秒的超时错配会怎样？

**面试官问法。** `ddgs` 9.x 的 `DDGS` 是同步的，直接在 `async def` 里 `for r in ddgs.text(...)` 会怎样？`asyncio.to_thread` 和 `run_in_executor` 有什么区别？MCP 客户端超时 10 秒、Tavily 内部超时 15 秒，谁先生效？超时后服务端在做什么？

**口述答案。** 同步 `DDGS` 会阻塞事件循环，其他 MCP 请求无法处理；`asyncio.to_thread` 把整个 `_sync_search` 丢到默认线程池，事件循环继续工作。它和 `run_in_executor(None, fn)` 本质相同，只是更简洁、自动使用当前 loop。客户端 10 秒先生效：`call_mcp_tool` 抛 `TimeoutException`，QA 节点降级为空结果；服务端协程/线程可能还在等 Tavily 的 15 秒超时，返回后结果无人接收。

**展开推导。**

1. `ddgs` 9.x 没有 `AsyncDDGS`（L48–49 注释），只能同步调用。
2. L54–64 `_sync_search` 在 `with DDGS()` 里遍历生成器，属于阻塞 I/O。
3. L66 `await asyncio.to_thread(_sync_search)` 把阻塞段移出事件循环。
4. QA 节点 L654–662 给 `call_mcp_tool` 传 `timeout=10.0`。
5. 服务端 Tavily `httpx.AsyncClient(timeout=15.0)`，比客户端多 5 秒。

| 阶段 | 超时 | 谁先触发 |
|---|---|---|
| QA → MCP Server | 10s | 先 |
| MCP Server → Tavily | 15s | 后 |
| MCP Server → DDG | 库默认 | 可能在客户端断开后继续 |

**递进追问。**

**追问 1 · 客户端断开后服务端会取消任务吗？** 不一定。MCP/ASGI 是否传播取消取决于服务器实现和连接状态；当前代码没有显式超时/取消，线程里的 DDG 搜索可能继续跑完。高并发时要给 DDG 也加超时或限制线程池。

**追问 2 · 为什么不把 Tavily 超时改成小于 10 秒？** 应该对齐：服务端超时应小于客户端超时，才能让降级逻辑在客户端放弃前完成。例如 Tavily 6–8 秒、DDG 也有上限，客户端 10 秒才有意义。

**常见误答。** “`async def` 里的同步调用会自动变成异步。” 不会，必须显式 `to_thread`/`run_in_executor`。

### 题 3 · 两个搜索后端的返回结构怎么统一？外部服务未实测时应该怎么验证？

**面试官问法。** Tavily 和 DuckDuckGo 的原始字段名不同，代码怎么把它们统一成同一套输出？`snippet` 为什么截 500 字？`max_results` 能保证返回条数吗？没有真实 key/网络时，怎么判断这段代码能不能工作？

**口述答案。** Tavily 用 `title`/`url`/`content`，DDG 用 `title`/`href`/`body`；两个函数都映射成 `title`/`url`/`snippet`/`content`，其中 `snippet` 是正文前 500 字，`content` 保留全文。`max_results` 只是传给后端的建议值，Tavily/DDG 都可能少返回或不返回，代码不补足。外部服务行为未实测：可以用 mock/录制的响应验证映射与异常分支，用真实 key 做一次端到端，并检查 401/429、空结果、超时三条路径。

**展开推导。**

1. Tavily L34–42：`r.get("title","")`、`r.get("url","")`、`r.get("content","")[:500]`。
2. DDG L58–63：`r.get("title","")`、`r.get("href","")`、`r.get("body","")[:500]`。
3. 两边都返回 `list[dict]`，FastMCP 再包装成 `content` 文本。
4. `max_results` 原样传后端，没有本地截断/补齐。
5. 外部服务未实测的行为（鉴权方式、字段、限流、空结果）只能按代码推导，需以实际服务为准。

| 后端 | 原始字段 | 统一后 |
|---|---|---|
| Tavily | `title` / `url` / `content` | `title` / `url` / `snippet` / `content` |
| DuckDuckGo | `title` / `href` / `body` | 同上 |

**递进追问。**

**追问 1 · 为什么 `snippet` 和 `content` 都保留？** `snippet` 短，适合直接拼进 Prompt 控制 token；`content` 全文留给需要细节的调用方。当前 QA 节点只取 `snippet` 前 300 字。

**追问 2 · 怎么测降级而不依赖外网？** 用 `httpx.MockTransport` 或 monkeypatch `_search_tavily` 抛异常，断言会调用 `_search_duckduckgo`；再 monkeypatch 两个函数都抛异常，断言返回 `[]`。真实服务只做少量冒烟测试。

**常见误答。** “`max_results=5` 就一定返回 5 条。” 不保证；搜索后端可能返回更少，代码也不补。
