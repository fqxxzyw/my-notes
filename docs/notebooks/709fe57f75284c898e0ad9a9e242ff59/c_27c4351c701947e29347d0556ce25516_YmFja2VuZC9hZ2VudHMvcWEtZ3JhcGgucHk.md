# backend/agents/qa/graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/qa/graph.py`，共 149 行。它把 `qa/nodes.py` 的十个节点连成一张 LangGraph 状态图，并绑定 checkpointer。读它要抓住四件事：

1. **节点注册**：`builder.add_node(名字, 函数)`，名字是路由表里使用的字符串。
2. **固定边**：`add_edge(源, 目标)`，无条件跳转。
3. **条件边**：`add_conditional_edges(源, 路由函数, 路标→节点映射)`；路由函数只返回"路标"，映射表决定真正去哪个节点。
4. **checkpointer**：`builder.compile(checkpointer=get_memory_saver("qa"))`，让同一个 `thread_id` 的多轮对话能恢复 State。

这张图有三个路由函数、三处条件边、十个节点，整体是有向无环图，没有循环。

## 图结构总览（L61–143）

```python
builder = StateGraph(QAState)

# 节点
builder.add_node("classify_query",      classify_query_node)
builder.add_node("hyde_generate",       hyde_generate_node)
builder.add_node("multi_query_rewrite", multi_query_rewrite_node)
builder.add_node("retrieve",            retrieve_node)
builder.add_node("generate_rag",        generate_rag_node)
builder.add_node("web_search",          web_search_node)
builder.add_node("generate_direct",     generate_direct_node)
builder.add_node("generate_general",    generate_general_node)
builder.add_node("enqueue_pending",     enqueue_pending_node)
builder.add_node("save_memory",         save_memory_node)
```

节点职责一览：

| 节点 | 读的 State | 写的 State | 是否调外部服务 |
|---|---|---|---|
| `classify_query` | `messages`、`student_id`、`session_id`、`enable_web_search` | `original_query`、`existing_summary`、`rewritten_queries`、`hyde_document`、`query_type`，可能改 `enable_web_search` | DB、MiniLM、LLM（策略精判） |
| `hyde_generate` | `original_query`、`messages` | `hyde_document` | LLM |
| `multi_query_rewrite` | `original_query`、`messages` | `rewritten_queries` | LLM |
| `retrieve` | `query_type`、`tenant_id`、`course_id`、`original_query`、`hyde_document`、`rewritten_queries` | `ranked_chunks`、`confidence`、`is_high_confidence` | BGE-M3、Milvus、Reranker |
| `generate_rag` | `ranked_chunks`、`original_query`、`messages`、`existing_summary`、`confidence` | `answer`、`sources`、`answer_mode`、`messages`、`should_summarize`、`structured_output` | LLM |
| `web_search` | `original_query` | `web_search_results` | Web Search MCP |
| `generate_direct` | `original_query`、`messages`、`existing_summary`、`web_search_results`、`confidence` | 同上 | LLM |
| `generate_general` | `original_query`、`messages`、`web_search_results` | 同上 | LLM |
| `enqueue_pending` | `tenant_id`、`original_query`、`student_id`、`confidence` | 无（纯副作用） | DB |
| `save_memory` | `messages`、`student_id`、`session_id`、`tenant_id`、`existing_summary`、`should_summarize` | 无（纯副作用） | DB、LLM（压缩时） |

## 路由函数一：`_route_by_query_type`（L22–33）

```python
def _route_by_query_type(state: QAState) -> str:
    qt = state.get("query_type", "PRECISE").upper()
    if qt == "GENERAL" and state.get("enable_web_search", False):
        return "GENERAL_WEB"
    return qt
```

**执行前。** `classify_query_node` 一定写了 `query_type`；正常不会缺。`enable_web_search` 来自 API 初始值，或者被 `classify_query` 的自动识别改成 True。

**条件命中。**

| 条件 | 返回值 | 目标节点 |
|---|---|---|
| `query_type=GENERAL` 且 `enable_web_search=True` | `GENERAL_WEB` | `web_search` |
| `query_type=GENERAL` 且开关 False | `GENERAL` | `generate_general` |
| `query_type=PRECISE` | `PRECISE` | `retrieve` |
| `query_type=VAGUE` | `VAGUE` | `hyde_generate` |
| `query_type=BROAD` | `BROAD` | `multi_query_rewrite` |
| 缺字段 | `PRECISE`（默认值） | `retrieve` |
| 其他未知值 | 原样返回 | 映射表没有 → 报错 |

**关键点：只有 GENERAL 会因为联网开关改变走向。** PRECISE/VAGUE/BROAD 即使 `enable_web_search=True`，也先进检索；联网只在检索后置信度不足时作为兜底。这是"知识库优先、Web 补充"的策略。

## 路由函数二：`_route_by_confidence`（L36–48）

```python
def _route_by_confidence(state: QAState) -> str:
    if state.get("is_high_confidence", False):
        return "high"
    if state.get("enable_web_search", False):
        return "low_web"
    return "low_direct"
```

**执行前。** `retrieve_node` 写了 `is_high_confidence = confidence >= 0.75`。路由函数不再看 `confidence` 数值，只读这个布尔值。

| 条件 | 返回值 | 目标节点 | 后续 |
|---|---|---|---|
| 高置信度 | `high` | `generate_rag` | 直接 `save_memory` |
| 低置信度 + 联网开 | `low_web` | `web_search` | 再由 `_route_after_web_search` 决定 |
| 低置信度 + 联网关 | `low_direct` | `generate_direct` | `enqueue_pending → save_memory` |

**容易忽略的一点：** 低置信度但检索到了文档，也会走兜底。`confidence=0.6`、`ranked_chunks` 有 3 条，仍然 `is_high_confidence=False`，不会用这 3 条做 RAG；这是硬阈值策略，不是"有结果就用"。

## 路由函数三：`_route_after_web_search`（L51–58）

```python
def _route_after_web_search(state: QAState) -> str:
    if state.get("query_type", "").upper() == "GENERAL":
        return "generate_general"
    return "generate_direct"
```

`web_search` 节点被两条路径共用：

1. `classify_query` 的 `GENERAL_WEB` 分支：`query_type=GENERAL`；
2. `retrieve` 的 `low_web` 分支：`query_type` 是 PRECISE/VAGUE/BROAD。

节点本身不记录"我从哪来"，所以出口靠 `query_type` 区分。这也意味着：如果以后新增一条路径，让 GENERAL 也进 `retrieve`，这个判断就会把低置信度的 GENERAL 错误地送去 `generate_general`。当前图里 GENERAL 不会进 `retrieve`，所以两条路径互斥。

**执行后。** `web_search` 只写 `web_search_results`；即使 MCP 未配置、超时、异常，节点也返回 `[]`，不会中断。因此无论走哪条出口，后续生成节点都能安全地 `state.get("web_search_results") or []`。

## 固定边与完整路径（L91–139）

```python
builder.add_edge(START, "classify_query")

builder.add_edge("hyde_generate",       "retrieve")
builder.add_edge("multi_query_rewrite", "retrieve")

builder.add_edge("generate_rag",     "save_memory")
builder.add_edge("generate_general", "save_memory")
builder.add_edge("generate_direct",  "enqueue_pending")
builder.add_edge("enqueue_pending",  "save_memory")
builder.add_edge("save_memory",      END)
```

七条完整路径（F/G 在 `retrieve` 之后与 C/D/E 汇合）：

| 路径 | 节点序列 | 触发条件 |
|---|---|---|
| A | classify → generate_general → save_memory | GENERAL，联网关 |
| B | classify → web_search → generate_general → save_memory | GENERAL，联网开 |
| C | classify → retrieve → generate_rag → save_memory | 专业问题，高置信度 |
| D | classify → retrieve → web_search → generate_direct → enqueue_pending → save_memory | 专业问题，低置信度，联网开 |
| E | classify → retrieve → generate_direct → enqueue_pending → save_memory | 专业问题，低置信度，联网关 |
| F | classify → hyde_generate → retrieve → ... | VAGUE |
| G | classify → multi_query_rewrite → retrieve → ... | BROAD |

**注意 C 与 D/E 的收尾不同。** 高置信度 RAG 和 GENERAL 都直接进 `save_memory`；只有 `generate_direct` 会先经过 `enqueue_pending`。也就是说，低置信度问题无论最终有没有 Web 补充，都会被写进 `knowledge_pending_queue`，供教师补知识库。这是"检索失败即沉淀"的设计，不是只对纯 LLM 直答生效。

## 编译与 checkpointer（L141–143）

```python
checkpointer = get_memory_saver("qa")
return builder.compile(checkpointer=checkpointer)
```

`get_memory_saver("qa")`（`backend/core/memory.py` L35–63）按 `agent_type` 缓存 checkpointer：

- 如果应用启动时配置了 `LANGGRAPH_CHECKPOINT_URL` 且连接池初始化成功 → 返回 `AsyncPostgresSaver`；
- 否则 → 返回 `MemorySaver`。

**每个请求都会 `build_qa_graph()` 重新编译图**（`backend/api/v1/qa.py` L67），但 `get_memory_saver("qa")` 返回的是同一个实例，所以历史仍然能按 `thread_id` 恢复。编译本身不昂贵；真正重的是 checkpointer 连接和模型。

**`thread_id` 从哪来。** API 层用 `build_thread_id(student_id, session_id)` 生成 `student_{student_id}_session_{session_id}`，放在 `config["configurable"]["thread_id"]`。图本身不生成 `thread_id`；同一学员的不同 `session_id` 互不干扰。

**降级影响。** 如果没有配置 PG，`MemorySaver` 只存在当前进程内存里：进程重启、换 worker、多副本部署都会丢历史。生产上要么配 PG，要么接受"单进程内多轮"的限制。

## 面试题

### 题 1 · GENERAL + 联网开/关，图分别经过哪些节点？为什么 PRECISE 开了联网也不先联网？

**面试官问法。** 一个请求 `query_type` 被判成 `GENERAL`，`enable_web_search` 分别是 True 和 False。`_route_by_query_type` 返回什么？两条路径的节点序列、`answer_mode`、`web_search_results` 有什么不同？同样打开联网，为什么 PRECISE 问题不会先走 `web_search`？

**口述答案。** GENERAL + True 返回 `GENERAL_WEB`，路径是 `web_search → generate_general → save_memory`，`web_search_results` 被填充，`answer_mode` 是 `web_augmented`（有 URL）或 `general`（无结果/无 URL）。GENERAL + False 返回 `GENERAL`，路径是 `generate_general → save_memory`，完全不碰 MCP。PRECISE 打开联网时，`_route_by_query_type` 只对 GENERAL 特判，PRECISE 原样返回，先进 `retrieve`；联网开关只在 `_route_by_confidence` 的低置信度分支才生效。所以"开联网"对不同问题类型的含义不同。

**展开推导。**

1. 分类节点只产出四个 `query_type`，`GENERAL` 表示闲聊/时间/身份类，不需要知识库。
2. `_route_by_query_type` 的唯一特判是 `GENERAL and enable_web_search`；其他类型直接返回类型名。
3. 路由映射表把 `GENERAL_WEB` 指向 `web_search`，把 `GENERAL` 指向 `generate_general`。
4. `web_search_node` 读 `original_query`，调 MCP，最多 3 条，超时 10 秒，异常静默返回 `[]`。
5. `generate_general_node` 如果有 `web_results`，拼 `【Web 搜索结果】`，`answer_mode="web_augmented"`；没有则 `"general"`，`structured_output.confidence` 固定 1.0。
6. PRECISE 路径：`retrieve` 后 `_route_by_confidence` 先看 `is_high_confidence`；高置信度直接 RAG，联网开关被忽略。
7. 只有低置信度时，开关才决定 `low_web` 还是 `low_direct`。所以"联网"是兜底，不是默认前置。

| 场景 | 节点数（不含 START/END） | web_search | answer_mode |
|---|---|---|---|
| GENERAL + 开 | 4 节点 | 执行 | web_augmented / general |
| GENERAL + 关 | 3 节点 | 跳过 | general |
| PRECISE 高置信 + 开 | 4 节点 | 跳过 | rag |
| PRECISE 低置信 + 开 | 6 节点 | 执行 | web_augmented / llm_direct |
| PRECISE 低置信 + 关 | 5 节点 | 跳过 | llm_direct |

**递进追问。**

**追问 1 · 如果 MCP 没配置，GENERAL + 开和 GENERAL + 关的结果有区别吗？** 路径不同（前者多一次 `web_search`），但 `web_search_node` 在 `settings.web_search_mcp_url` 为空时直接返回 `{"web_search_results": []}`，`generate_general` 拿到的上下文一样，`answer_mode` 都是 `general`。区别只在多一次节点调用和一条空结果写入。

**追问 2 · 为什么 `_route_after_web_search` 不记录来源，而用 `query_type` 判断？** 因为两条来源路径的 `query_type` 天然不同：GENERAL_WEB 的来源一定是 GENERAL，low_web 的来源一定是 PRECISE/VAGUE/BROAD。省了一个 State 字段，但耦合了"GENERAL 不会进 retrieve"这个前提。如果以后让 GENERAL 也走检索，这个判断就会错。

**常见误答。** "联网开关一开，图就从 web_search 开始。" 不是；入口永远是 `classify_query`，联网只影响分类后的分支。

### 题 2 · 低置信度 + 联网开，为什么 `web_search` 之后去 `generate_direct` 而不是 `generate_rag`？

**面试官问法。** `retrieve` 返回 `confidence=0.4`、`is_high_confidence=False`、`enable_web_search=True`。`_route_by_confidence` 返回什么？`web_search` 走完后 `_route_after_web_search` 返回什么？如果 Web 搜索也失败，最终 `answer_mode` 是什么？为什么不能回到 `generate_rag`？

**口述答案。** `_route_by_confidence` 返回 `low_web`，进 `web_search`。`web_search` 只写 `web_search_results`，不改 `query_type`，而 `query_type` 是 PRECISE/VAGUE/BROAD，所以 `_route_after_web_search` 返回 `generate_direct`。Web 搜索失败时结果是 `[]`，`generate_direct` 的 `web_sources` 为空，`answer_mode="llm_direct"`，并在回答末尾追加"知识库暂无相关内容"的提示。不能回 `generate_rag`，因为 RAG 节点只读 `ranked_chunks`，而检索已经判定低置信度；Web 结果的结构是 `{title,url,snippet}`，不是 `ranked_chunks` 的 `{content,score,metadata}`，直接喂给 RAG 会 KeyError。

**展开推导。**

1. `retrieve_node` 写 `is_high_confidence=False`；`_route_by_confidence` 的第二分支看开关，返回 `low_web`。
2. `web_search_node` 的返回只有 `{"web_search_results": ...}`，不会改 `query_type`，也不会改 `confidence`。
3. `_route_after_web_search` 用 `query_type == "GENERAL"` 判断；这里不是 GENERAL，返回 `generate_direct`。
4. `generate_direct_node` 把 Web 结果拼成 `【Web 搜索补充参考】`，追加在 `DIRECT_ANSWER_PROMPT` 后面；它不读 `ranked_chunks`。
5. `web_sources` 只收集有 `url` 的项；如果 MCP 返回的 dict 没有 `url`，即使 snippet 被用进 Prompt，`answer_mode` 也会是 `llm_direct` 并追加提示。
6. `generate_direct` 之后固定边到 `enqueue_pending`，所以低置信度问题仍会入队；Web 补充成功也不跳过沉淀。

| 阶段 | 关键字段 | 值 |
|---|---|---|
| retrieve 后 | `confidence` | 0.4 |
| retrieve 后 | `is_high_confidence` | False |
| 路由 | `_route_by_confidence` | low_web |
| web_search 后 | `web_search_results` | 3 条或 [] |
| 路由 | `_route_after_web_search` | generate_direct |
| 生成后 | `answer_mode` | web_augmented 或 llm_direct |
| 收尾 | `enqueue_pending` | 一定执行 |

**递进追问。**

**追问 1 · 如果 Web 搜索返回了 3 条结果，但都没有 `url` 字段，会发生什么？** `web_context` 仍会拼接 `title（''）` 和 snippet（因为 `if web_results` 只看列表非空），但 `web_sources` 为空，`answer_mode` 被判成 `llm_direct`，回答末尾还会追加"课程知识库中暂无相关内容"的提示。这是字段契约不一致导致的边界：内容用了 Web，标记却说没用。按代码推导，MCP 返回结构取决于实际服务。

**追问 2 · 为什么不在 `web_search` 后直接 `generate_rag`，把 Web 结果当 chunk？** 需要先把 Web 结果转换成 `ranked_chunks` 的结构（`content`/`score`/`metadata`），并重新计算置信度；当前代码没有这个转换。而且 RAG Prompt 要求"严格基于参考内容"，Web 结果的可靠性低于课程知识库，混用会改变回答约束。

**常见误答。** "低置信度联网后就会用 Web 结果做 RAG。" 不会；`generate_direct` 是另一条 Prompt 路径，`answer_mode` 也单独标记。

### 题 3 · 每次请求都 `build_qa_graph()`，为什么还能记住上一轮？

**面试官问法。** `backend/api/v1/qa.py` 每个请求都调用 `build_qa_graph()`，这不是每次都新建图吗？为什么同一个 `session_id` 还能恢复历史？如果没配 `LANGGRAPH_CHECKPOINT_URL`，多进程部署会怎样？`build_qa_graph` 里的 `get_memory_saver("qa")` 是每次新建 saver 吗？

**口述答案。** 新建的是"编译后的图对象"，不是 checkpointer。`get_memory_saver("qa")` 内部按 `agent_type` 缓存 saver，第一次创建后后续都返回同一实例；图编译时把这个实例绑进去。历史按 `config["configurable"]["thread_id"]` 存取，`thread_id` 由 `student_id + session_id` 决定，所以同一会话能恢复。没配 PG 时用的是 `MemorySaver`，只存在当前进程内存；多 worker/多副本/重启都会丢历史，因为每个进程有自己的字典。配了 PG 才是跨进程持久化。

**展开推导。**

1. `build_qa_graph()` 每次执行 `StateGraph(...)`、`add_node`、`add_edge`、`compile`；这些是图结构，创建成本低。
2. `compile(checkpointer=...)` 只是把 saver 引用存进编译对象；真正的状态读写发生在 `ainvoke` 时。
3. `get_memory_saver` 用模块级 `_checkpoint_savers` 字典做缓存（memory.py L50–63），key 是 `agent_type`；`"qa"` 只初始化一次。
4. `thread_id` 由 API 层 `build_thread_id(student_id, session_id)` 生成，放在 `configurable`；同一会话每次请求都相同。
5. LangGraph 在节点边界写 checkpoint；下一轮 `ainvoke` 先按 `thread_id` 读最新 checkpoint，把 State 恢复出来，再跑 `START → classify_query`。
6. `MemorySaver` 是进程内存储；`AsyncPostgresSaver` 把 checkpoint 写 PG 的 `checkpoints/checkpoint_blobs/checkpoint_writes` 三张表。按代码推导，未实测具体 PG 行为。

| 配置 | saver 类型 | 跨进程 | 重启后 |
|---|---|---|---|
| 无 `LANGGRAPH_CHECKPOINT_URL` | MemorySaver | 否 | 丢 |
| 有且连接成功 | AsyncPostgresSaver | 是 | 保留 |
| 有但初始化失败 | MemorySaver | 否 | 丢 |

**递进追问。**

**追问 1 · 如果两个请求并发使用同一个 `thread_id`，会怎样？** 两个 `ainvoke` 都会读写同一个 thread 的 checkpoint，存在竞态：后写的 checkpoint 可能覆盖先写的，或者同一轮的消息交错。当前代码没有按 `session_id` 加锁；要支持并发，需要串行化同一 thread 的请求，或给每次请求独立 `thread_id`。按 LangGraph/存储实现推导，具体冲突行为取决于 saver。

**追问 2 · `thread_id` 为什么不用 `tenant_id`？** `build_thread_id` 只拼 `student_id` 和 `session_id`。如果不同租户下 `student_id` 可能重复，理论上会撞 thread；当前假设 `student_id` 全局唯一（users 表 UUID 主键）。`qa_sessions` 的 `thread_id` 也是 UNIQUE，进一步强化了这个假设。

**常见误答。** "每次 `build_qa_graph` 都会清空状态。" 编译新图不会清空 checkpointer；状态在 saver 里，按 thread_id 恢复。
