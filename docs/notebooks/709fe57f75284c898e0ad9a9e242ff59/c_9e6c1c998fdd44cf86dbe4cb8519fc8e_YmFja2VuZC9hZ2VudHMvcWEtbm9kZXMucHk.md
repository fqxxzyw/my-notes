# backend/agents/qa/nodes.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/qa/nodes.py`，共 1346 行。其中 L1–911 是十个节点和辅助函数，L914–1346 是 `if __name__ == "__main__"` 下的分类节点手测脚本，不参与线上执行。本文按"辅助函数 → Query 加工 → 检索 → 生成 → 落库"讲，不逐行贴源码。

依赖关系先理清：

- `get_llm("qa", ...)`：`llm_factory` 把 `qa` 路由到 `chat` 模型（DeepSeek chat），带缓存；`temperature`/`streaming` 参与缓存 key。
- `retrieve(...)`：`core/reranker.py` 的同步函数，内部完成 BGE-M3 双向量编码、Milvus Hybrid 检索、BGE-Reranker 精排；返回 `(list[RankedDocument], confidence)`。
- `get_query_classifier()`：MiniLM 二分类器，`P(general) >= 0.85` 判 general，否则 specialized。
- `AsyncSessionLocal`：异步数据库会话；`qa_sessions`、`knowledge_pending_queue` 都通过它读写。
- `build_thread_id(student_id, session_id)`：拼 `student_{student_id}_session_{session_id}`，作为 checkpoint 和 `qa_sessions` 的键。

常量（L36–40）决定了三条检索分支的规模：

```python
MAX_BROAD_QUERIES      = 3   # BROAD 最多 3 个子 Query
RECALL_TOP_K_PRECISE   = 8   # PRECISE 召回 8
RECALL_TOP_K_VAGUE     = 10  # VAGUE 召回 10
RECALL_TOP_K_BROAD_PER = 4   # BROAD 每个子 Query 召回 4
RERANK_TOP_K           = 3   # 最终保留 3
```

## 一、辅助函数（L47–118）

### 消息文本与历史格式化

```python
def _get_message_content(msg) -> str:
    if hasattr(msg, "text") and not callable(getattr(msg, "text", None)):
        return msg.text
    if isinstance(msg.content, str):
        return msg.content
    return str(msg.content)
```

兼容 LangChain 不同版本/不同模型的消息对象：有的有 `.text` 属性，有的只能读 `.content`。`not callable` 是防止把方法当字符串返回。

`_format_history_for_prompt`（L56–65）把消息转成 Prompt 文本：

- `HumanMessage` → `学员：内容`
- `AIMessage` → `AI：内容[:200]...`
- 没有历史 → `（无历史对话）`

AI 回答截 200 字是为了控制 Prompt 长度；这也意味着 HyDE/Multi-Query 看到的历史是不完整的。

`_current_datetime_str`（L71–77）返回 `2026年12月10日 星期三 17:30` 这类格式，`now.weekday()` 0=周一，查 `_WEEKDAYS_CN`。

`_build_system_content`（L80–88）拼 SystemMessage 内容：

```python
content = SYSTEM_PROMPT + f"\n\n【当前时间】{_current_datetime_str()}"
if summary:
    content += f"\n\n【学员历史学习摘要】\n{summary}"
```

三个生成节点里，`generate_rag` 和 `generate_direct` 用它；`generate_general` 不用。

### 联网指令识别（L95–118）

```python
_WEB_SEARCH_HINTS = (
    "联网", "联网查询", "联网搜索", "上网查", "上网搜", "网上搜",
    "搜索一下", "可以搜索", "帮我搜", "百度一下", "谷歌一下",
)

def _extract_query_and_web_flag(raw: str) -> tuple[str, bool]:
    needs_web = any(h in raw for h in _WEB_SEARCH_HINTS)
    if not needs_web:
        return raw, False
    clean = re.sub(
        r'[，,。.？?！!\s]*(?:如果不知道|不知道的话|不清楚|你可以|可以)?'
        r'(?:联网|上网|网上)?(?:查询|搜索|搜一下|查一查|百度|谷歌).*$',
        '', raw,
    ).strip()
    return (clean or raw), True
```

**执行前。** `classify_query_node` 拿到最后一条 HumanMessage 的原文。

**命中条件。** 原文包含任一 hint 子串。注意是"子串"判断，不是整句匹配；"搜索一下"出现在问题中间也会触发。

**执行后。** 返回 `(清洗后的问题, 是否自动联网)`。清洗用正则从"如果不知道/可以/联网/搜索"等词开始删到结尾；如果删完为空，回退原始文本（`clean or raw`），避免把整个问题删没。

**边界。** 如果用户说"请联网搜索 Spring IOC"，正则从"联网搜索"开始删，可能只剩"请"，返回 `("请", True)`；当前代码没有校验清洗后是否仍有有效语义。这是按正则推导的行为，实际输入决定结果。另一个边界是 hint 在问题中间但后面还有正文，例如"Spring IOC 是什么，搜索一下相关资料"会把"搜索一下相关资料"删掉，留下"Spring IOC 是什么"，符合预期。

## 二、Query 分类：`classify_query_node`（L220–344）

这是全图最复杂的节点，同时做四件事：取 Query、识别联网、读历史摘要、判类型。

### 执行前

- `state["messages"]`：至少一条当前 HumanMessage；
- `state["student_id"]`、`state["session_id"]`：拼 `thread_id` 查摘要；
- `state.get("enable_web_search", False)`：用户是否已勾选联网。

### 第一步：取最后一条 HumanMessage

```python
messages = state.get("messages", [])
raw_query = ""
for msg in reversed(messages):
    if isinstance(msg, HumanMessage):
        raw_query = _get_message_content(msg)
        break
```

倒序遍历，取最近一条用户消息。即使 State 里混入了旧轮次的 HumanMessage，也只取最后一条。

### 第二步：联网识别与清洗

`original_query, auto_web = _extract_query_and_web_flag(raw_query)`。注意 `original_query` 是清洗后的文本，后续所有节点都用它，不回读 `messages`。

### 第三步：从 DB 读历史摘要

```python
thread_id = build_thread_id(state["student_id"], state["session_id"])
async with AsyncSessionLocal() as db:
    row = (await db.execute(
        text("SELECT summary FROM qa_sessions WHERE thread_id = :tid"),
        {"tid": thread_id},
    )).fetchone()
    existing_summary = row[0] if row else None
except Exception as e:
    logger.warning("classify_query.load_memory_failed", error=str(e))
```

- 查询键是 `thread_id`，不是 `(tenant_id, student_id, session_id)`；依赖 `thread_id` 全局唯一。
- 表里没有这行 → `existing_summary=None`。
- DB 异常被吞掉，分类继续；本轮生成节点拿不到摘要，但不阻断回答。
- 这里只读摘要，不读消息历史；消息历史由 checkpointer 恢复的 `messages` 提供。

### 第四步：构造 `_base`，统一所有分支的返回值

```python
_base = {
    "original_query":    original_query,
    "existing_summary":  existing_summary,
    "rewritten_queries": [],
    "hyde_document":     None,
}
if auto_web and not state.get("enable_web_search", False):
    _base["enable_web_search"] = True
```

**为什么先清空 `rewritten_queries`/`hyde_document`。** checkpointer 会恢复上一轮 State；如果本轮不是 BROAD/VAGUE，这两个字段会保留上一轮的值。分类节点统一重置，保证每条分支拿到的都是本轮数据。

**联网开关的写回条件。** 只有"识别到联网意图"且"当前不是 True"时才写 True；如果用户已经勾选 True，不重复写。如果没识别到，也不写 False，所以 API 传入的 True 会保留。

### 第五步：四层分类

| 层 | 条件 | 结果 | 额外动作 |
|---|---|---|---|
| Layer 0a | `_rule_classify_general(original_query)` | `GENERAL` | 无 |
| Layer 0b | `_rule_classify_specialized(original_query)` | 规则策略 | 调 `_determine_rag_strategy_fast` |
| Layer 1 | MiniLM `label == "general"` | `GENERAL` | 无 |
| Layer 2 | MiniLM `label == "specialized"` | 规则/LLM 策略 | 调 `_determine_rag_strategy_fast` |

规则集（L125–157）：

- `_GENERAL_EXACT`：你好、谢谢、你是谁、再见等精确短句；
- `_GENERAL_KEYWORDS`：自我介绍、天气、今天几号、现在几点等；
- `_SPECIALIZED_KEYWORDS`：课程、实战、项目、老师、章节、第几章等；
- `_VAGUE_QUERY_HINTS`：没懂、不懂、讲讲、解释一下等；
- `_BROAD_QUERY_HINTS`：全面、系统、总结、梳理、对比、区别、有哪些等。

`_rule_classify_general` 先 `strip().lower()`，精确集合匹配或关键词包含。`_rule_classify_specialized` 只看关键词包含，命中就跳过 MiniLM。

### 第六步：检索策略判定

```python
def _fast_rag_strategy(query: str) -> str:
    q = query.strip().lower()
    if len(q) <= 6 and any(kw in q for kw in _VAGUE_QUERY_HINTS):
        return "VAGUE"
    if any(kw in q for kw in _BROAD_QUERY_HINTS):
        return "BROAD"
    return "PRECISE"

async def _determine_rag_strategy_fast(query: str) -> str:
    strategy = _fast_rag_strategy(query)
    if strategy == "PRECISE":
        return strategy
    if len(query.strip()) >= 18:
        return await _determine_rag_strategy(query)
    return strategy
```

**规则快判。** 极短（≤6 字）且含模糊词 → VAGUE；含宽泛词 → BROAD；否则 PRECISE。注意 BROAD 判断没有长度限制，只要含"有哪些"就 BROAD。

**LLM 校正。** 只有规则判 VAGUE/BROAD 且问题 ≥18 字才调 LLM，避免"解释一下 Spring 的事务传播机制"这种长问题被规则误判成 VAGUE。LLM 调用异常被捕获，回退 PRECISE（最保守）。

**执行后。** 节点返回 `{**_base, "query_type": ...}`。`query_type` 只会是四个值之一；不会返回 `GENERAL_WEB`，那是 `graph.py` 的路由函数根据开关改写的。

**异常。** DB 读取异常吞掉；LLM 策略异常吞掉；MiniLM 推理通过 `run_in_executor` 执行，异常没有捕获，会抛到图执行层。模型文件缺失/加载失败属于这一类。

## 三、HyDE：`hyde_generate_node`（L351–377）

**执行前。** `original_query` 已有；`messages` 是完整历史。

**参数来源。**

```python
query = state["original_query"]
history_text = _format_history_for_prompt(messages[-6:])
prompt = HYDE_PROMPT.format(history=history_text, query=query)
llm = get_llm("qa", temperature=0.3)
response = await llm.ainvoke([HumanMessage(content=prompt)])
hyde_doc = _get_message_content(response).strip()
```

- `messages[-6:]`：最近 6 条，约 3 轮；
- 温度 0.3：节点注释说要有一定多样性；
- 输出整段文本，不做解析。

**执行后。** `{"hyde_document": hyde_doc}`。下游 `retrieve_node` 在 VAGUE 分支优先用它替代原始 Query。

**异常/降级。** 没有 try/except；LLM 超时、限流、返回空都会让节点抛错或写入空字符串。如果返回空字符串，`retrieve_node` 的判断 `state.get("hyde_document")` 为假，会退回原始 Query 检索（召回 8 而不是 10）。

## 四、Multi-Query：`multi_query_rewrite_node`（L384–429）

**执行前。** `original_query`、`messages`。

**参数来源。** 倒序找最后一条 `AIMessage`，截 500 字；没有则"（无上一轮回答）"。填 `MULTI_QUERY_REWRITE_PROMPT`，温度 0.3。

**输出解析。**

```python
raw = _get_message_content(response).strip()
rewritten = [
    line.lstrip("0123456789.-）)、 ").strip()
    for line in raw.split("\n")
    if line.strip() and len(line.strip()) > 3
][:MAX_BROAD_QUERIES]

if not rewritten:
    rewritten = [query]
```

- 按行切；
- 去掉长度 ≤3 的行（过滤"1."、空行、短语气词）；
- `lstrip` 去数字/点/横线/括号/顿号/空格；
- 最多 3 条；
- 全空则回退 `[original_query]`，保证 `retrieve_node` 的 BROAD 分支至少有一个 Query。

**执行后。** `{"rewritten_queries": rewritten}`。

**异常。** 无 try/except；LLM 失败直接抛。若模型返回一段不分行的文本，只会得到 1 条（整段），仍然可用；若每行都很短被过滤光，回退原始 Query。

## 五、检索：`retrieve_node`（L436–559）

**执行前。** `query_type`、`tenant_id`、`course_id`、`original_query`、`hyde_document`、`rewritten_queries`。

### 分支一：BROAD 且改写结果非空

```python
broad_queries = state["rewritten_queries"][:MAX_BROAD_QUERIES]

async def retrieve_one(sub_query):
    return await loop.run_in_executor(
        None,
        lambda: retrieve(
            sub_query, tenant_id, course_id,
            recall_top_k=RECALL_TOP_K_BROAD_PER,   # 4
            rerank_top_k=RECALL_TOP_K_BROAD_PER,   # 4
        ),
    )

results = await asyncio.gather(*[retrieve_one(q) for q in broad_queries])
```

- 每个子 Query 独立走 `retrieve()`，同步函数用 `run_in_executor` 扔线程池；
- `asyncio.gather` 并行，默认 `return_exceptions=False`：任何一个子 Query 抛异常，整个节点失败；
- 每个子 Query 召回 4、精排留 4。

合并去重：

```python
seen: dict[str, RankedDocument] = {}
for ranked_docs, _ in results:
    for doc in ranked_docs:
        key = doc.content[:100]
        if key not in seen or doc.score > seen[key].score:
            seen[key] = doc

merged = sorted(seen.values(), key=lambda x: x.score, reverse=True)[:RERANK_TOP_K]
```

- 用 `content[:100]` 当文档指纹；同一篇文档前 100 字相同就视为重复；
- 重复时保留 `score` 更高的那份；
- 最终按分数降序取 Top-3。

### 分支二：PRECISE / VAGUE

```python
if query_type == "VAGUE" and state.get("hyde_document"):
    query_text = state["hyde_document"]
    recall_top_k = RECALL_TOP_K_VAGUE      # 10
else:
    query_text = original_query
    recall_top_k = RECALL_TOP_K_PRECISE    # 8

merged, _ = await loop.run_in_executor(
    None,
    lambda: retrieve(query_text, tenant_id, course_id,
                     recall_top_k=recall_top_k, rerank_top_k=RERANK_TOP_K),
)
```

有两个容易忽略的边界：

1. `query_type == "BROAD"` 但 `rewritten_queries` 为空（理论上 `multi_query_rewrite_node` 会回退成 `[query]`，但 State 可能被外部构造）→ 走 else，用 `original_query` 检索、召回 8，不是 4。
2. `query_type == "VAGUE"` 但 `hyde_document` 为空（LLM 返回空串）→ 走 else，用 `original_query` 检索、召回 8，不是 10。

### 执行后：转换与置信度

```python
ranked_chunks = [
    {"content": doc.content, "score": doc.score, "metadata": doc.metadata}
    for doc in merged
]
confidence = ranked_chunks[0]["score"] if ranked_chunks else 0.0
is_high_confidence = confidence >= 0.75

return {
    "ranked_chunks": ranked_chunks,
    "confidence": confidence,
    "is_high_confidence": is_high_confidence,
}
```

- **置信度只取 Top-1**，不是平均分；即使 3 条文档里有 2 条高分，Top-1 低就是低。
- **阈值 0.75 硬编码**，与 `KnowledgeBaseClient.HIGH_CONFIDENCE_THRESHOLD` 同值但没有引用同一个常量；改一处不会同步另一处。
- 没有结果 → `confidence=0.0`，`is_high_confidence=False`，必然走低置信度分支。

**异常/降级。**

- `retrieve()` 在召回为空时返回 `([], 0.0)`；Milvus 检索异常按 `knowledge_base.py` 的实现被捕获并返回空候选（按代码推导，未实测服务）。
- BGE-M3 编码异常、Reranker 异常没有在 `retrieve_node` 捕获，会抛出节点；BROAD 的 `gather` 也会因此整体失败。
- 没有"检索失败就用 LLM 直答"的节点内降级；那是图路由在"低置信度"时做的事，不是异常处理。

## 六、高置信度生成：`generate_rag_node`（L565–636）

**执行前。** `ranked_chunks`、`original_query`、`messages`、`existing_summary`、`confidence`。

**构建上下文与来源。**

```python
context_parts = []
sources = []
for i, chunk in enumerate(ranked_chunks, 1):
    context_parts.append(f"【参考{i}】\n{chunk['content']}")
    source_name = chunk.get("metadata", {}).get("source_name", "课程文档")
    if source_name not in sources:
        sources.append(source_name)
context_text = "\n\n".join(context_parts)
```

- 每个 chunk 加 `【参考N】` 编号；
- 来源按 `source_name` 去重，缺省"课程文档"；
- 上下文用双换行拼接。

**消息组装。**

```python
llm_messages = [SystemMessage(content=_build_system_content(summary))]
windowed = trim_messages_to_window(messages[:-1], window_size=10)
for msg in windowed:
    if not isinstance(msg, SystemMessage):
        llm_messages.append(msg)
rag_prompt = RAG_ANSWER_PROMPT.format(context=context_text, query=query)
llm_messages.append(HumanMessage(content=rag_prompt))
```

- SystemMessage 含当前时间 + 历史摘要；
- `messages[:-1]` 去掉当前问题，避免和 `{query}` 重复；
- `trim_messages_to_window` 保留最近 10 轮（20 条对话消息），SystemMessage 始终保留（但 State 里通常没有 SystemMessage）；
- 最后一条是 RAG 指令。

**调用与加工。**

```python
llm = get_llm("qa", streaming=True)
response = await llm.ainvoke(llm_messages)
answer_text = _get_message_content(response).strip()

sources_text = "\n".join([f"  • {s}" for s in sources])
final_answer = f"{answer_text}\n\n📚 **参考来源**\n{sources_text}"
```

注意 `streaming=True` 只是创建流式模型实例，这里仍然 `ainvoke` 拿完整结果；真正的流式推送在 API 的 SSE 接口里做。回答末尾的"参考来源"是节点拼的，不是模型生成的。

**执行后。**

```python
return {
    "answer": final_answer,
    "sources": sources,
    "answer_mode": "rag",
    "messages": [AIMessage(content=final_answer)],
    "should_summarize": should_trigger_summary(messages),
    "structured_output": {
        "answer": final_answer,
        "sources": sources,
        "confidence": state.get("confidence", 0),
        "answer_mode": "rag",
    },
}
```

`should_summarize(messages)` 用的是**节点执行前**的 `messages`（还没有本轮 AI 回答）。阈值是 20 条 Human/AI。由于本轮只有 Human 已进 State，第 10 次请求时是"9 个完整轮 + 当前问题 = 19 条"，不触发；第 11 次请求时是"10 个完整轮 + 当前问题 = 21 条"，才触发。所以压缩实际发生在第 11 次请求，而不是刚满 10 轮的那一次。

**异常。** LLM 调用没有 try/except，失败会抛出，`save_memory` 不会执行；本轮回答和摘要都不落库。

## 七、Web 搜索：`web_search_node`（L642–668）

**执行前。** `original_query`；配置项 `settings.web_search_mcp_url`。

```python
if not settings.web_search_mcp_url:
    return {"web_search_results": []}
try:
    results = await call_mcp_tool(
        server_url=settings.web_search_mcp_url,
        tool_name="web_search",
        arguments={"query": state["original_query"], "max_results": 3},
        timeout=10.0,
    )
    return {"web_search_results": results or []}
except Exception as e:
    logger.warning("web_search.failed", error=str(e))
    return {"web_search_results": []}
```

**执行后。** 只写 `web_search_results`，不写 `answer`、不改 `confidence`。

**异常/降级。** 配置缺失、MCP 连接失败、超时、返回 `None` 都转成空列表，节点永远不阻断后续生成。节点自己不检查 `enable_web_search`；是否调用由 `graph.py` 的路由决定。如果被单独调用，即使开关是 False 也会发请求。

## 八、低置信度直答：`generate_direct_node`（L674–745）

**执行前。** `original_query`、`messages`、`existing_summary`、`web_search_results`、`confidence`。

**消息组装。** 与 RAG 类似：SystemMessage（时间/摘要）+ `trim_messages_to_window(messages[:-1], 10)` + 一条 HumanMessage。区别是 HumanMessage 由 `DIRECT_ANSWER_PROMPT.format(query=query)` 加上 `web_context` 组成。

**Web 上下文。**

```python
web_results = state.get("web_search_results") or []
if web_results:
    snippets = "\n".join(
        f"  [{i + 1}] {r.get('title', '')}（{r.get('url', '')}）\n"
        f"      {r.get('snippet', '')[:300]}"
        for i, r in enumerate(web_results)
    )
    web_context = f"\n\n【Web 搜索补充参考】\n{snippets}"
    web_sources = [r.get("url", "") for r in web_results if r.get("url")]
```

- snippet 截 300 字；
- `web_sources` 只收有 `url` 的项；
- 结果结构取决于 MCP 服务的实际返回。

**回答模式与警示。**

```python
if web_sources:
    final_answer = answer_text
    answer_mode = "web_augmented"
else:
    final_answer = (
        f"{answer_text}\n\n"
        f"⚠️ **说明**：以上为 AI 基于通用知识的回答，课程知识库中暂无相关内容。"
        f"建议以教师讲解为准，或联系教师补充相关资料。"
    )
    answer_mode = "llm_direct"
```

**边界：** `web_results` 非空但没有 `url` 时，snippet 已经拼进 Prompt，`web_sources` 却为空，最终标记 `llm_direct` 并追加"知识库暂无内容"的提示。内容和标记不一致，按代码推导成立。

**执行后。** `answer`、`sources=web_sources`、`answer_mode`、`messages += [AIMessage]`、`should_summarize`、`structured_output`。

**异常。** LLM 调用无 try/except；失败抛错，`enqueue_pending` 和 `save_memory` 都不会执行。这会让"低置信度问题入队"也一起丢失。

## 九、通用直答：`generate_general_node`（L751–804）

**执行前。** `original_query`、`messages`、`web_search_results`。

**与另外两个生成节点的三个差异：**

1. 不用 `SYSTEM_PROMPT`/`_build_system_content`，历史摘要不注入；
2. 历史用 `_format_history_for_prompt(messages[-6:])`，**包含当前 HumanMessage**，会和 `{query}` 重复；
3. 只发一条 HumanMessage，没有 SystemMessage。

```python
history_text = _format_history_for_prompt(messages[-6:])
prompt = GENERAL_ANSWER_PROMPT.format(
    query=query, history=history_text,
    current_time=_current_datetime_str(), web_context=web_context,
)
llm = get_llm("qa", streaming=True)
response = await llm.ainvoke([HumanMessage(content=prompt)])
```

**Web 上下文。** 与 DIRECT 类似，但格式是 `【Web 搜索结果】\n...\n\n`，放在 `{web_context}` 占位符处。

**执行后。** `answer_mode = "web_augmented" if web_sources else "general"`；`structured_output.confidence` 固定 `1.0`（不是检索置信度）。

**异常。** LLM 失败直接抛；`save_memory` 不执行。通用问题不写 `knowledge_pending_queue`，因为图里 `generate_general` 直接连 `save_memory`。

## 十、低置信度入队：`enqueue_pending_node`（L810–847）

**执行前。** `tenant_id`、`original_query`、`student_id`、`confidence`。

```python
async with AsyncSessionLocal() as session:
    async with session.begin():
        await session.execute(
            text("""
                INSERT INTO knowledge_pending_queue
                    (id, tenant_id, question, student_id, confidence, status)
                VALUES (:id, :tenant_id, :question, :student_id, :confidence, 'pending')
                ON CONFLICT DO NOTHING
            """),
            {
                "id": str(uuid.uuid4()),
                "tenant_id": state["tenant_id"],
                "question": state["original_query"],
                "student_id": state["student_id"],
                "confidence": state.get("confidence", 0.0),
            },
        )
except Exception as e:
    logger.warning("enqueue_pending.failed", error=str(e))
return {}
```

**执行后。** 返回 `{}`，不改 State；纯副作用。

**关于"幂等"的重要修正。** 注释说 `ON CONFLICT DO NOTHING` 能保证同一问题不重复。但按 `scripts/init_db.sql` 的建表语句（L37–50），`knowledge_pending_queue` 只有主键 `id` 和普通索引，**没有 `question` 或 `(tenant_id, question)` 的唯一约束**。`ON CONFLICT DO NOTHING` 在不指定冲突目标时，只能吞掉已有的唯一/排他约束冲突；没有唯一约束就不会冲突，每次插入都会生成新 UUID，重复问题会重复入队。要让注释成立，需要加唯一索引（例如 `(tenant_id, question)`）或在 SQL 里先查后插。这是按建表脚本推导，实际库若手工加过唯一索引则以实际为准。

**异常。** DB 连接失败、`student_id` 不是合法 UUID、表不存在等都会被吞掉，只记日志；回答已经生成，不影响用户。

**调用时机。** 图里只有 `generate_direct` 连到它，所以低置信度问题（无论有没有 Web 补充）都会入队；高置信度 RAG 和 GENERAL 不会。

## 十一、记忆保存：`save_memory_node`（L853–911）

**执行前。** `messages`、`student_id`、`session_id`、`tenant_id`、`existing_summary`、`should_summarize`。

**第一步：条件摘要压缩。**

```python
if state.get("should_summarize", False):
    try:
        msgs_to_compress = trim_messages_to_window(messages, window_size=10)
        summary = await compress_to_summary(
            messages=msgs_to_compress,
            existing_summary=summary,
        )
    except Exception as e:
        logger.warning("save_memory.compress_failed", error=str(e))
```

- `should_summarize` 由三个生成节点用 `should_trigger_summary(messages)` 计算；
- 压缩只取最近 10 轮，传给 `compress_to_summary` 与旧摘要增量合并；
- LLM 压缩失败被吞掉，继续用旧摘要写库。

**第二步：UPSERT `qa_sessions`。**

```python
INSERT INTO qa_sessions
    (id, tenant_id, student_id, thread_id, summary, summary_version)
VALUES (:id, :tenant_id, :student_id, :thread_id, :summary, 1)
ON CONFLICT (thread_id) DO UPDATE
    SET summary = EXCLUDED.summary,
        summary_version = qa_sessions.summary_version + 1,
        updated_at = NOW()
```

- `thread_id` 在 `init_db.sql` 里有 UNIQUE 约束，所以 `ON CONFLICT (thread_id)` 有效；
- 首次插入 `summary_version=1`，之后每次冲突 +1；
- `summary` 可能是 `None`（没有摘要且本轮没压缩），会把 NULL 写进去。

**一个容易忽略的行为：`summary_version` 每轮都加 1，不管有没有触发压缩。** 因为 UPSERT 无条件执行，`should_summarize=False` 时也会走 `DO UPDATE`，`summary_version = summary_version + 1`。如果这个字段被用来判断"摘要是否更新"，会误判；它实际表示"这条会话记录被写入了多少次"。

**异常。** 压缩和 DB 写入都 try/except，失败只记日志；返回 `{}`，不影响图完成。

**并发。** 两个请求同一 `thread_id` 同时执行：都读到旧摘要，都压缩/写回，后写覆盖先写；`summary_version` 不是乐观锁，没有 `WHERE version = ?` 校验。按代码推导，可能丢一次摘要更新。

## 十二、手测脚本（L914–1346）

`if __name__ == "__main__"` 里定义了 `BASE`（真实 `student_id`、`tenant_id`、`session_id`）和若干 `check_classify` 用例，覆盖：

- "你好" → GENERAL（规则精确匹配）；
- "今天是星期几" → GENERAL（关键词）；
- 专业问题 → PRECISE/VAGUE/BROAD；
- 联网指令 → `enable_web_search=True`。

这些用例会真实访问 DB（读 `qa_sessions`）和 MiniLM 模型，不是纯单元测试；线上不会执行。阅读时不必逐行看断言，重点是它验证了分类节点的哪些分支。

## 面试题

### 题 1 · BROAD 分支的 3 个子 Query 怎么检索、怎么合并？中间任何一步失败会怎样？

**面试官问法。** `query_type=BROAD`，`rewritten_queries=["A","B","C"]`。`retrieve_node` 发起几次检索？每次召回/精排多少条？合并去重用什么键、冲突时保留谁？最终为什么只剩 3 条？如果其中一个子 Query 的 `retrieve()` 抛异常，整个节点会怎样？如果 `rewritten_queries` 是空列表呢？

**口述答案。** 发起 3 次并行检索，每个子 Query `recall_top_k=4`、`rerank_top_k=4`。合并时用 `content[:100]` 当指纹，重复文档保留 `score` 更高的那份，最后按分数降序取 Top-3。如果任一子 Query 抛异常，`asyncio.gather` 默认不捕获异常，整个 `retrieve_node` 失败，图执行中断（由上层 retry/兜底处理），不会退化成单路检索。如果 `rewritten_queries` 为空，条件 `query_type == "BROAD" and state.get("rewritten_queries")` 不成立，走 else 分支，用 `original_query` 单路检索、召回 8，最终仍取 Top-3。

**展开推导。**

1. 条件：`if query_type == "BROAD" and state.get("rewritten_queries"):`。
2. 子 Query 截断到 `MAX_BROAD_QUERIES=3`；`multi_query_rewrite_node` 已经截过一次，这里是防御性再截。
3. `retrieve_one` 用 `loop.run_in_executor(None, lambda: retrieve(...))`，因为 `retrieve` 是同步的（BGE 编码 + Milvus + Reranker）。
4. `asyncio.gather(*[...])` 并行；默认 `return_exceptions=False`，第一个异常会向上抛。
5. 每个 `retrieve` 返回 `(ranked_docs, confidence)`；节点丢掉第二个返回值，不用它。
6. 合并：`seen` 字典 key 是 `doc.content[:100]`；同一 key 只有新分数更高才覆盖。
7. 排序取前 3；转成 `ranked_chunks` 的 `{content, score, metadata}`。
8. 置信度重新取 `ranked_chunks[0]["score"]`，不是各子 Query 的 confidence 平均。

| 场景 | 检索次数 | 召回/子 | 最终条数 | 异常行为 |
|---|---|---|---|---|
| 3 个子 Query 正常 | 3 | 4 | 3 | — |
| 子 Query 有重复文档 | 3 | 4 | 去重后 ≤3 | 保留高分 |
| 某个子 Query 抛错 | 3（并行） | 4 | — | 整个节点失败 |
| `rewritten_queries=[]` | 1 | 8 | 3 | 用原始 Query |
| 全部检索为空 | 3 | 4 | 0 | confidence=0，走低置信度 |

**递进追问。**

**追问 1 · 为什么去重键用 `content[:100]`，不用文档 ID？** `RankedDocument` 的 `metadata` 里可能没有稳定的文档 ID，`content[:100]` 是现成的指纹；代价是两篇开头相同但正文不同的文档会被误判为重复，或者同一文档不同 chunk 前 100 字不同则不会被去重。更稳的做法是用 `document_id + chunk_index`（如果 metadata 里有），当前代码没有。

**追问 2 · 如果想让单个子 Query 失败不影响其他子 Query，怎么改？** 把 `asyncio.gather(..., return_exceptions=True)`，然后遍历结果，跳过异常项，只合并成功的结果；如果全部失败，返回空列表并让 `confidence=0`。这样会改变"任一失败即整节点失败"的语义，需要同步考虑是否要把失败信息写进 State 或日志。

**常见误答。** "BROAD 会召回 3×4=12 条，然后精排 12 条取 3。" 实际每个子 Query 已经精排过（`rerank_top_k=4`），合并后只是按已有分数排序取前 3，没有再跑一次 CrossEncoder。

### 题 2 · 低置信度 + 联网，回答生成后为什么还要入队？入队真的幂等吗？

**面试官问法。** `retrieve` 返回 `confidence=0.4`、`is_high_confidence=False`、`enable_web_search=True`。图会经过哪些节点？`web_search` 返回 3 条结果时，`answer_mode` 是什么？为什么最后还要执行 `enqueue_pending`？`ON CONFLICT DO NOTHING` 能保证同一问题不重复入队吗？如果 `enqueue_pending` 的 DB 写入失败，用户会看到什么？

**口述答案。** 路径是 `retrieve → web_search → generate_direct → enqueue_pending → save_memory`。有 Web 来源时 `answer_mode="web_augmented"`，没有时 `"llm_direct"` 并追加知识库缺失提示。入队与回答模式无关：图里 `generate_direct` 的固定边直接连 `enqueue_pending`，所以只要走了低置信度直答就会入队，目的是把"知识库答不好"的问题沉淀给教师补库。`ON CONFLICT DO NOTHING` 在当前建表脚本下**不能**保证幂等，因为 `knowledge_pending_queue` 没有 `question` 的唯一约束，每次插入都是新 UUID，会重复。DB 写入失败被 try/except 吞掉，用户仍能看到回答，只是队列里没有这条记录。

**展开推导。**

1. `retrieve_node` 写 `is_high_confidence=False`。
2. `_route_by_confidence` 看 `enable_web_search=True`，返回 `low_web`。
3. `web_search_node` 调 MCP，最多 3 条、10 秒超时；失败也返回 `[]`。
4. `_route_after_web_search` 看 `query_type` 不是 GENERAL，返回 `generate_direct`。
5. `generate_direct_node`：
   - 有 `web_sources` → `answer_mode="web_augmented"`，不加警示；
   - 没有 → `answer_mode="llm_direct"`，追加 ⚠️ 说明。
6. 固定边 `generate_direct → enqueue_pending`；节点把 `(tenant_id, question, student_id, confidence, status='pending')` 插入队列。
7. `enqueue_pending` 返回 `{}`，不改 State；固定边继续到 `save_memory`。
8. `save_memory` 写 `qa_sessions`，本轮结束。
9. 如果 `confidence >= 0.75`，路径是 `generate_rag → save_memory`，完全不经过 `enqueue_pending`。

| 条件 | 路径 | answer_mode | 入队 |
|---|---|---|---|
| 低置信 + 联网 + 有 URL | retrieve → web → direct → enqueue | web_augmented | 是 |
| 低置信 + 联网 + 无结果 | 同上 | llm_direct | 是 |
| 低置信 + 不联网 | retrieve → direct → enqueue | llm_direct | 是 |
| 高置信 | retrieve → rag → save_memory | rag | 否 |
| GENERAL | classify → general → save_memory | general/web_augmented | 否 |

**递进追问。**

**追问 1 · 为什么入队不用 `confidence` 做条件，比如只入队 `<0.3` 的？** 当前只要走 `generate_direct` 就入队，`confidence` 只是记录在队列行里，不参与过滤。这样教师能看到所有低置信度问题，包括 0.6 这种"差一点"的；代价是队列噪音大。要按阈值过滤，可以在节点里加 `if state.get("confidence", 0) >= X: return {}`，但这会改变"低置信度定义"（路由用 0.75，入队阈值另设）。

**追问 2 · 如果数据库里手工给 `(tenant_id, question)` 加了唯一索引，`ON CONFLICT DO NOTHING` 会生效吗？** 会；没有冲突目标时，Postgres 会吞掉任何唯一约束冲突，这条 INSERT 变成 no-op。但当前 `init_db.sql` 没有这个索引，所以按仓库代码推导不幂等。部署环境是否加过索引取决于实际库。

**常见误答。** "Web 搜索成功就不算低置信度，不会入队。" 不会；`answer_mode` 和入队是两件事，入队只看走了哪条图路径。

### 题 3 · 历史摘要什么时候读、什么时候写？`summary_version` 能当乐观锁吗？

**面试官问法。** `classify_query_node` 从哪张表、用什么键读摘要？`should_summarize` 在哪个节点计算、阈值是多少？`save_memory_node` 在没有触发压缩时会不会写库？`summary_version` 每轮都会变吗？两个请求并发同一 `thread_id` 会不会互相覆盖？

**口述答案。** `classify_query_node` 用 `build_thread_id(student_id, session_id)` 查 `qa_sessions.summary`，DB 异常静默。`should_summarize` 在三个生成节点里用 `should_trigger_summary(messages)` 计算，阈值 10 轮（20 条 Human/AI）。`save_memory_node` 无条件 UPSERT `qa_sessions`，即使没触发压缩也会写一次，`summary_version` 每次冲突 +1。所以它每轮都变，不能当"摘要更新版本"用。并发同一 `thread_id` 时没有 `WHERE version=?` 校验，后写覆盖先写，可能丢一次摘要更新。

**展开推导。**

1. 读：`classify_query_node` L245–266，`SELECT summary FROM qa_sessions WHERE thread_id = :tid`；没有行 → None；异常 → 日志 + None。
2. 算：`generate_rag` L629、`generate_direct` L738、`generate_general` L797，都调用 `should_trigger_summary(messages)`；`messages` 是节点执行前的列表，不含本轮 AI 回答。
3. 判断：`should_trigger_summary` 统计 Human/AI 条数，`dialogue_count >= threshold * 2`，默认 threshold=10，即 20 条。
4. 压缩：`save_memory` 如果 `should_summarize=True`，`trim_messages_to_window(messages, 10)` 取最近 10 轮，调 `compress_to_summary(messages, existing_summary)`；异常吞掉。
5. 写：无条件 `INSERT ... ON CONFLICT (thread_id) DO UPDATE SET summary=EXCLUDED.summary, summary_version=summary_version+1`。
6. 并发：两个事务都读旧 summary，都压缩，都写；第二个写覆盖第一个，`summary_version` 两次 +1，但没有冲突检测。

| 场景 | 读摘要 | should_summarize | 写库 | version |
|---|---|---|---|---|
| 第 1 轮 | None | False（不足 20 条） | 插入 summary=None | 1 |
| 第 5 次请求 | 上一轮值 | False | 更新同值 | +1 |
| 第 10 次请求（9 完整轮 + 当前问） | 上一轮值 | False（19 条） | 更新同值 | +1 |
| 第 11 次请求（10 完整轮 + 当前问） | 上一轮值 | True（21 条） | 压缩后的新摘要 | +1 |
| 并发两请求 | 都读旧值 | 各自计算 | 后写覆盖 | +2 |

**递进追问。**

**追问 1 · 为什么 `should_summarize` 用节点执行前的 `messages`，而不是追加 AI 回答后的？** 节点返回的 `messages` 是 `[AIMessage]`，由 reducer 在本节点结束后才合并进 State；节点内部拿不到"合并后的完整列表"。所以只能基于执行前的列表判断。效果是：第 10 次请求时只有 19 条（9 完整轮 + 当前问），不触发；第 11 次请求有 21 条，才触发。严格说压缩时机比"刚满 10 轮"晚一次请求。

**追问 2 · `qa_sessions` 的冲突键为什么是 `thread_id`，不是 `(tenant_id, student_id, session_id)`？** `thread_id` 本身就是 `student_{student_id}_session_{session_id}`，且表上有 UNIQUE；用它做冲突键最简单。代价是 `tenant_id` 没有参与唯一性，如果两个租户的 `student_id` 和 `session_id` 完全相同，会共用一行。当前假设 `student_id` 是全局唯一 UUID。

**常见误答。** "只有对话超过 10 轮才会写 `qa_sessions`。" 不是；每轮都会 UPSERT，只是 `summary` 可能不变；`summary_version` 每轮都 +1。
