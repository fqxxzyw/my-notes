## **Multi-Query Retrieval（多查询检索）**

你这套思路把之前聊过的几个知识点全串起来了：query 改写 + 多路召回 + RRF/Reranker 融合 + 异步并发。这是生产级 RAG 的典型架构。

---

## 一、整体架构

```
用户原始 query
    ↓
┌─────────────────────┐
│  LLM 改写 query      │   ← 补全指代、口语转书面、拆解复杂问题
└─────────────────────┘
    ↓                          ↓
原始 query                 改写后 query（甚至多个）
    ↓                          ↓
向量检索/Milvus  ←异步并行→   向量检索/Milvus
    ↓                          ↓
   结果集 A                    结果集 B
    └──────────┬───────────────┘
               ↓
        去重 + RRF 融合
               ↓
        Reranker 精排
               ↓
           Top-K → 送 LLM
```

---

## 二、为什么两路都要保留，而不是只用改写后的？

这是关键设计点。**改写是增益，不是替代**：

| 只走改写 query 的风险                                    | 两路并行的好处                       |
| -------------------------------------------------------- | ------------------------------------ |
| 改写可能"改飞了"——LLM 理解错意图，引入噪声词，把检索带偏 | 原始 query 保底，改写 query 增益     |
| 改写补全的指代可能补错                                   | 两路结果互为补充，召回率提升         |
| LLM 改写本身有失败/超时概率                              | 改写失败降级为单路原始检索，系统更稳 |

> 举例：用户问"它多少钱？"，改写后变成"iPhone 15 多少钱？"。如果改写模型错把"它"理解成"iPad"，单靠改写 query 就全搜偏了；保留原始 query 一路至少能靠历史对话上下文（如果把历史一起向量化）或其他路兜底。

---

## 三、异步并发实现

两路检索互不依赖，天然适合 `asyncio.gather` 并行：

```python
import asyncio

async def retrieve(query: str, top_k: int = 20):
    """单路检索：向量 + 可选 BM25"""
    query_vec = await embedding_model.aembed(query)
    results = await milvus_client.search(
        collection_name="docs",
        data=[query_vec],
        limit=top_k,
    )
    return results

async def multi_query_retrieve(user_query: str):
    # ① 先改写（这一步是串行的，两路都依赖它）
    try:
        rewritten = await asyncio.wait_for(
            llm_rewrite(user_query), 
            timeout=2.0          # 改写最多等2秒
        )
        queries = [user_query, rewritten]
    except asyncio.TimeoutError:
        queries = [user_query]   # 改写超时 → 降级为单路
    
    # ② 两路异步并行检索
    results = await asyncio.gather(
        *[retrieve(q) for q in queries]
    )
    
    # ③ 融合去重
    fused = rrf_fusion(results, k=60)
    
    # ④ Reranker 精排取 Top-K
    final = rerank(user_query, fused, top_k=5)
    return final
```

**耗时对比**：

```
串行：改写(1s) + 检索A(0.2s) + 检索B(0.2s) = 1.4s
并行：改写(1s) + max(检索A, 检索B)(0.2s)   = 1.2s
路数越多，并行收益越大（5路时 1.4s → 1.0s）
```

---

## 四、融合排序：正好用之前讲的 RRF

两路结果的分数量纲一致（都是同一向量库的余弦相似度），可以简单加权；但更稳妥的是 **RRF——只看排名不看分数**：

```python
def rrf_fusion(result_lists, k=60):
    scores = {}
    for results in result_lists:
        for rank, doc in enumerate(results):
            doc_id = doc["id"]
            scores[doc_id] = scores.get(doc_id, 0) + 1 / (k + rank + 1)
    return sorted(scores.items(), key=lambda x: x[1], reverse=True)
```

| 融合方式       | 适用                                                    |
| -------------- | ------------------------------------------------------- |
| RRF            | ✅ 推荐，鲁棒，不怕某路检索分数异常                      |
| WeightedRanker | 可以给原始 query 更高权重（如 0.6）防止改写带偏         |
| Reranker 精排  | 融合后必过一遍，用**原始 query** 做精排（不是改写后的） |

> ⚠️ 注意细节：Reranker 精排时用**用户原始 query**，因为最终回答要对齐的是用户的真实意图，改写后的 query 只是召回工具。

---

## 五、进阶：不止两路

业界常见做法是**一个原始 + N 个改写**，甚至换不同改写策略：

| 策略         | 产出   | 作用                                                         |
| ------------ | ------ | ------------------------------------------------------------ |
| 原始 query   | 1 路   | 保底                                                         |
| 指代消解改写 | 1~2 路 | 补全上下文指代                                               |
| 子问题拆解   | 2~3 路 | 复杂问题拆成多个简单问题                                     |
| HyDE         | 1 路   | 让 LLM 先"编造"一个假设答案，用答案去检索（答案和真实文档在同一语义空间） |

```
query = "RAG和微调哪个好，各自适合什么场景？"

拆解为多路：
  路1: "RAG和微调哪个好，各自适合什么场景？"  (原始)
  路2: "RAG的优点和适用场景"                  (子问题1)
  路3: "微调的优点和适用场景"                  (子问题2)
```

召回率通常比单路提升 10%~30%，代价是多路检索 + 一次改写调用的延迟（并行后可控）。

---

## 六、工程上的坑

| 坑                                             | 对策                                                         |
| ---------------------------------------------- | ------------------------------------------------------------ |
| **改写增加延迟**（多一次 LLM 调用，可能 1~2s） | 改写用小模型/流式；设超时；高频 query 缓存改写结果           |
| **改写失败/超时**                              | 降级为原始 query 单路检索                                    |
| **结果重复**（两路搜到同一文档）               | 按 doc_id 去重后再融合（RRF 天然处理）                       |
| **改写引入敏感/跑题词**                        | 给改写 LLM 加 system prompt 约束："保持原意，只做指代补全和书面化" |
| **成本**（每次问答多一次 LLM 调用）            | 简单 query 跳过改写（如字数<10 且无指代词"它/这/那"）        |
| **异步任务泄漏**                               | `asyncio.gather` 加 `return_exceptions=True`，单路失败不拖垮整体 |

```python
# 带容错的多路并行
results = await asyncio.gather(
    *[retrieve(q) for q in queries],
    return_exceptions=True        # 单路异常返回异常对象，不中断其他路
)
results = [r for r in results if not isinstance(r, Exception)]
if not results:
    raise RetrievalError("所有检索路都失败了")
```

---

## 七、面试话术

> 是的，这就是我们项目里的 **Multi-Query Retrieval** 方案。query 改写后我们不会只用改写后的查询，而是**原始 query 和改写 query 两路并行召回**——因为改写可能引入偏差甚至"改飞"，原始 query 起保底作用，改写 query 起增益作用，两路互补提升召回率。实现上用 `asyncio.gather` 异步并发检索，总耗时约等于改写时间加单路检索时间，而不是简单相加。两路结果先按 doc_id 去重，用 **RRF 融合**——只看排名不看分数，不怕某路分数异常；再用 **Reranker 以原始 query 精排**，因为最终要对齐的是用户真实意图。工程上还要处理几个坑：改写本身有 1~2 秒延迟，所以要设超时、超时降级为单路；高频 query 的改写结果可以缓存；简单 query 可以跳过改写省一次 LLM 调用；gather 加 `return_exceptions` 防止单路失败拖垮整体。更进一步还可以做子问题拆解和 HyDE，一个 query 扩成多路，召回率能再提升不少。