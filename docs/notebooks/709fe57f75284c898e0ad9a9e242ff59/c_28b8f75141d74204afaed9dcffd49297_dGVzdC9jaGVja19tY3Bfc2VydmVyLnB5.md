# test/check_mcp_server.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_mcp_server.py`，共 35 行。它通过项目自己的 MCP 客户端 `call_mcp_tool`，调用两个 MCP 工具：

1. 知识库：`search_knowledge_base`；
2. 联网搜索：`web_search`。

前置条件（文件头 L2–5）：后端已启动，且 MCP 子应用已挂载。脚本注释给的启动方式是 `backend/main.py`（或 uvicorn）。知识库工具还需要 Milvus/知识库；搜索工具还需要 Tavily Key 或可用的 DuckDuckGo 网络。

## MCP 客户端调用约定（client.py L13–97）

`call_mcp_tool(server_url, tool_name, arguments)` 发的是 **JSON-RPC 2.0**：

```python
payload = {
    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
    "params": {"name": tool_name, "arguments": arguments},
}
headers = {"Content-Type": "application/json", "Accept": "application/json"}
```

然后 POST 到 `f"{server_url}/mcp"`，`trust_env=False`。因此脚本里：

- `server_url="http://localhost:8000/mcp/kb"` → 实际端点 `http://localhost:8000/mcp/kb/mcp`；
- `server_url="http://localhost:8000/mcp/search"` → 实际端点 `/mcp/search/mcp`。

**`Accept: application/json` 是硬要求。** 注释说明：`json_response=True` 的 Server 若收不到该头，会返回 `-32600 Not Acceptable`。

**结果解析。** 服务端可能把 `list[dict]` 拆成多个 `TextContent`，也可能整体塞进一个 `TextContent`；客户端遍历所有 `content`，对每段 `text` 做 `json.loads`，遇到 list 直接返回，否则聚合成 `items`。这也是脚本能直接拿到 list 的原因。

## ① 知识库 MCP（L11–23）

```python
kb_results = await call_mcp_tool(
    server_url="http://localhost:8000/mcp/kb",
    tool_name="search_knowledge_base",
    arguments={"query": "milvus索引都有哪些？", "tenant_id": "tenant_default"},
)
print(f"[KB] 命中 {len(kb_results)} 条")
for i, r in enumerate(kb_results, 1):
    print(f"  [{i}] score={r['score']:.4f}  {r['source_name']}\n\t{r['content'][:20]}")
```

**请求参数。** `query` 是自然语言问题，`tenant_id` 限定租户。
**期望返回。** list[dict]，每项至少含 `score`（float）、`source_name`（str）、`content`（str）。脚本直接索引这些键；如果 Server 返回结构变了，会 `KeyError`，而不是友好失败。
**无断言。** 命中 0 条也算执行成功：打印 `[KB] 命中 0 条`，循环不执行。

## ② Web 搜索 MCP（L25–33）

```python
search_results = await call_mcp_tool(
    server_url="http://localhost:8000/mcp/search",
    tool_name="web_search",
    arguments={"query": "BGE-M3 向量模型", "max_results": 3},
)
print(f"[Search] 搜索结果 {len(search_results)} 条")
for i, r in enumerate(search_results, 1):
    print(f"  [{i}] {r['title']}\n\t{r['content']}")
```

**请求参数。** `query` + `max_results=3`。
**期望返回。** list[dict]，含 `title/content`（`web_search_server._search_tavily/_search_duckduckgo` 还会给 `url/snippet`）。
**失败语义。** `web_search` 工具内部会“Tavily 失败 → DuckDuckGo”，两者都失败返回 `[]`；HTTP/JSON-RPC 层错误才抛异常。

## 执行前状态 → 条件命中 → 执行后断言

| 调用 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| KB | 后端 + MCP 子应用 + Milvus | `search_knowledge_base`，tenant_default | 打印命中数、score/source/content |
| Search | 后端 + 搜索后端/网络 | `web_search`，max_results=3 | 打印结果数、title/content |

**没有断言、没有退出码控制。** 两个 `await` 任一抛异常都会中断脚本；返回空列表则只打印 0 条。它验证的是“调用链路能通、返回形状基本可用”，不验证召回质量。

## 面试题

### 题 1 · 为什么 MCP 客户端要发 `Accept: application/json`，还只认 `/mcp` 后缀？

**面试官问法。** `call_mcp_tool` 发的是什么协议？请求体里有哪些字段？`server_url` 和最终 URL 是什么关系？不加 `Accept: application/json` 会怎样？为什么结果解析要遍历所有 `content`？

**口述答案。** 它发 JSON-RPC 2.0 的 `tools/call`，字段有 `jsonrpc/id/method/params`，`params` 里是 `name` 和 `arguments`。客户端在 `server_url` 后拼 `/mcp`，所以 `.../mcp/kb` 实际请求 `.../mcp/kb/mcp`。`json_response=True` 的 FastMCP Server 要求客户端声明 `Accept: application/json`，否则返回 `-32600 Not Acceptable`。结果可能被拆成多个 `TextContent` 或整体一个，必须遍历所有 content，否则只拿到第一条。

**展开推导。**

1. `payload` 固定 `method="tools/call"`，工具名在 `params.name`。
2. `headers` 同时声明 JSON 内容类型和可接受类型。
3. `httpx.AsyncClient(timeout=160, trust_env=False)` 直连 localhost。
4. `raise_for_status()` 处理 4xx/5xx。
5. `data["error"]` 存在则抛 `ValueError`。
6. `data["result"]["content"]` 是文本条目列表；逐条 `json.loads`。

| 情况 | 客户端行为 |
|---|---|
| HTTP 4xx/5xx | `HTTPStatusError` |
| JSON-RPC error | `ValueError` |
| content 为空 | 返回 `[]` |
| 一个 TextContent 含整个 list | 直接返回该 list |
| 多个 TextContent | 聚合成 list |

**递进追问。**

**追问 1 · 为什么用 `trust_env=False`？** localhost 内部调用不应走系统代理；macOS/IDE 代理常不排除 localhost，会导致 502。MCP 客户端在 L51–54 明确注释了这一点。

**追问 2 · MCP 和普通 REST 有什么区别？** MCP 是面向工具调用的协议，统一 `tools/list`、`tools/call` 和 JSON-RPC 错误信封；REST 每个接口自定义路径/参数。MCP 更适合让 LLM/Agent 动态发现工具。

**常见误答。** “`server_url` 就是完整端点。” 客户端还会拼 `/mcp`。

### 题 2 · 这个脚本能证明知识库/搜索“可用”吗？

**面试官问法。** 脚本对返回条数有断言吗？KB 命中 0 条会失败吗？如果 `source_name` 字段改名会怎样？搜索工具内部降级到 DuckDuckGo，脚本能看出来吗？它适合放进 CI 吗？

**口述答案。** 没有断言；0 条也正常结束。字段改名会 `KeyError` 中断，但这属于结构错误而非友好断言。搜索内部 Tavily→DDG 的降级不会体现在返回值里，脚本看不出来。它适合人工冒烟，不适合 CI，因为依赖真实服务/网络且没有可编程结论。

**展开推导。**

1. `len(kb_results)` 只打印。
2. `r['score']`、`r['source_name']`、`r['content']` 直接索引，缺键即异常。
3. `web_search` 工具捕获 Tavily/DDG 异常，失败返回 `[]`，调用方只看到空列表。
4. 没有超时/重试/清理；外部网络抖动会直接影响结果。
5. 要 CI 化，应加 `assert len(...) > 0`、字段 schema 校验、错误分类和明确退出码。

| 观察 | 能说明 | 不能说明 |
|---|---|---|
| 有返回 | 链路通、结构大致对 | 召回准确 |
| 0 条 | 可能无数据/搜索失败 | 具体原因 |
| KeyError | 返回结构变了 | 业务逻辑错 |

**递进追问。**

**追问 1 · 怎么区分“没有结果”和“工具失败”？** 让工具返回结构化错误或抛异常，而不是空列表；客户端按 JSON-RPC error/业务 error 分类。当前实现把搜索失败吞成 `[]`，可观测性弱。

**追问 2 · 为什么 KB 调用要传 tenant_id？** 多租户隔离；检索必须限定租户，否则会召回其他租户文档。脚本传 `tenant_default` 与种子数据一致。

**常见误答。** “打印了命中数就是测试通过。” 没有断言，0 条也通过。
