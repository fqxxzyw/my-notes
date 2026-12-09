pgvector 是 PostgreSQL 的向量扩展：**把 embedding 存成 vector 类型，用距离操作符排序，再用 HNSW/IVFFlat 索引加速**。下面从建表到检索完整走一遍。

------

# 一、安装与建表

```
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE knowledge_chunks (
    id         BIGSERIAL PRIMARY KEY,
    doc_id     TEXT NOT NULL,
    content    TEXT NOT NULL,
    embedding  VECTOR(1024)          -- 维度必须和模型一致
);
```

说明：

- `VECTOR(n)` 是稠密向量，`n` 必须固定。BGE-M3 的 dense 向量是 1024 维，所以写 `VECTOR(1024)`。
- pgvector 还支持： 
    - `HALFVEC(n)`：半精度，省一半空间；
    - `SPARSEVEC(n)`：稀疏向量，适合 BM25/SPLADE；
    - `BIT(n)`：二值向量。
- `VECTOR` 列可以存到 16000 维，但**建索引一般限制在 2000 维以内**（`halfvec` 可到 4000 维）。超过就要降维或换方案。

------

# 二、写入向量

```
INSERT INTO knowledge_chunks (doc_id, content, embedding)
VALUES (
    'doc_001',
    'FastAPI 是一个异步 Web 框架',
    '[0.0123, -0.0456, 0.0789, ...]'   -- 1024 个数
);
```

Python 里通常这样写：

```
import asyncpg
from pgvector.asyncpg import register_vector

conn = await asyncpg.connect(DB_URL)
await register_vector(conn)      # 注册 vector 类型的编解码

await conn.execute(
    "INSERT INTO knowledge_chunks (doc_id, content, embedding) VALUES ($1, $2, $3)",
    "doc_001",
    "FastAPI 是一个异步 Web 框架",
    embedding,                   # list[float]，1024 维
)
```

SQLAlchemy 写法：

```
from pgvector.sqlalchemy import Vector
from sqlalchemy.orm import Mapped, mapped_column

class KnowledgeChunk(Base):
    __tablename__ = "knowledge_chunks"
    id: Mapped[int] = mapped_column(primary_key=True)
    content: Mapped[str]
    embedding: Mapped[list[float]] = mapped_column(Vector(1024))
```

------

# 三、距离操作符

pgvector 用操作符表达“距离”，`ORDER BY 距离 LIMIT k` 就是最近邻检索：

| 操作符 | 含义                        | 适用                     |
| ------ | --------------------------- | ------------------------ |
| `<->`  | L2 欧氏距离                 | 图像、未归一化向量       |
| `<=>`  | 余弦距离 = `1 - 余弦相似度` | 文本 embedding，最常用   |
| `<#>`  | 负内积                      | 已归一化向量，等价于余弦 |
| `<+>`  | L1 曼哈顿距离               | 特定场景                 |
| `<~>`  | Hamming 距离                | `BIT` 类型               |

文本检索一般用余弦：

```
SELECT id, content, embedding <=> '[...查询向量...]' AS distance
FROM knowledge_chunks
ORDER BY embedding <=> '[...查询向量...]'
LIMIT 5;
```

注意：

- `<=>` 返回的是**距离，越小越相似**；相似度 = `1 - distance`。
- 如果向量已归一化，`<#>` 更快，但结果要取负号。

------

# 四、建索引：HNSW vs IVFFlat

不建索引也能查，但那是全表扫描，数据量大就慢。两种主流索引：

## 1. HNSW（推荐，查询快）

```
CREATE INDEX idx_chunks_embedding_hnsw
ON knowledge_chunks
USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);
```

- `m`：每个节点的连接数，越大越准、越占内存，常用 16~32；
- `ef_construction`：建索引时的候选集，越大越准、建得越慢，常用 64~200；
- 查询时调 `ef_search` 控制召回与延迟：

```
SET hnsw.ef_search = 100;   -- 默认 40，越大召回越高
```

## 2. IVFFlat（建得快，省内存）

```
CREATE INDEX idx_chunks_embedding_ivf
ON knowledge_chunks
USING ivfflat (embedding vector_cosine_ops)
WITH (lists = 100);

SET ivfflat.probes = 10;
```

- `lists` 一般取 `行数 / 1000`（百万行以内）或 `sqrt(行数)`（百万以上）；
- **必须先有数据再建索引**，否则聚类中心不准；
- 查询时 `probes` 越大越准、越慢。

## 3. 操作符类要和距离保持一致

| 距离 | 操作符类            |
| ---- | ------------------- |
| L2   | `vector_l2_ops`     |
| 余弦 | `vector_cosine_ops` |
| 内积 | `vector_ip_ops`     |

**建索引用的操作符类和查询用的操作符不一致，索引就不会被使用。** 这是最常见的坑。

------

# 五、带业务过滤的检索

```
SELECT id, content, embedding <=> $1 AS distance
FROM knowledge_chunks
WHERE doc_id = ANY($2)
ORDER BY embedding <=> $1
LIMIT 5;
```

这里有两个注意点：

1. **过滤条件多时，HNSW 可能先取候选再过滤，导致返回不足 LIMIT 条**。pgvector 0.8 支持迭代扫描：

```
SET hnsw.iterative_scan = relaxed_order;
SET hnsw.max_scan_tuples = 20000;
```

1. 如果过滤维度固定，可以建**部分索引**：

```
CREATE INDEX idx_chunks_tenant_hnsw
ON knowledge_chunks USING hnsw (embedding vector_cosine_ops)
WHERE tenant_id = 'tenant_default';
```

------

# 六、混合检索（向量 + 关键词）

纯向量检索对专有名词、编号不敏感，生产上常做混合检索：

```
WITH vector_hits AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> $1) AS rnk
    FROM knowledge_chunks
    ORDER BY embedding <=> $1
    LIMIT 20
),
keyword_hits AS (
    SELECT id, ROW_NUMBER() OVER (
        ORDER BY ts_rank_cd(to_tsvector('simple', content), plainto_tsquery('simple', $2)) DESC
    ) AS rnk
    FROM knowledge_chunks
    WHERE to_tsvector('simple', content) @@ plainto_tsquery('simple', $2)
    LIMIT 20
)
SELECT id, SUM(1.0 / (60 + rnk)) AS score
FROM (
    SELECT * FROM vector_hits
    UNION ALL
    SELECT * FROM keyword_hits
) t
GROUP BY id
ORDER BY score DESC
LIMIT 10;
```

这就是 RRF（倒数排名融合），不依赖两路分数可比。

中文分词注意：PostgreSQL 自带分词对中文效果一般，生产常用 `zhparser` 或 `pg_jieba` 扩展，或者继续用 Milvus + 外部 BM25。

------

# 七、性能与运维要点

- **维度越高越慢**：1024 维比 768 维占空间更大，索引构建也更慢。
- **建 HNSW 索引时调大内存**：

```
SET maintenance_work_mem = '2GB';
```

- **定期 ANALYZE**，否则优化器可能选错计划。
- **大量更新删除后索引会膨胀**，需要 `VACUUM`，必要时 `REINDEX`。
- **先用 EXPLAIN ANALYZE 确认走了索引**，而不是 Seq Scan。
- **精确检索用于验证**：临时 `SET enable_indexscan = off;` 对比近似索引的召回。

------

# 八、pgvector 和 Milvus 怎么选

| 维度       | pgvector                              | Milvus                     |
| ---------- | ------------------------------------- | -------------------------- |
| 部署       | 和业务库同一个 PostgreSQL，零新增组件 | 独立服务，需额外运维       |
| 数据量     | 百万级很舒服，千万级要调优            | 亿级更成熟                 |
| 事务一致性 | 和业务数据同库，天然一致              | 最终一致，需自己对齐       |
| 过滤       | SQL `WHERE`，表达能力强               | 标量过滤也支持，但语法独立 |
| 混合检索   | 可与全文、JSONB 一起查                | 需组合外部能力             |
| 运维成本   | 低                                    | 高                         |

**结论：**

- 数据量不大、想少一个组件、需要和业务表强一致 → pgvector。
- 向量规模大、要高吞吐、需要专门的向量平台能力 → Milvus。

------

# 九、结合你的项目

你现在是 **PostgreSQL 存业务数据 + Milvus 存向量**，这套分工是合理的：

- 试卷、简历、面试报告用 PG 的 JSONB 和关系表；
- 知识库向量放 Milvus，用 BGE-M3 生成 1024 维向量；
- 检索走 Milvus，业务查询走 PG。

如果以后想简化架构，可以把知识库向量迁到 pgvector：

```
CREATE TABLE knowledge_chunks (
    id BIGSERIAL PRIMARY KEY,
    content TEXT,
    metadata JSONB,
    embedding VECTOR(1024)
);
CREATE INDEX ON knowledge_chunks
USING hnsw (embedding vector_cosine_ops);
```

好处是**一个数据库同时做业务查询和向量检索，还能在一条 SQL 里做过滤和 JOIN**；代价是千万级以上要向 Milvus 这类专用向量库迁移。

------

**一句话总结：**

> **pgvector 的用法就是三步：VECTOR(n) 存向量、<=> 算距离、HNSW/IVFFlat 建索引；检索就是 ORDER BY embedding <=> 查询向量 LIMIT k，再叠加 WHERE 做业务过滤。**