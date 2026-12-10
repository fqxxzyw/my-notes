# backend/mcp_server/knowledge_base_server.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/mcp_server/knowledge_base_server.py`，共 89 行。它把项目自己的 RAG 检索流水线 `backend.core.reranker.retrieve()` 包装成一个 MCP 工具 `search_knowledge_base`，供 Agent 通过 MCP 协议调用。

两种运行形态：

1. **集成模式**：`backend/main.py` L35–43 导入本模块的 `mcp`，调用 `streamable_http_app()` 得到 ASGI 子应用，再挂到 `/mcp/kb`；最终端点是 `/mcp/kb/mcp`。
2. **独立模式**：直接运行本文件，默认监听 `8001`，端点是 `/mcp`。

前置概念：

- **`FastMCP`**：MCP Python SDK 的高层封装，用 `@mcp.tool()` 把普通函数注册成工具，自动从类型注解和 docstring 生成 `inputSchema`。
- **`stateless_http=True`**：无状态传输，不维护/校验 `Mcp-Session-Id`，每次请求独立（按 FastMCP 配置与代码推导，未逐一实测各 SDK 版本）。
- **`json_response=True`**：POST 的响应体用普通 `application/json`，不是 SSE 流；客户端要声明 `Accept: application/json`。
- **`retrieve()`**：同步函数，内部做 BGE-M3 双向量编码、Milvus Hybrid 检索、BGE-Reranker 精排，返回 `(list[RankedDocument], confidence)`。

## FastMCP 实例（L7–13）

```python
from mcp.server.fastmcp import FastMCP

mcp = FastMCP(
    name="EduAgent-KnowledgeBase",
    stateless_http=True, # 无状态模式
    json_response=True, # JSON 响应
)
```

**`name`。** 出现在 `initialize` 的服务端信息里，也用于日志/调试识别；不影响 HTTP 路径。

**`stateless_http=True`。** 服务端不保存会话。对当前场景合适：Agent 每次只需一次 `tools/call`，没有多轮 MCP 交互；同时省掉会话清理和 `Mcp-Session-Id` 管理。代价是不能用服务端推送、采样等依赖会话的能力。

**`json_response=True`。** 客户端拿到普通 JSON，不需要解析 SSE。`backend/mcp_server/client.py` 正是按这个模式写死了 `Accept: application/json`。

**端点路径。** FastMCP 的 Streamable HTTP 默认端点是 `/mcp`（可通过 settings 改，本文件没改）。所以挂载前缀决定最终 URL：

| 运行方式 | 监听 | 实际端点 |
|---|---|---|
| 集成在 `backend/main.py` | 8000 | `http://localhost:8000/mcp/kb/mcp` |
| 独立运行本文件 | 8001 | `http://localhost:8001/mcp` |

## 工具签名与输入输出契约（L15–43）

```python
@mcp.tool()
async def search_knowledge_base(
    query: str,
    tenant_id: str,
    course_id: str | None = None,
    top_k: int = 3,
) -> list[dict]:
    """
    Hybrid semantic + keyword search over the EduAgent Milvus knowledge base.
    ...
    Returns:
        List of ranked documents, each with:
        - content / source_name / score / confidence / is_high_confidence
    """
```

**输入 schema 来源。** MCP SDK 读取函数签名：`query`、`tenant_id` 必填，`course_id` 可空，`top_k` 默认 3；docstring 的 `Args` 会进入工具描述，帮助模型决定何时调用、怎么填参数。改参数名或删默认值会直接改变暴露给 Agent 的 schema。

**参数含义。**

| 参数 | 来源/用途 | 约束 |
|---|---|---|
| `query` | 用户原始问题或改写后的检索词 | 必填，中英文都支持 |
| `tenant_id` | Milvus 过滤表达式 `tenant_id == "..."` | 必填，多租户隔离 |
| `course_id` | 进一步限定课程范围 | 可选，`None` 表示不限课程 |
| `top_k` | 精排后返回条数，映射到 `rerank_top_k` | 默认 3；不会超过召回数 10 |

**输出结构。** 返回 `list[dict]`，每项固定五个键：

- `content`：chunk 原文；
- `source_name`：来源文档/章节；
- `score`：该条的精排分数，`round(..., 6)`；
- `confidence`：Top-1 分数，`round(..., 4)`，同一次调用里所有条目相同；
- `is_high_confidence`：`confidence >= 0.75`。

**注意 `top_k` 只影响精排。** `retrieve()` 的签名是 `recall_top_k=10, rerank_top_k=3`，这里只传 `rerank_top_k=top_k`，召回数仍是默认 10。因此 `top_k=20` 最多也只能返回 10 条；`top_k=0` 时 `ranked[:0]` 返回空列表、`confidence` 为 0.0；负数会走 Python 负索引切片（`ranked[:-1]` 之类），结果不符合业务预期，应在入口做参数校验。

## 复用本地 `retrieve()`：同步转异步（L44–59）

```python
    from backend.core.reranker import retrieve
    from backend.core.logger import get_logger
    logger = get_logger(__name__)
    # retrieve() 内部包含BGE-M3编码和CrossEncoder推理
    # 两者都是同步阻塞操作，用run_in_executor避免阻塞async事件循环
    loop = asyncio.get_running_loop()
    ranked_docs, confidence = await loop.run_in_executor(
        None,
        lambda: retrieve(
            query=query,
            tenant_id=tenant_id,
            course_id=course_id,
            rerank_top_k=top_k,
        ),
    )
```

**为什么延迟导入。** `backend.core.reranker` 会导入 `torch`、`sentence_transformers`，还会触发配置读取；放在函数内可以加快模块导入、避免循环依赖（`reranker` 又延迟导入 `knowledge_base`）。MCP Server 启动时不必立刻加载重模型。

**为什么用 `run_in_executor`。** `retrieve()` 是同步函数：BGE-M3 编码和 CrossEncoder `predict()` 都是 CPU/GPU 阻塞推理，直接 `await` 会卡住 MCP Server 的 asyncio 事件循环，其他请求全部排队。`loop.run_in_executor(None, ...)` 把它丢到默认 `ThreadPoolExecutor`，事件循环可以继续处理其他连接。

**`lambda` 的作用。** `run_in_executor` 只接受位置参数，不能写 `retrieve(query=..., ...)`；用无参 `lambda` 闭包捕获关键字参数。闭包引用的是本次请求的局部变量，线程执行期间不会被复用覆盖。

**线程安全。** `BGEMEmbedder`、`BGEReranker` 都是进程内单例，`KnowledgeBaseClient` 也是类级单例；多个 MCP 请求并发时会共用同一个模型对象。PyTorch 推理本身通常可重入，但并发量大时会在 GIL/显存/CPU 上排队；默认线程池大小有限，极端并发下会堆积。`retrieve()` 里的 Milvus 客户端是否线程安全取决于 `pymilvus` 实现（按代码推导，未实测）。

**执行链。** `retrieve()`（`backend/core/reranker.py` L151–212）：

1. `BGEMEmbedder.get_instance().encode_query(query)` → dense + sparse；
2. `KnowledgeBaseClient()._build_filter(tenant_id, course_id)`；
3. `_hybrid_search(..., top_k=10, filters=...)` → 候选；
4. 候选为空 → 返回 `([], 0.0)`；
5. `BGEReranker.get_instance().rerank_with_confidence(query, documents, top_k=rerank_top_k)` → 排序 + Top-1 置信度。

## 日志与返回值组装（L61–77）

```python
    logger.info(
        "kb_mcp.search_done",
        query_preview=query[:50],
        hits=len(ranked_docs),
        confidence=round(confidence, 4),
    )

    return [
        {
            "content": doc.content,
            "source_name": doc.metadata.get("source_name", ""),
            "score": round(doc.score, 6),
            "confidence": round(confidence, 4),
            "is_high_confidence": confidence >= 0.75,
        }
        for doc in ranked_docs
    ]
```

**日志。** `get_logger` 是项目自己的结构化包装（`backend/core/logger.py`），支持 `logger.info("事件名", key=value)`；日志里只放 `query[:50]`，避免超长问题刷屏/泄露完整内容。

**`RankedDocument` 字段。** `doc.content`、`doc.score`、`doc.metadata` 来自 `reranker.py` 的 dataclass；`source_name` 在 `_hybrid_search` 的 metadata 里构造，缺省为空串。

**`0.75` 是硬编码阈值。** 它和 `reranker.py` docstring、`knowledge_base.py` 的 `HIGH_CONFIDENCE_THRESHOLD = 0.75` 表达同一业务约定，但这里没有引用常量。改阈值时三处要同步，否则 MCP 返回的 `is_high_confidence` 会和内部判定不一致。

**空结果。** `ranked_docs=[]`、`confidence=0.0` → 返回 `[]`，日志 `hits=0`、`confidence=0.0`。调用方（QA 图）据 confidence 走低置信度/Web 搜索分支。

## 独立运行入口（L81–89）

```python
if __name__ == "__main__":
    sys.path.insert(0, str(__file__).split("/backend/")[0])
    from dotenv import load_dotenv
    load_dotenv(".env.local")

    import uvicorn
    port = int(os.getenv("KB_MCP_SERVER_PORT", "8001"))
    print(f"Knowledge Base MCP Server → http://localhost:{port}/mcp")
    uvicorn.run(mcp.streamable_http_app(), host="0.0.0.0", port=port)
```

**端口。** 环境变量 `KB_MCP_SERVER_PORT`，默认 `8001`；不读 `Settings`，所以 `.env.local` 里没有这一项也能起。

**`load_dotenv(".env.local")` 是相对路径。** 依赖当前工作目录；应从项目根目录运行，否则找不到配置。独立进程仍会通过 `Settings` 读 Milvus/模型路径，缺 `.env.local` 会在首次工具调用时报必填项校验错误。

**`sys.path` 推导在 Windows 上不可靠。** 代码按字面量 `"/backend/"` 切分 `__file__`；Windows 的 `__file__` 通常是 `D:\...\backend\mcp_server\knowledge_base_server.py`（反斜杠），`split("/backend/")` 找不到分隔符，返回整个文件路径，`sys.path.insert` 插入的是文件路径而不是项目根。结果是 `from backend.core.reranker import retrieve` 可能 ImportError。POSIX 路径下这段能工作。可靠做法是 `Path(__file__).resolve().parents[2]` 或从项目根用 `python -m` 启动。

**`streamable_http_app()` 与 lifespan。** 独立运行时由 uvicorn 驱动这个 Starlette 子应用的 lifespan，会话管理器会被初始化；集成运行时 `backend/main.py` 必须手动进入子应用 lifespan，否则端点不可用。

## 执行前状态 → 条件命中/参数来源 → 执行后结果/异常

执行前：MCP Server 已启动；`Settings` 能读到 Milvus 地址、模型路径；工具参数符合 schema。

| 条件 | 代码路径 | 结果/异常 |
|---|---|---|
| 正常命中 | retrieve → rerank | 返回 ≤ `top_k` 条 dict，confidence=Top-1 |
| 检索为空 | `retrieve` L202–204 | `[]`，confidence=0.0 |
| Milvus 查询异常 | `_hybrid_search` L372–375 捕获 | 返回 `[]`，confidence=0.0 |
| Milvus 连接/load 失败 | `KnowledgeBaseClient()` 构造 | 异常穿透到线程 → 工具错误（按 SDK 包装为 `isError`） |
| 模型加载/编码失败 | `BGEMEmbedder` / `BGEReranker` | 同上 |
| `tenant_id=None` | `_build_filter` 调 `.replace` | `AttributeError`（schema 要求 str，正常不会） |
| `top_k` 很大 | `ranked[:top_k]` | 最多返回召回数 10 |
| `top_k=0` | `ranked[:0]` | 空列表，confidence=0.0 |
| `top_k` 为负 | `ranked[:负数]` | 按负索引切片，结果不符合预期 |

## 面试题

### 题 1 · 为什么 `retrieve()` 要放进 `run_in_executor`？直接 `await` 会怎样？

**面试官问法。** `search_knowledge_base` 是 `async def`，但 `retrieve()` 是同步函数。如果直接写 `ranked_docs, confidence = retrieve(...)` 会发生什么？`run_in_executor(None, lambda: ...)` 里的 `None` 和 `lambda` 各是什么意思？并发多个请求时模型单例会有什么问题？

**口述答案。** `retrieve()` 内部是 BGE-M3 编码和 CrossEncoder 推理，都是同步阻塞计算；直接在协程里调用会占住事件循环，MCP Server 无法处理其他请求，表现为所有调用串行、超时。`run_in_executor(None, fn)` 把 `fn` 丢到默认线程池，`None` 表示用默认 `ThreadPoolExecutor`；`lambda` 用来把关键字参数包成无参可调用对象，因为 `run_in_executor` 只支持位置参数。并发时大家共用单例模型，推理会竞争 CPU/GPU/GIL，线程池也会排队。

**展开推导。**

1. L49 `asyncio.get_running_loop()` 拿到当前事件循环。
2. L51–59 `await loop.run_in_executor(None, lambda: retrieve(...))`；`await` 期间事件循环可调度其他任务。
3. `retrieve()` 内部第 1 步编码、第 3 步精排都是同步推理；Milvus 调用也是同步客户端。
4. 返回后回到事件循环线程，继续组装 dict。
5. 单例来自 `BGEMEmbedder._instance` / `BGEReranker._instance` / `KnowledgeBaseClient._client`，不会每个请求重复加载。

| 写法 | 事件循环 | 并发表现 |
|---|---|---|
| 直接调用 `retrieve()` | 被阻塞 | 请求串行，可能超时 |
| `run_in_executor` | 不阻塞 | 线程池并行，受 CPU/显存限制 |
| `asyncio.to_thread` | 不阻塞 | 效果类似，写法更简洁 |

**递进追问。**

**追问 1 · 为什么不用 `asyncio.to_thread`？** 效果等价，`to_thread` 更简洁；这里用 `run_in_executor` 是显式拿 loop、兼容旧写法。两者都受默认线程池大小限制。

**追问 2 · CPU 密集任务放线程池真的并行吗？** Python 有 GIL，纯 Python 计算不能真并行；但 PyTorch/numpy 的底层运算会释放 GIL，且 I/O（Milvus）会释放 GIL，所以仍有收益。线程数开太大反而增加切换和显存竞争。

**常见误答。** “`async def` 里调同步函数也没关系，反正整体是异步的。” 只要同步函数占着事件循环线程，其他协程就无法推进。

### 题 2 · `stateless_http=True` 和 `json_response=True` 分别改变了什么？集成与独立运行时端点为什么不同？

**面试官问法。** 这两个参数不写会怎样？为什么客户端请求的是 `/mcp/kb/mcp` 而不是 `/mcp/kb`？独立运行本文件时端点又变成什么？`streamable_http_app()` 在两种模式下分别由谁驱动 lifespan？

**口述答案。** `stateless_http=True` 让服务端不维护 MCP 会话，每次 POST 独立处理，不需要 `Mcp-Session-Id`；`json_response=True` 让 POST 返回普通 JSON 而不是 SSE。FastMCP 的 Streamable HTTP 端点默认是 `/mcp`，`backend/main.py` 把子应用挂到 `/mcp/kb`，所以完整路径是 `/mcp/kb/mcp`。独立运行时没有挂载前缀，直接就是 `http://localhost:8001/mcp`。集成模式下父应用 `mount` 不会自动跑子应用 lifespan，必须手动进入；独立模式下由 uvicorn 驱动子应用 lifespan。

**展开推导。**

1. L9–13 构造 `FastMCP`，两个布尔值进入 FastMCP settings。
2. `streamable_http_app()` 生成 Starlette 子应用，端点默认 `/mcp`。
3. `backend/main.py` L192 `app.mount("/mcp/kb", _kb_app)`；
4. `backend/main.py` L95 `async with _kb_app.router.lifespan_context(_kb_app)` 初始化会话管理器。
5. 本文件 L89 `uvicorn.run(mcp.streamable_http_app(), ...)`，lifespan 由 uvicorn 管。

| 模式 | 前缀 | 端点 | lifespan 驱动者 |
|---|---|---|---|
| 集成 | `/mcp/kb` | `/mcp/kb/mcp` | `backend/main.py` 手动进入 |
| 独立 | 无 | `/mcp` | uvicorn |

**递进追问。**

**追问 1 · 无状态模式下还能用 SSE 吗？** `json_response=True` 已经把 POST 响应固定为 JSON；无状态也不适合服务端主动推送。需要流式通知时应改回有状态/SSE 配置，并让客户端按 SSE 解析。

**追问 2 · 为什么客户端必须带 `Accept: application/json`？** 服务端按 JSON 响应，客户端不声明接受就可能被拒；具体错误码/行为随 `mcp` 版本变化，代码注释给的是 `-32600 Not Acceptable`。

**常见误答。** “`app.mount` 会自动调用子应用 lifespan。” 不会，这是 FastAPI/Starlette 的常见坑；集成模式必须手动进入。

### 题 3 · 返回的 `confidence`、`score`、`is_high_confidence` 分别是什么？空结果和异常怎么区分？

**面试官问法。** `search_knowledge_base` 返回的 `score` 和 `confidence` 是一回事吗？`top_k=10` 时为什么最多只有 10 条？`0.75` 从哪来？Milvus 挂了和“没检索到”返回的东西一样吗？

**口述答案。** `score` 是单条文档的 BGE-Reranker 精排分数；`confidence` 是 Top-1 的分数，同一次调用里所有条目相同，用于下游判断是否高置信度；`is_high_confidence` 是 `confidence >= 0.75`。`top_k` 只传给 `rerank_top_k`，召回仍是 `recall_top_k=10`，所以最多 10 条；`top_k=10` 并不会扩大召回。`0.75` 是硬编码业务阈值。Milvus 查询异常被 `_hybrid_search` 捕获后返回 `[]`/0.0，和“真的没有相关内容”在返回值上无法区分；而 Milvus 连接/load 或模型加载失败会抛异常，变成工具错误。

**展开推导。**

1. `retrieve()` L194–199 调 `_hybrid_search(top_k=10)`。
2. `_hybrid_search` L336–342 `limit=top_k`，即每路 10。
3. `rerank_with_confidence` L136 `top_results = ranked[:top_k]`，L138 `confidence = top_results[0].score`。
4. 本文件 L68–77 把 `doc.score` 四舍五入 6 位、`confidence` 4 位，并算布尔值。
5. `_hybrid_search` L372–375 捕获所有异常返回 `[]`；`retrieve` L202–204 返回 `([], 0.0)`。

| 情况 | 返回 | 能否区分 |
|---|---|---|
| 真的无相关内容 | `[]`，0.0 | 不能 |
| Milvus 查询异常 | `[]`，0.0 | 不能（只留日志） |
| Milvus 连接/load 失败 | 工具错误 | 能 |
| 正常命中 | ≤10 条，confidence=Top-1 | 能 |

**递进追问。**

**追问 1 · 阈值应该放配置吗？** 应该。当前 0.75 同时出现在 `reranker.py` 注释、`knowledge_base.py` 常量和本文件；放到 `Settings` 并统一引用，才能避免三处漂移。

**追问 2 · 为什么 `top_k` 不直接控制召回？** 召回和精排是两阶段：召回要留足候选（10 条）给 CrossEncoder 比较，精排再截断到业务需要的条数。扩大 `top_k` 只减少返回，不会提高召回质量；要改召回得调 `recall_top_k`。

**常见误答。** “`confidence` 是 Milvus 的融合分。” 不是，Milvus 的 `distance` 只是排序信号，`confidence` 来自 CrossEncoder Top-1 概率。
