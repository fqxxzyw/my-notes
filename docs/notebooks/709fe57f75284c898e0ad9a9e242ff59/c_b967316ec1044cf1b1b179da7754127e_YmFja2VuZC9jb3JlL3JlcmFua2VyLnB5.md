# backend/core/reranker.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/reranker.py`，共 233 行。它提供：

1. `BGEReranker`：BGE-Reranker CrossEncoder 单例，对候选文档做精排，返回 Top-K 和 Top-1 置信度；
2. `retrieve()`：把“BGE-M3 编码 → Milvus Hybrid 召回 → Reranker 精排”串成一条同步 Pipeline，供 QA/MCP 复用。

## RankedDocument 与模型加载（L13–81）

```python
RERANK_MAX_INPUT_CHARS = 1200

@dataclass
class RankedDocument:
    content: str
    score: float
    original_index: int
    metadata: dict

class BGEReranker:
    _instance: Optional["BGEReranker"] = None

    def __init__(self):
        model_path = get_abs_path(get_settings().reranker_model_path)
        device = "cuda" if torch.cuda.is_available() else "cpu"
        self._model = CrossEncoder(
            model_path, device=device, max_length=512,
            automodel_args={"low_cpu_mem_usage": False},
        )

    @classmethod
    def get_instance(cls):
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance
```

**CrossEncoder。** 对 `(query, document)` 成对打分，输出经过 Sigmoid 的 [0,1] 相关性概率；比双塔向量更准但更慢，所以只对少量候选做。`max_length=512` 是模型上限；输入在 `rerank_with_confidence` 里截到 1200 字符，留安全余量。`low_cpu_mem_usage=False` 强制在 CPU 上分配真实权重，避开 meta device。

## 精排 rerank_with_confidence（L84–148）

```python
def rerank_with_confidence(self, query, documents, top_k=3):
    if not documents:
        return [], 0.0

    pairs = [
        (query, (doc.get("content") or "")[:RERANK_MAX_INPUT_CHARS])
        for doc in documents
    ]
    scores = self._model.predict(pairs).tolist()

    ranked = sorted(
        [
            RankedDocument(
                content=documents[i].get("content", ""),
                score=scores[i],
                original_index=i,
                metadata=documents[i].get("metadata", {}),
            )
            for i in range(len(documents))
        ],
        key=lambda x: x.score,
        reverse=True,
    )
    top_results = ranked[:top_k]
    confidence = top_results[0].score if top_results else 0.0
    return top_results, confidence
```

**输入截断。** 每篇文档只取前 1200 字符；超过 512 token 会被模型截断，截断可能丢后半段信息，长文档要提前分块。**排序。** 按 CrossEncoder 分数降序，取 Top-K；`confidence` 是 Top-1 分数，不是平均/加权。**空候选。** 直接返回 `([], 0.0)`，上层走低置信度分支。

## retrieve 一体化（L151–212）

```python
def retrieve(query, tenant_id, course_id=None,
             recall_top_k=10, rerank_top_k=3):
    from backend.core.knowledge_base import BGEMEmbedder, KnowledgeBaseClient

    embedder = BGEMEmbedder.get_instance()
    dense_vec, sparse_vec = embedder.encode_query(query)

    kb = KnowledgeBaseClient()
    filters = kb._build_filter(tenant_id, course_id)
    documents = kb._hybrid_search(
        query_embedding=dense_vec,
        query_sparse=sparse_vec,
        top_k=recall_top_k,
        filters=filters,
    )
    if not documents:
        logger.info("retrieve.empty", query_preview=query[:50])
        return [], 0.0

    reranker = BGEReranker.get_instance()
    return reranker.rerank_with_confidence(
        query, documents, top_k=rerank_top_k)
```

**延迟导入。** `knowledge_base` 在函数内 import，避免循环依赖，也把重量级模型加载推迟到首次调用。**同步函数。** BGE-M3/CrossEncoder/Milvus 都是同步阻塞；QA 节点用 `run_in_executor` 把它挪到线程池，MCP 工具也这么干。**异常边界。** Milvus 异常在 `_hybrid_search` 内部被捕获返回 `[]`；Reranker 异常没有捕获，会向上冒泡到调用方/重试。

## 面试题

### 题 1 · 为什么召回 Top-10 后还要精排 Top-3？置信度取哪个？

**面试官问法。** `retrieve` 先用 Milvus 召回 10 条，再交给 Reranker 取 3 条。为什么不直接取 Milvus 的 Top-3？Reranker 的 score 是什么？`confidence` 取 Top-1 还是平均？如果 Milvus 返回 0 条，`retrieve` 返回什么？

**口述答案。** Milvus 的向量/关键词召回追求“别漏”，Top-10 是候选池；Reranker 用 CrossEncoder 对 `(query, doc)` 逐对打分，排序更准，所以取 Top-3 给 LLM。Reranker 的 score 是 [0,1] 相关性概率；`confidence` 取 Top-1，不是平均。Milvus 0 条 → `retrieve` 返回 `([], 0.0)`，QA 走低置信度分支。

**展开推导。**

1. `BGEMEmbedder.encode_query` 输出 dense/sparse；`_hybrid_search` 召回 `recall_top_k=10`。
2. `retrieve` 把候选交给 `rerank_with_confidence`；CrossEncoder 预测每对分数。
3. 按分数降序取 `rerank_top_k=3`；`confidence = top_results[0].score`。
4. 空候选直接 `([],0.0)`；Milvus 异常在 `_hybrid_search` 里被捕获成空。
5. QA `retrieve_node` 用 `confidence >= 0.75` 判高置信度。

| 阶段 | 数量 | 目标 |
|---|---|---|
| Milvus Hybrid | 10 | 高召回 |
| Reranker | 3 | 高精度排序 |
| LLM 上下文 | 3 | 控制 token |

**递进追问。**

**追问 1 · 为什么 confidence 不取平均？** 平均会被低分候选拉低；QA 只关心“有没有一篇足够相关”，Top-1 更能代表“知识库能不能回答”。如果业务需要覆盖度，可以另算平均/覆盖率。

**追问 2 · Top-1 0.74 和 0.76 差别很大吗？** 阈值是业务线，0.75 附近本身有噪声；可以用校准/多阈值策略，或对低置信度走联网/澄清，而不是把 0.75 当绝对真值。

**常见误答。** “Reranker 分数是 Milvus 分数的归一化。” 不是，CrossEncoder 独立打分；两者来源不同。

### 题 2 · 精排为什么放在线程池？截断 1200 字符会有什么影响？

**面试官问法。** `retrieve()` 是同步函数，QA 节点为什么要用 `run_in_executor`？如果直接在 `async def` 里调用会怎样？`RERANK_MAX_INPUT_CHARS=1200`、`max_length=512`，长文档会怎样？空文档/空候选怎么处理？

**口述答案。** BGE-M3 编码、CrossEncoder 推理、Milvus 查询都是同步阻塞；直接在事件循环线程里跑会卡住其他请求。`run_in_executor` 把它们挪到工作线程。长文档只取前 1200 字符，超过模型 512 token 会被截断，可能丢后半段关键信息；长文档应提前分块，而不是靠截断。空候选返回 `([],0.0)`；空 content 会变成空串参与打分，通常分很低。

**展开推导。**

1. `retrieve` 内部同步调用 `encode_query`、`_hybrid_search`、`rerank_with_confidence`；没有 `await`。
2. QA `retrieve_node` 用 `loop.run_in_executor(None, lambda: retrieve(...))`；事件循环在等待 Future 时可以调度别的协程。
3. `RERANK_MAX_INPUT_CHARS=1200` 是字符级截断；`max_length=512` 是 token 级上限，二者不是严格对应，1200 字符是经验安全值。
4. 空候选直接短路；空 content 在 pairs 里是 `""`，CrossEncoder 仍会打分，通常很低。

| 场景 | 行为 |
|---|---|
| 直接同步调用 | 阻塞事件循环 |
| `run_in_executor` | 线程池执行，循环可调度 |
| 长文档 >1200 字符 | 截断，可能丢信息 |
| 空候选 | `([],0.0)` |

**递进追问。**

**追问 1 · 线程池会无限并发吗？** 默认线程池有上限；大量 `run_in_executor` 会排队，甚至占满线程。要控制并发/超时，或把重模型放到独立服务。

**追问 2 · 为什么不在 `retrieve` 里改成 async？** 底层模型/Milvus 客户端是同步的；包成 async 只是把阻塞藏起来，仍会卡循环。要么用原生异步客户端，要么显式线程池/进程池。

**常见误答。** “`async def retrieve` 就不会阻塞。” 只有真正 await 非阻塞 I/O 才不阻塞；同步模型推理包成 async 仍然卡。
