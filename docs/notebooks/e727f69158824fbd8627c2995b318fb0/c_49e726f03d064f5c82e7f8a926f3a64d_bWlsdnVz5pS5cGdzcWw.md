下面给一套**可落地的 pgvector 替代 Milvus 方案**，按“表结构 → 入库 → 粗排（稠密+稀疏+RRF）→ 精排 → 端到端调用 → 迁移与调优”展开。

------

# 一、总体架构

```
文档解析 → 切块 → BGE-M3 编码
                    ├── dense 1024 维  → vector(1024)
                    └── sparse 词权重  → sparsevec
                              ↓
                     PostgreSQL (pgvector)
                              ↓
查询 → BGE-M3 编码 → 稠密 TopN + 稀疏 TopN
                              ↓
                      RRF 加权融合（粗排）
                              ↓
                  BGE-reranker-v2-m3 精排
                              ↓
                          TopK 返回
```

关键设计：

- **稠密和稀疏都存 PostgreSQL**，不再依赖 Milvus；
- **粗排用 RRF 融合**，避免余弦分数和内积分数不可比；
- **精排用 Cross-Encoder**，只对粗排 Top 30 左右打分，控制延迟。

------

# 二、表结构

```
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE kb_chunks (
    id           BIGSERIAL PRIMARY KEY,
    tenant_id    VARCHAR(64)  NOT NULL DEFAULT 'tenant_default',
    collection   VARCHAR(64)  NOT NULL DEFAULT 'knowledge_base',
    doc_id       TEXT         NOT NULL,
    chunk_index  INTEGER      NOT NULL,
    content      TEXT         NOT NULL,
    metadata     JSONB        NOT NULL DEFAULT '{}',

    dense        VECTOR(1024) NOT NULL,
    sparse       SPARSEVEC(250002),        -- BGE-M3 词表维度

    content_tsv  TSVECTOR GENERATED ALWAYS AS
                 (to_tsvector('simple', content)) STORED,

    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

    UNIQUE (tenant_id, collection, doc_id, chunk_index)
);

-- 稠密向量索引
CREATE INDEX idx_kb_dense_hnsw
ON kb_chunks USING hnsw (dense vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

-- 稀疏向量索引
CREATE INDEX idx_kb_sparse_hnsw
ON kb_chunks USING hnsw (sparse sparsevec_ip_ops)
WITH (m = 16, ef_construction = 64);

-- 关键词通道（可选，中文需 zhparser/pg_jieba）
CREATE INDEX idx_kb_tsv ON kb_chunks USING gin (content_tsv);

-- 业务过滤
CREATE INDEX idx_kb_tenant ON kb_chunks (tenant_id, collection, doc_id);
```

几点说明：

- `SPARSEVEC(250002)` 对应 BGE-M3 tokenizer 词表大小，**索引要求非零元素不超过 1000**，所以入库时截断 Top 512。
- 如果 pgvector 低于 0.7，没有 `sparsevec`，可退化为 `sparse JSONB` + 应用层点积，或者用 `tsvector` 当稀疏通道。
- 多租户数据量大时，可以按 `tenant_id` 做分区，或为每个租户建部分索引。

------

# 三、入库：BGE-M3 稠密 + 稀疏

## 1. 编码

```
import numpy as np
from FlagEmbedding import BGEM3FlagModel

model = BGEM3FlagModel("models/embedding/bge-m3", use_fp16=True)
SPARSE_DIM = model.tokenizer.vocab_size   # 约 250002
SPARSE_TOP_K = 512

def encode_texts(texts: list[str]) -> list[dict]:
    out = model.encode(
        texts,
        batch_size=16,
        max_length=8192,
        return_dense=True,
        return_sparse=True,
        return_colbert_vecs=False,
    )

    results = []
    for i, text in enumerate(texts):
        dense = np.asarray(out["dense_vecs"][i], dtype=np.float32)
        dense = dense / (np.linalg.norm(dense) + 1e-12)     # 归一化

        weights = out["lexical_weights"][i]                 # {token_id: weight}
        results.append({
            "content": text,
            "dense": dense.tolist(),
            "sparse": weights,
        })
    return results
```

## 2. 转成 PostgreSQL 字面量

```
def vec_literal(vec: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in vec) + "]"

def sparsevec_literal(weights: dict[str, float], dim: int,
                      top_k: int = SPARSE_TOP_K) -> str:
    # 取权重最大的 top_k，再按索引升序排列
    items = sorted(weights.items(), key=lambda kv: -kv[1])[:top_k]
    items = sorted(((int(k) + 1, float(v)) for k, v in items))  # 1-based
    body = ",".join(f"{idx}:{w:.6f}" for idx, w in items)
    return f"{{{body}}}/{dim}"
```

> sparsevec 的索引是 1-based，BGE-M3 的 token id 是 0-based，所以统一 `+1`。

## 3. 批量写入

```
import asyncpg

INSERT_SQL = """
INSERT INTO kb_chunks
    (tenant_id, collection, doc_id, chunk_index, content, metadata, dense, sparse)
VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::vector, $8::sparsevec)
ON CONFLICT (tenant_id, collection, doc_id, chunk_index)
DO UPDATE SET
    content    = EXCLUDED.content,
    metadata   = EXCLUDED.metadata,
    dense      = EXCLUDED.dense,
    sparse     = EXCLUDED.sparse,
    updated_at = now();
"""

async def upsert_chunks(conn, tenant_id, collection, doc_id, chunks):
    rows = []
    for idx, ch in enumerate(chunks):
        rows.append((
            tenant_id,
            collection,
            doc_id,
            idx,
            ch["content"],
            "{}",
            vec_literal(ch["dense"]),
            sparsevec_literal(ch["sparse"], SPARSE_DIM),
        ))

    async with conn.transaction():
        await conn.executemany(INSERT_SQL, rows)
```

大批量导入建议用 `COPY`，或者每 500 条一批，避免单事务过大。

------

# 四、粗排：稠密 + 稀疏 + RRF

## 1. 查询编码

```
def encode_query(query: str) -> tuple[str, str]:
    item = encode_texts([query])[0]
    return vec_literal(item["dense"]), sparsevec_literal(item["sparse"], SPARSE_DIM)
```

## 2. RRF 融合 SQL

```
WITH dense_hits AS (
    SELECT id,
           ROW_NUMBER() OVER (ORDER BY dense <=> $1::vector) AS rank_d
    FROM kb_chunks
    WHERE tenant_id = $3 AND collection = $4
    ORDER BY dense <=> $1::vector
    LIMIT $5
),
sparse_hits AS (
    SELECT id,
           ROW_NUMBER() OVER (ORDER BY sparse <#> $2::sparsevec) AS rank_s
    FROM kb_chunks
    WHERE tenant_id = $3 AND collection = $4
    ORDER BY sparse <#> $2::sparsevec
    LIMIT $5
),
fused AS (
    SELECT
        COALESCE(d.id, s.id) AS id,
        COALESCE($6::float / ($8::int + d.rank_d), 0)
      + COALESCE($7::float / ($8::int + s.rank_s), 0) AS rrf_score
    FROM dense_hits d
    FULL OUTER JOIN sparse_hits s ON d.id = s.id
)
SELECT c.id, c.doc_id, c.chunk_index, c.content, c.metadata, f.rrf_score
FROM fused f
JOIN kb_chunks c ON c.id = f.id
ORDER BY f.rrf_score DESC
LIMIT $9;
```

参数含义：

| 参数 | 含义                    |
| ---- | ----------------------- |
| `$1` | 查询稠密向量            |
| `$2` | 查询稀疏向量            |
| `$3` | tenant_id               |
| `$4` | collection              |
| `$5` | 每路粗排 TopN，建议 100 |
| `$6` | 稠密权重                |
| `$7` | 稀疏权重                |
| `$8` | RRF 常数 k，建议 60     |
| `$9` | 返回候选数，建议 30     |

## 3. 为什么用 RRF，而不是直接加权求和

- 余弦距离范围小，稀疏内积范围大，**直接相加会被稀疏通道主导**；
- RRF 只看排名，天然消除量纲差异；
- 权重 `$6/$7` 控制两路话语权。

如果面试官要求“加权融合”，可以补充另一种写法：先 min-max 归一化再加权。

```
WITH scored AS (
    SELECT id,
           1 - (dense <=> $1::vector) AS dense_sim,
           sparse <#> $2::sparsevec AS sparse_sim
    FROM kb_chunks
    WHERE tenant_id = $3 AND collection = $4
)
SELECT id,
       $5 * (dense_sim - MIN(dense_sim) OVER())
             / NULLIF(MAX(dense_sim) OVER() - MIN(dense_sim) OVER(), 0)
     + $6 * (sparse_sim - MIN(sparse_sim) OVER())
             / NULLIF(MAX(sparse_sim) OVER() - MIN(sparse_sim) OVER(), 0)
       AS fused_score
FROM scored
ORDER BY fused_score DESC
LIMIT $7;
```

但这条 SQL 会先扫描全表，**只适合小数据量或离线调参**；线上粗排还是用 RRF 的两路 TopN + 融合。

## 4. 索引参数

```
SET LOCAL hnsw.ef_search = 100;          -- 稠密召回
SET LOCAL hnsw.iterative_scan = relaxed_order;  -- 带过滤时避免召回不足
```

------

# 五、精排：BGE-reranker-v2-m3

```
from FlagEmbedding import FlagReranker

reranker = FlagReranker(
    "models/reranker/bge-reranker-v2-m3",
    use_fp16=True,
)

def rerank(query: str, candidates: list[dict], top_k: int = 5) -> list[dict]:
    if not candidates:
        return []

    pairs = [[query, c["content"]] for c in candidates]
    scores = reranker.compute_score(pairs, normalize=True)

    for c, s in zip(candidates, scores):
        c["rerank_score"] = float(s)

    return sorted(candidates, key=lambda x: -x["rerank_score"])[:top_k]
```

建议：

- 粗排取 **30 条**送精排，太多会让 Cross-Encoder 成为瓶颈；
- 生产环境不要把 reranker 放在 FastAPI 主进程里，用 **TEI（Text Embeddings Inference）** 或独立推理服务；
- GPU 上 30 对文本通常几十到一百多毫秒，CPU 上会明显变慢；
- 精排分数可以再和 RRF 分数做加权，但一般直接以精排为准。

------

# 六、端到端调用

```
async def retrieve(
    conn,
    query: str,
    tenant_id: str = "tenant_default",
    collection: str = "knowledge_base",
) -> list[dict]:
    dense_q, sparse_q = encode_query(query)

    candidates = await conn.fetch(
        COARSE_SQL,
        dense_q, sparse_q,
        tenant_id, collection,
        100,      # 每路 TopN
        1.0,      # 稠密权重
        1.0,      # 稀疏权重
        60,       # RRF k
        30,       # 送精排数量
    )

    candidates = [dict(r) for r in candidates]
    return rerank(query, candidates, top_k=5)
```

如果还要接入原来的 RAG 链路，只需把原先的 Milvus `search()` 替换成上面的 `retrieve()`，后面的 Prompt 拼装、LLM 调用不变。

------

# 七、从 Milvus 迁移的步骤

1. **建表与索引**：执行上面的 DDL，确认 `vector`、`sparsevec` 扩展可用。
2. **导出存量数据**：从 Milvus 读出 `id/content/metadata/dense`。
3. **补齐稀疏向量**：如果 Milvus 没存 sparse，用 BGE-M3 对 content 重新编码。
4. **批量入库**：按 `doc_id` 分批，500 条一个事务。
5. **双写观察**：新文档同时写 Milvus 和 PostgreSQL。
6. **影子对比**：同一批查询分别走两套，比较 Recall@K、nDCG、P95 延迟。
7. **切换读流量**：先 10% → 50% → 100%，Milvus 保持只读可回滚。
8. **下线 Milvus**：确认无流量后停服务、清理资源。

验收指标建议：

- **Recall@20**：pgvector 相对 Milvus 不低于 95%；
- **P95 延迟**：粗排 + 精排控制在目标内；
- **数据一致性**：chunk 数、doc 数、抽样内容一致。

------

# 八、参数与调优建议

| 参数                | 建议值     | 说明             |
| ------------------- | ---------- | ---------------- |
| `chunk_size`        | 400~600 字 | 中文课程文档     |
| `overlap`           | 50~80 字   | 避免语义截断     |
| `dense_top_n`       | 100        | 粗排召回         |
| `sparse_top_n`      | 100        | 粗排召回         |
| `rrf_k`             | 60         | 经典取值         |
| `dense_weight`      | 1.0        | 可离线网格搜索   |
| `sparse_weight`     | 0.8~1.2    | 专有名词多则调高 |
| `rerank_candidates` | 30         | 延迟与效果平衡   |
| `final_top_k`       | 3~5        | 喂给 LLM         |
| `hnsw.ef_search`    | 80~120     | 越大召回越高     |
| `hnsw.m`            | 16~32      | 内存换召回       |

调参方法：

1. 准备 50~100 条“问题 + 正确 chunk”的评测集；
2. 固定精排，网格搜索 `dense_weight / sparse_weight / rrf_k`；
3. 指标看 Recall@20 和 nDCG@10；
4. 再固定粗排参数，评估精排 TopK 的收益和延迟。

------

# 九、这套方案的风险点

1. **稀疏索引限制**：`sparsevec` 索引要求非零元素 ≤1000，必须截断 Top 512。
2. **中文全文检索**：`to_tsvector('simple', ...)` 对中文分词效果差，关键词通道建议装 `zhparser` 或 `pg_jieba`。
3. **HNSW 过滤召回不足**：带 `WHERE` 时开启 `hnsw.iterative_scan`，或建部分索引。
4. **精排是延迟大头**：务必独立服务化，并限制候选数。
5. **索引构建内存**：百万级数据建 HNSW 前把 `maintenance_work_mem` 调到 2GB 以上。
6. **checkpoint 与向量表分开**：LangGraph 检查点不要和知识库表混在一起。

------

**一句话总结：**

> **用 vector(1024) 存稠密、sparsevec 存 BGE-M3 稀疏权重，两路 HNSW 各取 Top100，用带权 RRF 融合成粗排 Top30，再交给 BGE-reranker-v2-m3 精排出 Top5。** 这样就把 Milvus 的“稠密+稀疏+重排”链路完整搬进了 PostgreSQL。

