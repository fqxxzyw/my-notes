# backend/mcp_server/client.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/mcp_server/client.py`，共 113 行。它是项目里**唯一的 MCP 客户端**：不走官方 MCP SDK 的 ClientSession，而是直接用 `httpx` 发一条 JSON-RPC 2.0 的 `tools/call` HTTP 请求，再把 FastMCP 返回的 `content` 数组还原成 Python 列表。

调用方有两处：

- `backend/agents/qa/nodes.py` 的 `web_search_node`（L642–668），用 `settings.web_search_mcp_url` 调 `web_search`，客户端超时传 `10.0`；
- `test/check_mcp_server.py`，手工调试知识库与联网搜索两个工具，知识库调用用默认 `160.0` 秒。

前置概念：

1. **MCP Streamable HTTP**：一个 MCP Server 默认在 `/mcp` 路径暴露 HTTP 端点，请求体是 JSON-RPC 2.0。
2. **JSON-RPC 2.0**：请求含 `jsonrpc`、`id`、`method`、`params`；成功响应在 `result`，协议级错误在 `error`。
3. **`stateless_http=True`**：服务端不维护 MCP 会话，每次 POST 独立处理；本项目的客户端因此直接发 `tools/call`，不带 `Mcp-Session-Id`（按 FastMCP 配置与代码推导，未逐一实测各 SDK 版本）。
4. **`json_response=True`**：服务端用普通 JSON 响应，而不是 `text/event-stream`；这也是客户端必须声明 `Accept: application/json` 的原因。

## 函数签名与 JSON-RPC 请求体（L13–49）

```python
async def call_mcp_tool(
    server_url: str,
    tool_name: str,
    arguments: dict[str, Any],
    timeout: float = 160.0, # 请求超时可根据开发机性能进行调整
    ) -> Any:
    ...
    payload = {
        "jsonrpc": "2.0",
        "id":      1,
        "method":  "tools/call",
        "params": {
            "name":      tool_name,
            "arguments": arguments,
        },
    }
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
```

**参数来源。** `server_url` 来自 `Settings.kb_mcp_server_url` / `web_search_mcp_url`（`backend/config.py` L87–90），默认分别是 `http://localhost:8000/mcp/kb` 和 `http://localhost:8000/mcp/search`；`tool_name` 必须与 `@mcp.tool()` 注册的函数名一致，即 `search_knowledge_base` / `web_search`；`arguments` 的键必须匹配工具函数参数名。

**`id` 固定为 1。** 这里每次调用都是独立 HTTP 请求，不存在同一连接上多路复用，固定 ID 不会串包；如果将来改成批量/并发复用连接，固定 ID 就无法区分响应，应改成自增或 UUID。

**`timeout=160.0`。** 知识库工具内部要跑 BGE-M3 编码 + Milvus 检索 + CrossEncoder 精排，CPU 冷启动可能很慢，所以默认给得很大；联网搜索节点显式传 `10.0`，避免网络问题拖住整个 QA 图。

**`Accept: application/json`。** 代码注释（L44–45）写明：`json_response=True` 的 Server 要求客户端声明接受 JSON，否则可能返回 `-32600 "Not Acceptable"`。这是**代码作者的实测结论**；具体校验规则随 `mcp` 版本变化（项目锁定 `mcp==1.26.0`），升级 SDK 后应以实际服务返回为准。

## URL 拼接、`trust_env` 与 HTTP 层（L51–64）

```python
    # trust_env=False：禁止 httpx 读取 HTTP_PROXY / ALL_PROXY 等环境变量和系统代理。
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        resp = await client.post(
            f"{server_url}/mcp",
            json=payload,
            headers=headers,
        )
        resp.raise_for_status()

    data = resp.json()
```

**URL 拼接规则。** 客户端在 `server_url` 后硬拼 `/mcp`：

| 配置值 | 实际请求 |
|---|---|
| `http://localhost:8000/mcp/kb` | `http://localhost:8000/mcp/kb/mcp` |
| `http://localhost:8000/mcp/search` | `http://localhost:8000/mcp/search/mcp` |
| `http://localhost:8001`（单独启动 KB Server） | `http://localhost:8001/mcp` |

因此 `server_url` 是**挂载前缀**，不是最终端点；不能把 `/mcp` 再写进配置，否则会变成 `/mcp/kb/mcp/mcp`。如果 `server_url` 末尾多一个 `/`，会拼出 `//mcp`，是否 404 取决于反向代理/Starlette 的路径规范化，代码没有做 `rstrip("/")`。

**单独启动的端口要对上。** 两个 Server 的独立入口默认监听 8001/8002，而 `Settings` 默认指向 8000 的集成挂载路径。若只启动 `knowledge_base_server.py`，必须把 `KB_MCP_SERVER_URL` 改成 `http://localhost:8001`，否则客户端仍去打 8000。

**`trust_env=False` 解决什么。** `httpx` 默认会读取 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 等环境变量，也会读取系统代理设置。很多代理工具的 bypass 列表不包含 `localhost`/`127.0.0.1`，本地 MCP 请求会被送进代理，代理再返回 502。对本地回环地址的内部调用不需要代理，所以显式关闭。代价是同时忽略 `SSL_CERT_FILE`、`.netrc` 等环境配置——当前端点是 HTTP 本地调用，没有影响。

**异常类型。** `raise_for_status()` 抛出的是 `httpx.HTTPStatusError`，不是 L60–61 注释里写的 `requests.HTTPError`；项目并未依赖 `requests` 做这件事。4xx/5xx 会在这里直接中断，后面的 JSON-RPC 错误解析不会执行。

## JSON-RPC 错误信封（L66–71）

```python
    # JSON-RPC 错误信封
    if "error" in data:
        raise ValueError(
            f"MCP tool '{tool_name}' "
            f"error: {data['error'].get('message', str(data['error']))}"
        )
```

这是**协议级错误**，例如方法不存在、参数不符合 schema、服务端拒绝请求。它通常以 HTTP 200 返回，所以必须先过 `raise_for_status()` 再判断 `error`。`data["error"]` 按 JSON-RPC 规范是对象，含 `code`/`message`；代码只取 `message`，没有保留 `code`，排查时要看服务端日志。

注意：工具函数内部抛异常时，FastMCP 往往不返回 JSON-RPC `error`，而是返回 `result.isError = true` 和一段错误文本（按 MCP SDK 行为推导）。本客户端**没有检查 `isError`**，这类错误会被当成普通 `content` 解析后返回，可能得到一段错误字符串而不是抛异常。docstring 里“工具内部异常 → ValueError”只对 JSON-RPC 错误信封成立。

## `content` 兼容解析（L73–97）

```python
    content = data.get("result", {}).get("content", [])
    if not content:
        return []
    items = []
    for item in content:
        if not isinstance(item, dict):
            continue
        text = item.get("text", "")
        if not text:
            continue
        try:
            parsed = json.loads(text)
        except (json.JSONDecodeError, TypeError):
            parsed = text
        if isinstance(parsed, list):
            # 整个列表在一个 TextContent 里，直接返回
            return parsed
        items.append(parsed)

    return items if items else content
```

FastMCP 把工具返回值包装成 `CallToolResult.content`，每个条目通常是 `{"type": "text", "text": "..."}`。对 `list[dict]` 这种返回值，不同版本/不同包装路径会产生两种形态：

| 形态 | `content` 样子 | 客户端处理 |
|---|---|---|
| 每个 dict 一个 `TextContent`（最常见） | `[{text: '{"content":...}'}, {text: '{"content":...}'}]` | 逐项 `json.loads`，收集成 `items` |
| 整个列表序列化进一个 `TextContent` | `[{text: '[{"content":...}, ...]'}]` | 解析出 list，直接 `return parsed` |
| 工具返回空列表 | 可能没有 `content`，或只有一个 `text: "[]"` | 前者返回 `[]`，后者解析成 `[]` 返回 |

**为什么不能只取 `content[0]`。** 第一种形态下每条结果各占一个条目，只取第 0 条会丢掉其余命中；这正是 L73–77 注释强调的点。

**几个边界。**

- `item` 不是 dict、`text` 为空 → 跳过；
- `text` 不是合法 JSON（例如工具直接返回字符串）→ `parsed = text`，作为字符串收集；
- 解析结果是 list → 立即返回，**后面的 content 条目不会再处理**。正常只有“整个列表一个条目”时才会命中，若服务端同时混用两种形态，会丢后续条目；
- 所有条目都被跳过时，返回原始 `content` 数组，而不是 `[]`，调用方拿到的是 MCP 信封结构，需要自行判断；
- 没有校验 `result.isError`，见上一节。

**返回值类型不稳定。** 正常知识库/搜索工具返回 `list[dict]`；但错误文本、空 content 等路径可能返回 `str` 或原始 `list[dict]` 信封。调用方 `web_search_node` 用 `len(results or [])` 和 `results or []` 兜底，没有逐项校验元素类型。

## `tools/list` 调试函数（L100–112）

```python
async def list_mcp_tools(server_url: str, timeout: float = 10.0) -> list[dict]:
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        resp = await client.post(f"{server_url}/mcp", json=payload, headers=headers)
        resp.raise_for_status()
    return resp.json().get("result", {}).get("tools", [])
```

用途是调试/验证，返回每个工具的 `name` / `description` / `inputSchema`。它只做了 HTTP 状态检查，**没有检查 JSON-RPC `error`**；协议错误时 `.get("result", {})` 得到空字典，函数静默返回 `[]`，容易被误判成“服务端没有工具”。

## 执行前状态 → 条件命中/参数来源 → 执行后结果/异常

执行前：调用方持有 `server_url`、工具名、参数字典；服务端已启动且端点可达。

| 条件 | 代码位置 | 结果/异常 |
|---|---|---|
| 服务正常、工具返回 `list[dict]` | L78–97 | 返回 Python list，长度等于工具返回条数 |
| `server_url` 拼错 / 端口不对 | L62 | `httpx.HTTPStatusError`（404） |
| Server 不接受当前 `Accept` | L62 | 4xx（代码注释称 `-32600 Not Acceptable`，取决于 SDK 版本） |
| Server 5xx | L62 | `httpx.HTTPStatusError` |
| 协议级 `error` 信封 | L67–71 | `ValueError`，消息含 `error.message` |
| 工具内部异常（`isError=true`） | L64–97 | 按代码推导：不抛错，返回错误文本/结构 |
| 请求超时 | L55 | `httpx.TimeoutException` |
| 系统代理指向 localhost | L54 | `trust_env=False` 绕过代理，正常直连 |
| `content` 为空 | L79–80 | `[]` |
| `content` 文本非法 JSON | L88–91 | 返回原文字符串（收集进 `items`） |

## 面试题

### 题 1 · `call_mcp_tool` 到底请求哪个 URL？为什么必须带 `Accept`，为什么要关 `trust_env`？

**面试官问法。** 配置里写的是 `kb_mcp_server_url="http://localhost:8000/mcp/kb"`，`call_mcp_tool` 最终请求的完整 URL 是什么？`FastMCP(stateless_http=True, json_response=True)` 的端点为什么是 `/mcp`？如果客户端不带 `Accept: application/json` 会怎样？`trust_env=False` 不写，本地调用可能报什么错？

**口述答案。** 客户端在配置值后拼 `/mcp`，所以知识库实际请求 `http://localhost:8000/mcp/kb/mcp`，搜索是 `http://localhost:8000/mcp/search/mcp`；`server_url` 只是 `app.mount()` 的前缀。FastMCP 默认把 Streamable HTTP 端点放在 `/mcp`，挂载后就是“前缀 + `/mcp`”。`json_response=True` 时服务端返回普通 JSON，客户端必须声明接受 JSON，否则可能被拒为 `-32600 Not Acceptable`（代码注释的说法，具体看 SDK 版本）。`trust_env=False` 让 httpx 不读 `HTTP_PROXY`/`ALL_PROXY`/系统代理，避免 localhost 请求被代理转发后 502。

**展开推导。**

1. `backend/main.py` L192–194 把两个子应用挂到 `/mcp/kb`、`/mcp/search`；FastMCP 内部端点是 `/mcp`。
2. `client.py` L56 用 f-string 拼 `f"{server_url}/mcp"`，没有去重、没有补协议。
3. L46–49 固定 `Content-Type: application/json` 和 `Accept: application/json`。
4. L54 `trust_env=False` 关闭环境代理；`httpx` 默认会读代理环境变量。
5. L62 `raise_for_status()` 处理 HTTP 层错误；L67–71 处理 JSON-RPC 层错误。

| 配置/环境 | 实际行为 |
|---|---|
| 集成模式默认配置 | `/mcp/kb/mcp`、`/mcp/search/mcp` |
| 单独启动 KB Server（8001） | 需配置 `http://localhost:8001`，请求 `/mcp` |
| 配置已含 `/mcp` | 变成 `/mcp/mcp`，通常 404 |
| 配置末尾带 `/` | 变成 `//mcp`，是否可用取决于服务端 |
| 未关 `trust_env` 且有系统代理 | 可能 502/连接被代理接管 |

**递进追问。**

**追问 1 · 为什么不用官方 MCP ClientSession？** 这里只需要一次无状态 `tools/call`，手写 JSON-RPC 更轻，不用管理初始化握手和会话；代价是要自己兼容 `content` 序列化、错误信封和协议演进。需要流式通知、采样、多轮会话时，官方 SDK 更合适。

**追问 2 · `stateless_http=True` 对客户端有什么约束？** 每次请求独立，不能依赖服务端保存的会话状态；客户端也不能假设上一次调用的上下文还在。工具本身必须无状态，参数要一次传全。

**常见误答。** “配置写的是 `/mcp/kb`，所以请求就是 `/mcp/kb`。” 错，客户端还会再拼 `/mcp`；这是最常见的 404 来源。

### 题 2 · 为什么不能只取 `content[0]`？两种序列化形态分别怎么处理？

**面试官问法。** FastMCP 工具返回 `list[dict]`，客户端为什么要遍历整个 `content`？什么情况下整个列表只在一个 `TextContent` 里？什么情况下每个 dict 一个 `TextContent`？如果只写 `data["result"]["content"][0]["text"]` 会发生什么？返回空列表时客户端拿到什么？

**口述答案。** FastMCP 对 `list[dict]` 的包装随版本/路径不同：最常见是每个 dict 单独一个 `TextContent`，也可能把整个列表 JSON 序列化进一个 `TextContent`。只取第 0 条，前者会丢结果，后者反而能拿到全部，所以必须遍历。代码对每个条目 `json.loads`：解析出 list 就立即返回整个列表；否则把每项收集到 `items`，最后返回 `items`；没有 content 返回 `[]`。

**展开推导。**

1. L78 取 `result.content`，默认空列表。
2. L79–80 空 content 直接 `[]`。
3. L81–95 遍历：非 dict、空 text 跳过；`json.loads` 失败则保留原文。
4. L92–94 解析结果是 list → 说明“整个列表在一个条目”，直接返回。
5. L97 否则返回收集到的 `items`；`items` 为空时退回原始 `content`。

| 服务端包装 | `content` | 客户端返回 |
|---|---|---|
| 每个 dict 一个条目 | 多个 `TextContent` | `items`（完整列表） |
| 整个列表一个条目 | 一个 `TextContent`，text 是 JSON 数组 | 直接返回该 list |
| 空列表 | 无 content 或 `"[]"` | `[]` |
| 工具返回纯字符串 | 一个 `TextContent` | 字符串（包在 list 里或直接） |
| 错误文本 | 一个 `TextContent` | 字符串，且不检查 `isError` |

**递进追问。**

**追问 1 · 如果两种形态混在一起呢？** 当前实现遇到第一个解析为 list 的条目就 `return`，后面的条目会被丢掉。正常服务端不会混用；若要防御，应先收集再判断，或明确只支持一种协议版本。

**追问 2 · 为什么不直接返回 `content`？** `content` 是 MCP 信封（含 `type`/`text`），业务层要的是原始 dict 列表。解析后调用方才能直接 `r["score"]`、`r["title"]`。

**常见误答。** “MCP 返回的一定是标准 JSON，直接 `resp.json()["result"]` 就是业务数据。” 不是，`result.content` 里还是文本，需要二次 `json.loads`。

### 题 3 · HTTP 错误、JSON-RPC 错误、工具异常、超时，客户端分别怎么表现？

**面试官问法。** 知识库 Server 没启动、URL 404、工具内部 Milvus 抛异常、请求超过 160 秒，这四种情况 `call_mcp_tool` 分别抛什么？`web_search_node` 捕获后 QA 图会怎样？docstring 说的“工具内部异常 → ValueError”准确吗？

**口述答案。** Server 没启动是连接错误（`httpx.ConnectError`）；URL 404/5xx 在 `raise_for_status()` 抛 `httpx.HTTPStatusError`；JSON-RPC `error` 信封抛 `ValueError`；超过 timeout 抛 `httpx.TimeoutException`。`web_search_node` 用 `except Exception` 全部捕获，记 warning 并返回 `{"web_search_results": []}`，不阻断后续 `generate_direct`。docstring 不完全准确：工具内部异常通常被 FastMCP 包成 `result.isError=true` 的 200 响应，本客户端不检查 `isError`，不会抛 `ValueError`，而是把错误文本当结果返回（按 SDK 行为推导）。

**展开推导。**

1. L54–59：`AsyncClient.post` 的连接失败/超时发生在 HTTP 层。
2. L62：4xx/5xx 立即抛 `HTTPStatusError`，不会进入 L64 的 JSON 解析。
3. L67–71：HTTP 200 但带 `error`，抛 `ValueError`。
4. L78–97：HTTP 200 且 `result.isError` 时，代码没有分支，按 content 解析。
5. `web_search_node` L652–668 的 `try/except Exception` 把上述异常统一降级为空列表。

| 故障 | 异常/结果 | QA 图影响 |
|---|---|---|
| Server 未启动 | `ConnectError` | 捕获，空结果，继续直答 |
| URL 错（404） | `HTTPStatusError` | 同上 |
| 参数 schema 不符 | JSON-RPC `error` → `ValueError` | 同上 |
| 工具内部异常 | `isError` 文本被返回 | 可能把错误文本注入上下文 |
| 超时（节点传 10s） | `TimeoutException` | 同上 |

**递进追问。**

**追问 1 · 为什么 `web_search_node` 要静默降级？** Web 搜索是低置信度分支的“补充信息”，不是主链路；搜索挂了不应该让整个问答失败。降级为空列表后，`generate_direct` 仍可用 LLM 自身知识回答，并在末尾提示没有外部来源。

**追问 2 · 怎样让工具异常真正抛出来？** 在客户端检查 `result.get("isError")` 并抛异常，或让 Server 工具显式返回错误结构；同时保留 `error` 信封处理。还要注意 `raise_for_status()` 只覆盖 HTTP 层，不覆盖业务层。

**常见误答。** “HTTP 200 就说明工具调用成功。” 不一定，JSON-RPC 错误和 `isError` 都可能是 200；必须同时检查 `error` 与 `isError`。
