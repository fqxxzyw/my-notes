# backend/core/knowledge_base.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/knowledge_base.py`，共 420 行。它负责：

1. BGE-M3 本地嵌入模型单例，一次输出 dense（1024 维）+ sparse（token→weight）双向量；
2. `DocumentChunk` 与 chunk ID 生成；
3. Milvus 的 upsert/delete/过滤表达式；
4. Dense + Sparse 的 Hybrid 检索，用 `WeightedRanker(0.7, 0.3)` 融合。

精排与 `retrieve()` 一体化在 `backend/core/reranker.py`。

## BGE-M3 嵌入单例（L18–119）

```python
class BGEMEmbedder:
    _instance: Optional["BGEMEmbedder"] = None

    def __init__(self, model_path: str):
        from FlagEmbedding import BGEM3FlagModel
        _use_fp16 = False
        self._model = BGEM3FlagModel(
            model_name_or_path=get_abs_path(model_path),
            use_fp16=_use_fp16,
        )

    @classmethod
    def get_instance(cls):
        if cls._instance is None:
            cls._instance = BGEMEmbedder(
                get_settings().bge_m3_model_path)
        return cls._instance

    def encode(self, texts, batch_size=12):
        output = self._model.encode(
            texts,
            batch_size=batch_size,
            max_length=8192,
            return_dense=True,
            return_sparse=True,
            return_colbert_vecs=False,
        )
        dense_vecs = output["dense_vecs"].tolist()
        sparse_vecs = [
            {int(k): float(v) for k, v in d.items()}
            for d in output["lexical_weights"]
        ]
        return dense_vecs, sparse_vecs
```

**为什么双向量。** dense 抓语义相似，sparse 抓专有名词/代码符号的精确匹配；二者在 Milvus 里各走一路，再融合。**为什么转 Python 类型。** `numpy.float32` 不能被 msgpack 序列化（checkpoint State）；`tolist()`/`int/float` 转换避免运行时 `TypeError`。**fp16。** 代码固定 `False`，CPU 上更稳；GPU 可考虑开启。**模型路径。** 必须绝对路径，否则 FlagEmbedding 可能把它当线上模型仓库。

## DocumentChunk 与 chunk ID（L126–163）

```python
@dataclass
class DocumentChunk:
    id: str
    content: str
    embedding: list[float]
    sparse_embedding: dict
    course_id: str
    document_id: str
    source_name: str
    chunk_type: str
    chunk_index: int
    version: str
    tenant_id: str = "tenant_default"
    updated_at: int = field(default_factory=lambda: int(time.time()))

def generate_chunk_id(content, document_id, chunk_index) -> str:
    raw = f"{document_id}_{chunk_index}_{content[:50]}"
    return hashlib.md5(raw.encode()).hexdigest()
```

**ID 稳定性。** `document_id + chunk_index + content[:50]` 做 MD5；同一文档同一位置、内容不变 → ID 不变，重建时 upsert 不会重复插入。内容前 50 字变了 → ID 变，旧 chunk 需要按 document_id 删除。

**字段。** `tenant_id` 用于多租户过滤；`course_id` 用于课程范围；`source_name` 展示来源；`chunk_type` 区分 text/code/table；`version` 便于重建。

## Milvus 客户端与写入（L180–263）

```python
class KnowledgeBaseClient:
    _client: Optional["MilvusClient"] = None
    _loaded: bool = False
    VECTOR_TOP_K = 10
    RERANK_TOP_K = 3
    HIGH_CONFIDENCE_THRESHOLD = 0.75
    ANN_EF = 64

    def __init__(self):
        if KnowledgeBaseClient._client is None:
            settings = get_settings()
            uri = f"http://{settings.milvus_host}:{settings.milvus_port}"
            KnowledgeBaseClient._client = MilvusClient(
                uri=uri, db_name=settings.milvus_db_name)
        if not KnowledgeBaseClient._loaded:
            KnowledgeBaseClient._client.load_collection(COLLECTION_NAME)
            KnowledgeBaseClient._loaded = True

    def upsert_chunks(self, chunks):
        data = [...]
        self._client.upsert(collection_name=COLLECTION_NAME, data=data)
        return len(chunks)

    def delete_document_chunks(self, document_id):
        safe_id = document_id.replace('"', '\\"')
        self._client.delete(
            collection_name=COLLECTION_NAME,
            filter=f'document_id == "{safe_id}"',
        )
```

**单例连接/加载。** `_client` 进程内只建一次；`_loaded` 保证 collection 只 load 一次。**写入。** 行格式 dict，`content[:4096]` 截断；`upsert` 按主键存在则更新、不存在则插入。**删除。** 按 `document_id` 过滤删除，双引号转义防 filter 表达式注入。

## Hybrid 检索（L277–391）

```python
def _hybrid_search(self, query_embedding, query_sparse,
                   top_k, filters=None):
    dense_req = AnnSearchRequest(
        data=[query_embedding],
        anns_field="embedding",
        param={"metric_type": "COSINE", "params": {"ef": self.ANN_EF}},
        limit=top_k,
        expr=filters,
    )
    sparse_req = AnnSearchRequest(
        data=[query_sparse],
        anns_field="sparse_embedding",
        param={"metric_type": "IP"},
        limit=top_k,
        expr=filters,
    )
    results = self._client.hybrid_search(
        collection_name=COLLECTION_NAME,
        reqs=[dense_req, sparse_req],
        ranker=WeightedRanker(0.7, 0.3),
        limit=top_k,
        output_fields=[...],
    )
    ...
    return candidates

@staticmethod
def _build_filter(tenant_id, course_id=None) -> str:
    safe_tenant = tenant_id.replace('"', '\\"')
    expr = f'tenant_id == "{safe_tenant}"'
    if course_id:
        safe_course = course_id.replace('"', '\\"')
        expr += f' and course_id == "{safe_course}"'
    return expr
```

**两路请求。** dense 用 `COSINE`、HNSW `ef=64`；sparse 用 `IP`；两路各取 `top_k`，Milvus 服务端融合。**WeightedRanker(0.7, 0.3)。** 语义权重 0.7，关键词 0.3；这是排序信号，不是概率。**过滤。** `tenant_id` 必带，`course_id` 可选；双引号转义避免表达式注入。**异常。** Milvus 调用异常被捕获，返回 `[]`；上层 `retrieve` 得到空候选，置信度 0。

## 面试题

### 题 1 · 为什么要 Dense + Sparse 两路，不能只用一个？

**面试官问法。** BGE-M3 的 dense 和 sparse 分别擅长什么？只保留 dense 会漏什么？只保留 sparse 会漏什么？`WeightedRanker(0.7, 0.3)` 的权重意味着什么？Milvus 返回的 `score` 是概率吗？

**口述答案。** dense 抓语义相似，能匹配“同义改写”；但对专有名词、团号、代码符号、精确数字不敏感。sparse 抓关键词精确匹配，能补这些；但不理解同义/语序变化。只 dense 会漏精确词，只 sparse 会漏语义改写。0.7/0.3 是语义优先、关键词辅助的取舍；Milvus 的 score 是融合排序信号，不是概率，不能直接和 0.75 比。

**展开推导。**

1. `BGEMEmbedder.encode` 同时输出 dense（1024 维）和 sparse（token→weight）。
2. `_hybrid_search` 构造两个 `AnnSearchRequest`；dense `COSINE`，sparse `IP`。
3. `WeightedRanker(0.7, 0.3)` 在服务端把两路结果加权融合，取 top_k。
4. 融合分只用于排序；真正的置信度来自 `reranker` 的 CrossEncoder Top-1。

| 检索方式 | 擅长 | 盲区 |
|---|---|---|
| Dense | 语义/同义改写 | 专有名词、精确数字 |
| Sparse | 关键词/符号 | 同义/语序变化 |
| Hybrid | 两者互补 | 权重需按数据调 |

**递进追问。**

**追问 1 · 权重怎么调？** 先有评测集（Query→正确 chunk），分别看 dense/sparse/hybrid 的 Recall@K 和最终答案质量；再网格搜索权重。没有评测就调权重是盲调。

**追问 2 · `ef=64` 是什么？** HNSW 搜索时候选集大小；越大精度越高、越慢。64 是精度/速度的平衡点，数据量/召回要求变化时要重测。

**常见误答。** “Milvus 分数 0.9 就是 90% 相关。” 不是，融合分只是排序信号；置信度看精排。

### 题 2 · 为什么 chunk ID 用 MD5，upsert 能保证幂等吗？

**面试官问法。** `generate_chunk_id(content, document_id, chunk_index)` 用 `document_id + chunk_index + content[:50]` 做 MD5。同一文档重建时，ID 会变吗？内容只改第 100 字呢？`upsert_chunks` 是插入还是更新？`delete_document_chunks` 为什么先转义双引号？

**口述答案。** 同一文档、同一位置、前 50 字不变 → ID 不变，`upsert` 会更新同一条，不会重复。只改第 100 字、前 50 字没变 → ID 不变，会覆盖旧内容；前 50 字变了 → ID 变，旧 chunk 不会自动删，需要先按 `document_id` 删除重建。`delete_document_chunks` 转义双引号，防止 `document_id` 里的引号闭合 filter 表达式，造成注入/误删。

**展开推导。**

1. `raw = f"{document_id}_{chunk_index}_{content[:50]}"`，MD5 得到 32 位 hex。
2. `upsert` 按主键：存在更新，不存在插入；同一 ID 不会产生第二条。
3. 内容前 50 字变化 → 新 ID；旧 ID 的记录还在，除非先 `delete_document_chunks(document_id)`。
4. filter 是字符串表达式；不转义时，恶意 `document_id` 可以注入 `or` 条件，删掉别的文档。

| 变化 | ID | upsert 结果 |
|---|---|---|
| 内容不变 | 不变 | 更新同一条 |
| 第 100 字变，前 50 不变 | 不变 | 覆盖内容 |
| 前 50 字变 | 变 | 新增，旧记录残留 |
| 先按 document_id 删除 | — | 幂等重建 |

**递进追问。**

**追问 1 · 为什么只用前 50 字，不用全文？** 全文哈希对长文本计算更贵，且小改动就换 ID；前 50 字是“位置 + 开头”的折中。代价是长文档中间内容变化可能不换 ID，需要版本号/更新时间辅助判断。

**追问 2 · 多租户下删除要带 tenant_id 吗？** 当前 `delete_document_chunks` 只按 `document_id`；如果 document_id 全局唯一，够用；如果不同租户可能重复，应该同时带 `tenant_id` 过滤，避免误删。

**常见误答。** “upsert 会自动删除旧 ID 的记录。” 不会；ID 变了就是新记录，旧记录要显式按 document_id 删除。
