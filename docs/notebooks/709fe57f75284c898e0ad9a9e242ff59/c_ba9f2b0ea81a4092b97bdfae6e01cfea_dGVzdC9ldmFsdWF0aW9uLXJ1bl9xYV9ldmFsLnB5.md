# test/evaluation/run_qa_eval.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_qa_eval.py`，共 283 行。它直接调用 `build_qa_graph()`（不走 HTTP），用 gold 问题集量化两个指标：

1. **Retrieval Recall@K**：Top-K chunk 是否命中 gold 关键词；
2. **Answer Correctness**：LLM-as-Judge 判断回答与标准答案是否语义一致。

前置条件：PostgreSQL + Milvus 已启动；知识库已构建；`gold/qa_gold.json` 已准备；LLM 可用。

## 加载 gold 与学生 UUID（L49–87）

```python
GOLD_FILE = "qa_gold.json"
TOP_K = 3
```

`load_qa_gold` 调 `load_gold`；为空时打印格式示例并 `sys.exit(0)`（**退出码 0**，缺数据不算失败）。
`get_student_uuid` 从 `users` 查 `student01` 的真实 UUID，因为 `qa_sessions.student_id` 是 UUID 类型；查不到 `sys.exit(1)`。

## 直接跑 QA 图（L91–113）

```python
graph = build_qa_graph()
initial_state = {
    "messages": [HumanMessage(content=question)],
    "student_id": student_id,
    "tenant_id": "tenant_default",
    "session_id": session_id,
    "course_id": None,
    "query_type": "PRECISE",
    "enable_web_search": False,
    "web_search_results": [],
}
config = {"configurable": {"thread_id": f"eval_qa_{session_id}"}}
state = await graph.ainvoke(initial_state, config=config)
```

**注意：`query_type="PRECISE"` 不是强制项。** `classify_query_node` 每轮都会重新分类并返回自己的 `query_type`（qa/nodes.py L220–338），不会读取初始值。所以实际走哪条分支由分类器决定，gold 问题最好本身带“课程/项目”等专业信号。

**thread_id。** 每个问题用 `eval_{i}` 作为 session，互不干扰；同一问题重跑会命中同一 thread，可能复用历史（如果上次留下 checkpoint）。

## Recall@K（L117–140）

```python
top_chunks = ranked_chunks[:k]
chunk_texts = []
for chunk in top_chunks:
    text = chunk.get("content") or chunk.get("text") or chunk.get("page_content") or ""
    chunk_texts.append(text.lower())

for kw in gold_keywords:
    kw_lower = kw.lower()
    for text in chunk_texts:
        if kw_lower in text:
            return True
return False
```

**判定口径。** Top-3 中任意一个 chunk 的文本包含 **任意一个** gold 关键词，就算命中。

- 是“任意关键词”（OR），不是“覆盖所有关键词”；
- 是“子串包含”，不是分词/语义匹配；
- 只取前 `TOP_K=3`；
- 中文转小写无影响，英文大小写不敏感。

因此这个 Recall 偏宽松：只要命中一个常见词（如“HNSW”）就可能通过，不能保证答案所需的信息都在。

## LLM Judge（L144–169）

```python
llm = get_llm("qa", temperature=0)
prompt = f"""请判断以下 Agent 回答是否与标准答案语义一致...
请只输出一个词：Correct 或 Incorrect"""
resp = await llm.ainvoke([HM(content=prompt)])
text = resp.content.strip().lower() ...
return "correct" in text
```

**关键 bug。** `"correct" in "incorrect"` 为 `True`，所以模型若按要求输出 `Incorrect`，这里会判成 **正确**。这是一个典型的子串匹配错误，会把错误回答计入正确率。

正确写法应是先归一化再精确比较，例如：

```python
return text.strip().strip(".").lower() == "correct"
```

或更稳地用结构化输出返回 `bool`。

**失败策略。** 调用异常打印 WARN 并返回 `False`；不会重试。

## 主评估循环（L173–271）

```python
state = await run_qa_graph(...)
ranked_chunks = state.get("ranked_chunks", [])
recall_ok = check_recall(ranked_chunks, gold_keywords, k=TOP_K)
...
agent_answer = state.get("answer", "")
if gold_answer and agent_answer:
    correct_ok = await judge_answer(...)
else:
    correct_ok = False
```

**指标来源。**

- `ranked_chunks`：retrieve 节点精排后的 Top-K，每项含 `content/score/metadata`（qa/nodes.py L532–556）；
- `answer`：生成节点的最终文本（RAG 回答还带 `📚 参考来源`）；
- `confidence`、`answer_mode`：用于报告和平均置信度。

**异常处理。** 图运行异常时，该条记录 `recall=False/correct=False/error=...` 并 `continue`；分母仍是全部 gold 题，所以异常会拉低两项指标。

**报告。**

```python
recall_rate = recall_hits / total
correct_rate = correct_hits / total
all_pass = recall_rate >= RECALL_TARGET and correct_rate >= CORRECTNESS_TARGET
```

目标：Recall@3 ≥ 0.90，Correctness ≥ 0.85。未通过时给优化方向（Chunk/Embedding/Hybrid；Prompt/Rerank/Context）。

## Windows 入口（L274–282）

```python
multiprocessing.freeze_support()
main()
```

BGE-M3/DataLoader 在 Windows 下用 spawn 多进程；不加 `freeze_support` 可能子进程重复导入主模块导致报错/递归。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| gold | 文件存在 | JSON 合法 | 问题列表；空则 exit 0 |
| UUID | PG、student01 | 查 users | 真实 UUID；否则 exit 1 |
| 每题 | 图/模型/知识库 | 问题过分类/检索/生成 | state 含 chunks/answer/mode |
| Recall | Top-3 chunk | 任一关键词子串命中 | 命中计数 |
| Correct | gold_answer + agent_answer | LLM 输出含 "correct" | 正确计数（含 Incorrect 误判） |
| 报告 | 计数/总数 | 阈值比较 | 达标/不达标，无退出码 |

## 面试题

### 题 1 · Recall@K 是怎么算的？这个实现有什么偏差？

**面试官问法。** `TOP_K` 是多少？判定命中需要 Top-K 里有哪些条件？是任意关键词还是全部关键词？用子串匹配有什么问题？如果 gold_keywords 里有一个很常见的词，会怎样？这个指标能代表“检索质量”吗？

**口述答案。** K=3；只要 Top-3 任意一个 chunk 的文本包含 gold_keywords 中任意一个词，就算命中。是 OR、子串匹配，不是覆盖全部关键词，也不是语义匹配。常见词会导致“假命中”，把 Recall 抬高；它只能粗略衡量“相关文档有没有被召回”，不能保证信息完整或排序合理。

**展开推导。**

1. `ranked_chunks[:3]` 只取精排后的前 3。
2. `chunk.get("content") or ...` 兼容字段名。
3. 双层循环：任一关键词命中任一 chunk 即返回 True。
4. 没有检查关键词覆盖率、位置、chunk 是否包含答案。
5. gold_keywords 的质量直接决定指标可信度。

| 变体 | 当前 | 更严格 |
|---|---|---|
| 关键词 | 任意一个 | 覆盖比例/全部 |
| 匹配 | 子串 | 分词/语义 |
| 深度 | Top-3 | Recall@K 曲线 |
| 信息完整性 | 不检查 | 答案片段命中 |

**递进追问。**

**追问 1 · 为什么用关键词而不是直接用 gold_answer 做语义匹配？** 关键词便宜、可解释、无需再调模型；但粗糙。可以用“答案片段包含”或 LLM Judge 做更细的召回评估。

**追问 2 · Recall 高但 Correctness 低说明什么？** 检索到了相关文档，但生成没利用好（Prompt/上下文拼接/Rerank 顺序），或者 Judge 误判。要分开看检索与生成。

**常见误答。** “Recall@3 就是前 3 条都相关。” 代码是任意一条命中任意关键词。

### 题 2 · LLM Judge 的 `"correct" in text` 有什么问题？怎么修？

**面试官问法。** `judge_answer` 怎么判断 Correct？模型输出 `Incorrect` 时结果是什么？为什么？这会把指标抬高还是压低？怎么改才可靠？异常时怎么处理？

**口述答案。** 它把模型回复转小写后判断 `"correct" in text`。`"incorrect"` 包含子串 `"correct"`，所以 `Incorrect` 会被判成正确，导致正确率被**抬高**。应做精确匹配（归一化后等于 `correct`）或用结构化输出返回布尔；异常时返回 False 会让指标偏保守。

**展开推导。**

1. `text = resp.content.strip().lower()`。
2. `"correct" in "incorrect"` → True。
3. 模型按要求只输出一个词时，错误答案全部误判。
4. 这会系统性高估 Correctness，可能让不达标变成达标。
5. 异常返回 False 则相反，会低估。

| 模型输出 | 当前 | 正确判定 |
|---|---|---|
| Correct | True | True |
| Incorrect | True（bug） | False |
| correct. | True | True |
| 不确定 | False | 需定义 |

**递进追问。**

**追问 1 · 为什么不让 LLM 直接返回布尔结构化输出？** 更稳：`with_structured_output(JudgeResult)`，字段 `is_correct: bool`，避免文本解析歧义；代价是多一层 Schema 约束/兼容性。

**追问 2 · Judge 本身可靠吗？** 不完全。温度 0 降低波动，但仍有位置/长度/风格偏差。应抽样人工校验、固定 Judge prompt/模型，并报告 Judge 版本。

**常见误答。** “`in` 判断很安全，因为模型只输出两个词。” 两个词里 `Incorrect` 恰好包含 `Correct`，反而不安全。
