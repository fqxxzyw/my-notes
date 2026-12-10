# test/check_search_duckduckgo.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_search_duckduckgo.py`，共 9 行。它是最小的搜索后端冒烟脚本：直接调用 `backend.mcp_server.web_search_server._search_duckduckgo`，打印结果。

前置知识：

- `_search_duckduckgo` 在 `web_search_server.py` L45–66；
- `duckduckgo-search` 6.x+ 移除了 `AsyncDDGS`，所以实现改成同步 `DDGS` + `asyncio.to_thread`；
- 返回 list[dict]，字段 `title/url/snippet/content`，其中 `snippet` 是 `content` 前 500 字。

依赖：`ddgs` 包（requirements.txt 已列 `ddgs==9.14.4`）、可访问 DuckDuckGo 的网络。脚本没有 `sys.path` 处理，因此需要项目根在 `sys.path`（在项目根运行或用 IDE 配置）。

## 调用（L4–9）

```python
from backend.mcp_server.web_search_server import _search_duckduckgo
import asyncio

ret = asyncio.run(_search_duckduckgo(
    "如何使用 Python 创建一个 HTTP 服务器？", 5
))
print(ret)
```

**参数。** 第一个是查询词，第二个 `max_results=5`。
**执行前。** 导入 `web_search_server` 会创建 `FastMCP` 实例（`stateless_http=True, json_response=True`），但不会启动服务；`_search_duckduckgo` 是纯函数。
**执行后。** 打印 list；最多 5 条。每条形如：

```python
{"title": "...", "url": "...", "snippet": "...", "content": "..."}
```

## 被调函数的实现（web_search_server.py L45–66）

```python
from ddgs import DDGS

def _sync_search() -> list[dict]:
    results = []
    with DDGS() as ddgs:
        for r in ddgs.text(query, max_results=max_results):
            results.append({
                "title": r.get("title", ""),
                "url": r.get("href", ""),
                "snippet": r.get("body", "")[:500],
                "content": r.get("body", ""),
            })
    return results

return await asyncio.to_thread(_sync_search)
```

**为什么 `to_thread`。** `DDGS` 是同步/阻塞库；直接在事件循环里跑会卡住其他协程。`asyncio.to_thread` 把它丢到线程池，效果类似 `run_in_executor`。
**字段映射。** DDG 返回 `href/body`，这里统一成 `url/content/snippet`，与 Tavily 的返回结构对齐，便于上层 `web_search` 工具无差别使用。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 导入 | 项目根在 path、`ddgs` 已装 | 能 import | 创建 FastMCP 实例（不启动） |
| 搜索 | 网络可访问 DDG | 查询 + max_results=5 | 最多 5 条 dict |
| 输出 | 无 | — | `print(ret)` |

**没有断言。** 返回 0 条也正常退出；网络错误、解析错误会由 `DDGS`/`httpx` 抛出并中断脚本。它只适合人工确认“DDG 这条路能通”。

## 面试题

### 题 1 · 为什么同步的 DDGS 要用 `asyncio.to_thread` 包？

**面试官问法。** `_search_duckduckgo` 是 `async def`，但内部用的是同步 `DDGS`，为什么？如果直接在协程里 `for r in ddgs.text(...)` 会怎样？`to_thread` 和 `run_in_executor` 有什么区别？返回结构为什么要统一？

**口述答案。** 同步库会阻塞事件循环；在 `async def` 里直接调用会让整个进程的其他请求停住。`asyncio.to_thread` 把阻塞调用放到默认线程池，事件循环可以继续调度。它和 `loop.run_in_executor(None, fn)` 本质一样，只是写法更简洁、自动拿当前循环。返回结构统一成 `title/url/snippet/content`，是为了让 Tavily 和 DDG 两个后端对上层透明。

**展开推导。**

1. `ddgs.text()` 内部是同步 HTTP + 迭代器。
2. 直接在协程里跑，单线程事件循环被占住。
3. `to_thread` 把 `_sync_search` 提交到线程池，返回 awaitable。
4. 线程池默认大小有限，大量并发搜索仍会排队。
5. 两个后端字段对齐后，`web_search` 工具可以“先 Tavily 失败再 DDG”而不改上层。

| 写法 | 事件循环 | 代码复杂度 |
|---|---|---|
| 直接同步调用 | 阻塞 | 低 |
| `to_thread` | 不阻塞 | 低 |
| `run_in_executor` | 不阻塞 | 中 |
| 原生异步库 | 不阻塞 | 取决于库 |

**递进追问。**

**追问 1 · `to_thread` 有上限吗？** 有，默认线程池大小有限；高并发搜索会排队。需要更大并发可以自定义 `ThreadPoolExecutor`，但要考虑 DDG 限流。

**追问 2 · 为什么不直接用异步 HTTP 调 DDG？** DDG 没有稳定官方 API，`ddgs` 封装了页面解析；自己实现异步版成本和维护风险更高。

**常见误答。** “`async def` 里的代码自动不阻塞。” 只有 `await` 的点会让出；同步调用照样阻塞。

### 题 2 · 这个脚本能说明什么，不能说明什么？

**面试官问法。** 脚本有断言吗？返回 0 条算失败吗？它能验证 `web_search` 工具的 Tavily→DDG 降级吗？如果字段名从 `href` 改成 `url` 会怎样？适合放进 CI 吗？

**口述答案。** 没有断言；0 条也算正常结束。它只直接调用 DDG 后端，不经过 `web_search` 工具，所以验证不了 Tavily 优先/DDG 降级。字段映射在函数内部完成，上游看到的是统一字段；如果 `ddgs` 版本改了返回键，`r.get("href","")` 会得到空串而不是报错，问题会被静默吞掉。依赖外网、无断言，不适合 CI。

**展开推导。**

1. `print(ret)` 是唯一输出。
2. `_search_duckduckgo` 不检查结果质量。
3. `web_search` 的降级逻辑在 L97–111，本脚本没调用。
4. `r.get(...)` 对缺键有默认值，字段变化不会抛异常。
5. 网络失败才抛异常；空结果不抛。

| 观察 | 说明 | 不说明 |
|---|---|---|
| 有结果 | DDG 可达、解析可用 | 搜索质量 |
| 0 条 | 可能无结果/被限流 | 具体原因 |
| 字段为空 | 上游键变了 | 是否应失败 |

**递进追问。**

**追问 1 · 怎么测试降级？** mock `_search_tavily` 抛异常，调用 `web_search`，断言它返回 DDG 结果；或者反过来 mock Tavily 成功，断言不会调用 DDG。

**追问 2 · 搜索结果为什么要截断 `snippet` 到 500 字？** 控制上下文长度和传输体积；`content` 仍保留全文，供需要时使用。

**常见误答。** “这个脚本测了 MCP 工具。” 它只测底层 DDG 函数，没走 MCP Server/Client。
