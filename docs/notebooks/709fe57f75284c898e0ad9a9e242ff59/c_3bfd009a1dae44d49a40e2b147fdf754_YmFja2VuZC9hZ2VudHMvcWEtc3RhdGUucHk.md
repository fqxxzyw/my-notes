# backend/agents/qa/state.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/qa/state.py`，共 46 行。它是 QA Agent 的 LangGraph State（数据总线）定义，用 `TypedDict` 描述"图里有哪些字段、每个字段什么类型"。它不负责校验，也不负责计算；真正往里写值的是 `qa/nodes.py` 的十个节点，读值的是 `qa/graph.py` 的路由函数。

读这个文件要先建立三个概念：

1. **TypedDict 只是类型提示。** 运行时它仍然是普通 `dict`，缺字段不会自动补默认值，`state["student_id"]` 取不到就 `KeyError`；所以节点里大量使用 `state.get("x", default)`。
2. **`Annotated[..., reducer]` 决定"同一字段被写多次时怎么合并"。** 这里只有 `messages` 配了 `add_messages`，其余字段都是"后写覆盖先写"。
3. **State 字段不是随便放的。** 每个字段都对应某条路由分支的输入或输出；漏写一个字段，路由函数就会拿到默认值，走向另一条路径。

## 五个字段分组（L9–46）

```python
class QAState(TypedDict):
    # ① 消息历史
    messages: Annotated[list[BaseMessage], add_messages]

    # ② 请求上下文（Orchestrator / API 注入，节点只读）
    student_id:  str
    tenant_id:   str
    session_id:  str
    course_id:   Optional[str]

    # ③ Query 处理中间结果
    original_query:    str
    query_type:        str
    rewritten_queries: list[str]
    hyde_document:     Optional[str]

    # ④ 检索与精排结果
    ranked_chunks:      list[dict]
    confidence:         float
    is_high_confidence: bool
    web_search_results: list[dict]

    # ⑤ 生成结果 & 控制标记
    answer:            str
    sources:           list[str]
    answer_mode:       str
    existing_summary:  Optional[str]
    should_summarize:  bool
    enable_web_search: bool
    fallback_used:     bool
    structured_output: Optional[dict]
```

### ① `messages`：唯一带 reducer 的字段

`add_messages` 的语义是"节点返回 `{"messages": [新消息]}` 时追加到历史末尾"，而不是覆盖整个列表。QA 的每个生成节点都返回一条 `AIMessage`：

- `generate_rag_node` 返回 `[AIMessage(content=final_answer)]`（L627）
- `generate_direct_node` 返回 `[AIMessage(content=final_answer)]`（L737）
- `generate_general_node` 返回 `[AIMessage(content=answer_text)]`（L796）

如果没有这个 reducer，第二轮对话时 State 里的历史会被最后一条 AI 消息覆盖，多轮上下文直接丢失，checkpoint 里也只剩一条消息。注意：QA 节点只把 `SystemMessage` 放进"发给 LLM 的本地消息列表"，不写回 State，所以 State 的 `messages` 里通常只有 Human/AI。

`BaseMessage` 是 LangChain 消息基类，`HumanMessage`/`AIMessage`/`SystemMessage` 都继承它。类型写成基类，表示列表里可以混放各种消息。

### ② 请求上下文：谁注入、谁只读

这四项由 API 层或 Orchestrator 在 `initial_state` 里注入，节点基本只读：

| 字段 | 来源 | 用途 |
|---|---|---|
| `student_id` | JWT 解析出的 `user_id` | 查/写 `qa_sessions`、写待补充队列 |
| `tenant_id` | JWT 里的租户 | Milvus 过滤、DB 写入 |
| `session_id` | 前端传入 | 拼 `thread_id`、查历史摘要 |
| `course_id` | 请求可选字段 | 限制 Milvus 检索范围；`None` = 全库 |

`course_id` 是 `Optional[str]`，`retrieve_node` 直接把它传给 `retrieve()`，最终进入 Milvus 的过滤表达式。如果传了不存在的课程 ID，Milvus 侧会返回空候选，节点把 `confidence` 记为 0，走低置信度兜底；这属于"参数合法但查不到"，不是异常。

### ③ Query 处理中间结果：分类节点的四个输出

`classify_query_node` 无论走哪条分支，都会先构造一个 `_base` 字典（L277–282），保证四个字段一定被写入：

```python
_base: dict = {
    "original_query":    original_query,   # 联网指令清洗后的问题
    "existing_summary":  existing_summary, # 从 qa_sessions 读到的摘要
    "rewritten_queries": [],               # 先清空，防上一轮残留
    "hyde_document":     None,             # 先清空，防上一轮残留
}
```

四个字段的职责：

- `original_query`：用户原始输入去掉联网指令后的文本。全流程都用它，不再回读 `messages[-1]`。
- `query_type`：只取 `GENERAL` / `PRECISE` / `VAGUE` / `BROAD` 四个值，是 `_route_by_query_type` 的唯一依据。
- `rewritten_queries`：只有 BROAD 分支由 `multi_query_rewrite_node` 填，最多 3 条（`MAX_BROAD_QUERIES`）。
- `hyde_document`：只有 VAGUE 分支由 `hyde_generate_node` 填，作为检索 Query 的替代文本。

"先清空"很重要：`build_qa_graph()` 在 API 层每次请求都会重新编译图，但 checkpointer 是进程级共享的（`get_memory_saver("qa")`），同一个 `thread_id` 会恢复上一轮的 State。如果不在分类节点重置，上一轮的 `hyde_document` 或 `rewritten_queries` 可能污染本轮。

### ④ 检索结果：三个派生字段 + 一个 Web 兜底

```python
ranked_chunks:      list[dict]  # [{"content", "score", "metadata"}, ...]
confidence:         float       # Top-1 精排分
is_high_confidence: bool        # confidence >= 0.75
web_search_results: list[dict]  # MCP 返回的 [{title, url, snippet}, ...]
```

`retrieve_node` 一次写入前三个字段（L555–559），`web_search_node` 写第四个。注意两个细节：

1. `is_high_confidence` 是 `retrieve_node` 自己算的 `confidence >= 0.75`（L545），不是 `graph.py` 现算。所以路由函数只读这个布尔值；如果某个节点绕过 `retrieve` 直接改 `confidence`，路由不会跟着变。
2. `web_search_results` 由 API 的 `initial_state` 每轮重置为 `[]`（`backend/api/v1/qa.py` L84）。如果走 Orchestrator 而不是 QA API，`initial_state` 里没有这个字段，`web_search_node` 会自己返回 `[]`，读取方用 `state.get("web_search_results") or []` 兜底。

`ranked_chunks` 里的 `metadata` 是原文档元数据（`source_name`、页码等）。`generate_rag_node` 只从中取 `source_name` 做来源列表（L580–583），取不到就显示"课程文档"。

### ⑤ 生成结果与控制标记：谁写、谁读

| 字段 | 写入节点 | 读取方 | 说明 |
|---|---|---|---|
| `answer` | `generate_rag` / `generate_direct` / `generate_general` | API 返回、Orchestrator | 最终回答正文 |
| `sources` | 同上 | API 返回 | RAG 是文档名，Web 是 URL |
| `answer_mode` | 同上 | API 返回 | 实际有四种值，见下 |
| `existing_summary` | `classify_query` | 生成节点的 SystemMessage | 从 `qa_sessions.summary` 读 |
| `should_summarize` | 三个生成节点 | `save_memory` | 是否触发压缩 |
| `enable_web_search` | API 初始值；`classify_query` 可改成 True | 两个路由函数、节点 | 联网开关 |
| `fallback_used` | **QA 节点都不写** | API / Orchestrator | 只有 retry 降级路径会置 True |
| `structured_output` | 三个生成节点 | Orchestrator / API | 形状随节点变化 |

**`answer_mode` 与注释不一致。** L41 注释写的是 `"rag" / "llm_direct"`，但代码实际会产生四个值：

| 值 | 产生位置 | 条件 |
|---|---|---|
| `"rag"` | `generate_rag_node` L626 | 高置信度，基于知识库 |
| `"llm_direct"` | `generate_direct_node` L724 | 低置信度且没有 Web 来源 |
| `"web_augmented"` | `generate_direct_node` L717 / `generate_general_node` L784 | 有 Web 来源 |
| `"general"` | `generate_general_node` L784 | GENERAL 且没有 Web 来源 |

前端如果按注释只判断 `rag` / `llm_direct`，会把 `web_augmented` 和 `general` 当成未知值。

**`fallback_used` 的真实来源。** 正常 QA 图执行时，没有任何节点写这个字段，所以值是初始 State 里的 `False`（API 甚至没传，读取时默认 False）。只有 Orchestrator 的 `with_retry(agent_type="qa")` 在重试耗尽后走 `_qa_fallback`，才会返回 `{"fallback_used": True, "messages": ...}`。这意味着：QA 图内部的"低置信度直答"不算降级，只有整张图抛异常后的兜底才算。

## 字段生命周期：一条 PRECISE 高置信度请求

执行前（API 组装的 `initial_state`）：

```python
{
  "messages": [HumanMessage("Spring IOC 是什么")],
  "student_id": "u1", "tenant_id": "tenant_default",
  "session_id": "s1", "course_id": None,
  "query_type": "PRECISE",          # 占位，分类节点会覆盖
  "enable_web_search": False,
  "web_search_results": [],
}
```

| 阶段 | 节点 | 写入字段 | 读到的关键值 |
|---|---|---|---|
| 分类 | `classify_query` | `original_query`、`existing_summary`、`rewritten_queries=[]`、`hyde_document=None`、`query_type="PRECISE"` | 最后一条 HumanMessage |
| 检索 | `retrieve` | `ranked_chunks`、`confidence`、`is_high_confidence` | `query_type`、`tenant_id`、`course_id` |
| 生成 | `generate_rag` | `answer`、`sources`、`answer_mode="rag"`、`messages += [AIMessage]`、`should_summarize`、`structured_output` | `ranked_chunks`、`existing_summary` |
| 收尾 | `save_memory` | 不写 State，只写 `qa_sessions` | `messages`、`should_summarize`、`existing_summary` |

执行后，State 里会多出 `answer`、`sources`、`answer_mode`、`confidence` 等；`messages` 变成两条（Human + AI）。如果这次是第 11 次请求（State 里已有 10 个完整轮次，加上当前问题共 21 条），`should_summarize=True`，`save_memory` 会调 LLM 压缩并 UPSERT 摘要。

## 面试题

### 题 1 · 为什么只有 `messages` 配 `add_messages`，其他字段不配 reducer？

**面试官问法。** `QAState.messages` 用了 `Annotated[list[BaseMessage], add_messages]`，而 `ranked_chunks`、`answer`、`query_type` 都没有 reducer。如果给 `ranked_chunks` 也加一个"列表追加"的 reducer，会发生什么？如果两个并行节点同时写 `answer`，LangGraph 会怎么处理？

**口述答案。** 只有 `messages` 需要"追加历史"语义；其他字段是"本轮结果覆盖上一轮"，天然应该后写覆盖先写。给 `ranked_chunks` 加追加 reducer 会让第二轮检索结果和上一轮混在一起，`generate_rag` 会把过期文档也塞进 Prompt。两个并行节点同时写同一个无 reducer 字段，LangGraph 无法决定保留哪个，会报无效更新（`InvalidUpdateError`）；QA 图的分支是互斥的，同一轮不会有两个节点写同一个字段，所以没触发。`messages` 则必须追加，否则多轮历史丢失。

**展开推导。**

1. LangGraph 的 channel 合并规则：字段没有 reducer 时，新值直接替换旧值；有 reducer 时，调用 reducer(旧值, 新值)。
2. `add_messages` 不只是 `old + new`，它还处理消息 ID 去重/更新、`RemoveMessage` 删除等语义；这里只用到追加。
3. QA 图从 `classify_query` 分叉后，同一轮只有一条路径被执行（条件边选一个目标），所以 `answer`、`score` 等字段不会并发写。
4. 如果把 `ranked_chunks` 改成追加：第一轮 3 条，第二轮变 6 条；`generate_rag` 的 `context_parts` 会把两轮文档都拼进去，来源列表也可能混入过期来源。
5. 如果把 `messages` 的 reducer 去掉：第二个请求恢复 checkpoint 后，节点返回一条 AI 消息会覆盖整个历史，`classify_query` 只能看到当前 HumanMessage，HyDE/Multi-Query 的"上一轮回答"也拿不到。

| 字段 | 无 reducer 的行为 | 有追加 reducer 的行为 | 本图选择 |
|---|---|---|---|
| `messages` | 覆盖历史 | 保留多轮 | 追加 |
| `ranked_chunks` | 本轮覆盖上轮 | 两轮混合 | 覆盖 |
| `answer` | 本轮覆盖上轮 | 变成列表，类型错 | 覆盖 |
| `query_type` | 本轮覆盖上轮 | 变成列表，路由崩 | 覆盖 |

**递进追问。**

**追问 1 · 如果以后把 BROAD 的三个子 Query 拆成三个并行节点，每个节点都返回 `ranked_chunks`，会怎样？** 会在同一个 superstep 里并发写同一个无 reducer 字段，触发无效更新。要么给 `ranked_chunks` 加自定义 reducer（按 `content[:100]` 去重、取最高分），要么像现在这样在 `retrieve_node` 内部用 `asyncio.gather` 合并成一个列表再写一次。当前代码选后者，State 结构不用改。

**追问 2 · `add_messages` 会不会把重复的 AI 消息去重？** 默认按消息 ID 合并；没有 ID 的消息会被追加。当前节点创建的 `AIMessage(content=...)` 没有显式 ID，所以每轮都会新增一条。重试同一节点可能产生重复消息，这取决于 LangGraph/消息对象的实际行为，按代码推导不做去重。

**常见误答。** "所有 list 字段都应该加 `add_messages`。" 不对；`add_messages` 是消息专用 reducer，给普通列表用会得到消息合并语义，不是简单的列表追加。

### 题 2 · `enable_web_search=True` 时，GENERAL 和 PRECISE 分别走哪条路？

**面试官问法。** 初始 State 里 `enable_web_search=True`，用户问"你好"和问"Spring IOC 是什么"，`_route_by_query_type` 分别返回什么？两条路径分别经过哪些节点？`answer_mode` 和 `web_search_results` 有什么不同？如果把 `enable_web_search` 改成 False，哪一步的走向会变？

**口述答案。** "你好"被规则判成 `GENERAL`，路由函数看到 `GENERAL + enable_web_search=True`，返回 `GENERAL_WEB`，走 `web_search → generate_general → save_memory`，`answer_mode` 可能是 `web_augmented` 或 `general`。"Spring IOC 是什么"被判成 `PRECISE`（或 VAGUE/BROAD），路由函数只对 GENERAL 做联网特判，所以直接进 `retrieve`；检索后如果 `is_high_confidence=True`，走 `generate_rag`，**不会联网**。把开关改成 False 后，"你好"改走 `GENERAL → generate_general`，跳过 `web_search`；PRECISE 的路径不变，因为开关只在检索后的低置信度分支才起作用。

**展开推导。**

1. `classify_query_node` 先做规则/模型分类，`query_type` 只可能是四个值。
2. `_route_by_query_type`（graph.py L30–33）：
   ```python
   qt = state.get("query_type", "PRECISE").upper()
   if qt == "GENERAL" and state.get("enable_web_search", False):
       return "GENERAL_WEB"
   return qt
   ```
   只有 `GENERAL` 会被改写成 `GENERAL_WEB`；`PRECISE/VAGUE/BROAD` 原样返回。
3. `GENERAL_WEB` 在路由表里映射到 `web_search`；`GENERAL` 映射到 `generate_general`。
4. `web_search_node` 把结果写进 `web_search_results`；`generate_general_node` 如果拿到非空结果，拼 `web_context`，`answer_mode="web_augmented"`，否则 `"general"`。
5. PRECISE 走 `retrieve`；`_route_by_confidence` 只看 `is_high_confidence`。高置信度直接 `generate_rag`，此时 `enable_web_search` 根本不参与判断。
6. 只有低置信度时，`_route_by_confidence` 才看开关：True → `low_web → web_search → generate_direct`；False → `low_direct → generate_direct`。

| query_type | enable_web_search | 路由返回值 | 节点路径 | 是否检索知识库 |
|---|---|---|---|---|
| GENERAL | True | GENERAL_WEB | web_search → generate_general | 否 |
| GENERAL | False | GENERAL | generate_general | 否 |
| PRECISE | True | PRECISE | retrieve → 按置信度 | 是 |
| PRECISE | False | PRECISE | retrieve → 按置信度 | 是 |
| VAGUE | True | VAGUE | hyde → retrieve → 按置信度 | 是 |
| BROAD | True | BROAD | multi_query → retrieve → 按置信度 | 是 |

**递进追问。**

**追问 1 · PRECISE 且低置信度、`enable_web_search=True`，`generate_direct` 的 `answer_mode` 是什么？** 取决于 `web_search_results` 是否非空，以及结果里是否有 `url`。有 URL → `web_augmented`；MCP 未配置、超时、异常、或结果没有 URL → `llm_direct`，并在回答末尾追加"课程知识库暂无相关内容"的提示。注意 `generate_direct` 只要 `web_results` 非空就会把 snippet 拼进 Prompt，但 `web_sources` 只收集有 `url` 的项，所以存在"用了 Web 内容却标记为 llm_direct"的边界情况。

**追问 2 · 如果 `query_type` 被节点写成小写 `"general"` 呢？** `_route_by_query_type` 会 `.upper()`，仍然命中 `GENERAL`；但 `_route_after_web_search` 也做了 `.upper()`，所以两条路由都兼容小写。不过 `retrieve_node` 里也做了 `.upper()`，说明代码对大小写做过防御；如果新增第五种类型且忘记加进路由表，条件边会抛 `KeyError`，整张图失败。

**常见误答。** "开了联网搜索，所有问题都会先联网。" 不是；PRECISE 高置信度直接 RAG，联网开关只在 GENERAL 和低置信度两个分支生效。
