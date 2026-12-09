## 结论

**推荐：子块存 Milvus（带向量和 parent_id），父块存 PostgreSQL（纯文本表）。**

核心原则是**职责分离**——向量库只管"相似度检索"，关系库管"内容存储与关系查询"。让父块进向量库，是拿贵的内存存便宜的数据。

## 一、四种方案对比

| 方案                              | 子块位置                    | 父块位置                     | 优点                                                 | 缺点                                                         |
| --------------------------------- | --------------------------- | ---------------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| **A. 双 collection（全 Milvus）** | `child` collection          | `parent` collection          | 一套组件                                             | Milvus 要求 collection 必须有向量字段，父块得塞占位向量浪费内存 |
| **B. 单 collection + 标量区分**   | 同 collection `level=child` | 同 collection `level=parent` | 只需一次写入                                         | 父块要么建无用索引，要么用 nullable 字段（2.5+），管理混乱   |
| **C. 子块向量库 + 父块 PG** ⭐     | Milvus                      | **PostgreSQL**               | 各司其职、父块可用 SQL 查询/批量更新、不占向量库内存 | 多一次 IO（主键批量查，很快）                                |
| **D. 子块向量库 + 父块 Redis**    | Milvus                      | Redis KV                     | 毫秒级回溯                                           | 内存贵、无持久保障、无法复杂查询                             |

**为什么 B 不可取**：Milvus 的 collection 必须有一个向量字段。父块不参与检索，硬塞一个全零向量进去，会让索引膨胀几十 GB——而这些向量永远不会被 `search` 命中。

**为什么 D 只适合小规模**：如果父块只有一万条、QPS 很高，Redis 很合适；但十万份文档的父块数是千万级，Redis 装不下。

## 二、推荐方案的表结构

### PostgreSQL 侧（父块）

```
CREATE TABLE kb_parent_chunk (
    parent_id    VARCHAR(64)  PRIMARY KEY,
    doc_id       VARCHAR(64)  NOT NULL,
    content      TEXT         NOT NULL,      -- 父块原文，500~1000 字
    section_path TEXT,                       -- "Java > JVM > 垃圾回收"
    subject      VARCHAR(32),
    chunk_index  INT,                        -- 父块在文档内的序号
    char_start   INT,                        -- 在原文中的起止偏移，用于溯源
    char_end     INT,
    created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_parent_doc     ON kb_parent_chunk(doc_id);
CREATE INDEX idx_parent_subject ON kb_parent_chunk(subject);
```

注意 `content` 用 `TEXT` 不用 `VARCHAR`——上一轮聊过，VARCHAR 受 65535 字节行限制，父块上千字很容易踩坑。

### Milvus 侧（子块）

| 字段           | 类型                | 说明                        |
| -------------- | ------------------- | --------------------------- |
| `chunk_id`     | VARCHAR (主键)      | 子块唯一 ID                 |
| `dense`        | FLOAT_VECTOR(1024)  | BGE-M3 稠密向量             |
| `sparse`       | SPARSE_FLOAT_VECTOR | BGE-M3 稀疏向量             |
| `content`      | VARCHAR(2048)       | **子块原文**，Reranker 要用 |
| `parent_id`    | VARCHAR(64)         | **回溯父块的钥匙**          |
| `doc_id`       | VARCHAR(64)         | 批量删除用                  |
| `subject`      | VARCHAR(32)         | 标量过滤                    |
| `section_path` | VARCHAR(512)        | 引用溯源                    |
| `chunk_index`  | INT64               | 父块内排序                  |

**子块必须存原文**，不能只存向量。原因：Reranker（cross-encoder）的输入是 `query + 文档原文`，如果子块只有向量，重排时还要回表取一次原文，等于多一轮 IO。

## 三、检索回溯的完整流程

```
def retrieve_with_parent(query: str, top_k_child: int = 20, top_k_parent: int = 5):
    # 1. 双路检索子块
    dense_hits  = milvus.search("dense",  query_vec, limit=top_k_child,
                                filter=f'subject == "{subject}"')
    sparse_hits = milvus.search("sparse", sparse_vec, limit=top_k_child,
                                filter=f'subject == "{subject}"')

    # 2. RRF 融合，拿到 Top-K 子块（含 content，供 Reranker 用）
    child_hits = rrf_fuse(dense_hits, sparse_hits)[:top_k_child]

    # 3. 可选：Reranker 精排子块
    child_hits = rerank(query, child_hits)

    # 4. 收集 parent_id，统计每个父块被几个子块命中
    parent_hits: dict[str, list] = {}
    for h in child_hits:
        parent_hits.setdefault(h.parent_id, []).append(h)

    # 5. 批量查 PG —— 一次 IN 查询，不要循环单条查
    parent_ids = list(parent_hits.keys())
    rows = pg.execute(
        "SELECT parent_id, content, section_path FROM kb_parent_chunk "
        "WHERE parent_id = ANY(%s)", (parent_ids,)
    ).fetchall()

    # 6. 按"命中子块数"做父块二次排序，再取 Top-N
    rows.sort(key=lambda r: len(parent_hits[r["parent_id"]]), reverse=True)

    return [
        {"parent_id": r["parent_id"], "content": r["content"],
         "section_path": r["section_path"],
         "hit_child_count": len(parent_hits[r["parent_id"]])}
        for r in rows[:top_k_parent]
    ]
```

三个细节值得单独说：

**1. 第 5 步必须批量 IN 查询**

```
# ❌ 错误：20 个父块 = 20 次往返
for pid in parent_ids:
    pg.execute("SELECT * FROM parent WHERE parent_id = %s", (pid,))

# ✅ 正确：一次搞定
pg.execute("SELECT * FROM parent WHERE parent_id = ANY(%s)", (parent_ids,))
```

20 个父块循环查，本地可能 40ms，跨网络就是 400ms 以上。

**2. 用"命中子块数"做父块二次排序**

同一个父块下有 5 个子块被命中，比只有 1 个子块命中的父块更相关。这个信号在只返回父块列表的封装里会丢失：

```
父块 A：命中 5 个子块（都在讲 G1 的 Region）
父块 B：命中 1 个子块（只是顺带提到 G1）
→ A 应该排 B 前面
```

**3. 父块要有长度上限**

```
MAX_PARENT_CHARS = 1200
if len(parent["content"]) > MAX_PARENT_CHARS:
    # 优先保留命中子块所在的片段 + 上下文
    parent["content"] = keep_window(parent["content"], parent_hits[parent["parent_id"]])
```

直接截断开头会丢掉关键上下文，最优是围绕命中的子块位置取窗口。

## 四、容量估算

以 10 万份文档为例：

| 项                             | 数量      | 存储                    |
| ------------------------------ | --------- | ----------------------- |
| 父块（800 字/块，50 块/文档）  | 500 万条  | 约 12 GB（TEXT，UTF-8） |
| 子块（200 字/块，4 子块/父块） | 2000 万条 | 约 12 GB（文本）        |
| 稠密向量（1024 维 float32）    | 2000 万条 | **约 80 GB**            |
| 稀疏向量（假设 100 个非零）    | 2000 万条 | 约 1.6 GB               |

**向量才是大头，文本存储相比之下很小。** 所以不用担心父块存 PG 会占多少空间——真正该优化的是向量索引的内存（PQ 量化、DiskANN）。

## 五、几个常见错误

| 错误做法               | 后果                                    |
| ---------------------- | --------------------------------------- |
| 父块全文冗余进每个子块 | 存储放大 4 倍，且父块更新时要改所有子块 |
| 父块也建向量索引       | 几十 GB 内存浪费，永远不会被检索命中    |
| 子块只存向量不存原文   | Reranker 会报错，或需额外回表           |
| 父子关系存在 KV 里     | 无法按父块维度做标量过滤和批量删除      |
| 循环单条查父块         | 20 次网络往返，P99 延迟劣化明显         |
| 父块删了但子块还在     | 检索命中子块却查不到父块，返回空        |

最后一条要特别注意：**删除必须是父子一体的**——

```
def delete_document(doc_id: str):
    pg.execute("DELETE FROM kb_parent_chunk WHERE doc_id = %s", (doc_id,))
    milvus.delete(expr=f'doc_id == "{doc_id}"')   # 子块全删
```

两边的 `doc_id` 要一致，且删除操作要能重试（幂等）。

## 六、面试话术

> 我的方案是子块存 Milvus、父块存 PostgreSQL，核心思路是职责分离——向量库只负责相似度检索，关系库负责内容存储和关系查询。之所以不把父块也放进向量库，是因为 Milvus 的 collection 必须有向量字段，父块不参与检索却要占一份向量内存，千万级父块就是几十 GB 的纯浪费。子块那边除了向量，我还会把子块原文一起存进 Milvus，因为 Reranker 是 cross-encoder，输入是 query 加文档原文，如果子块只有向量，重排时还得回表取一次，等于多一轮 IO。检索流程是：双路检索子块、RRF 融合、Reranker 精排、收集 parent_id、批量用 IN 查 PG 取父块，然后按"命中子块数"做父块二次排序——同一个父块被五个子块命中，说明它比只被一个子块命中的更相关，这个信号在只返回父块列表的封装里是丢掉的。有两个细节我比较在意：一是父块查询必须批量 IN，不能循环单条查，二十个父块循环就是二十次网络往返；二是删除必须父子一体，PG 和 Milvus 两边都按 doc_id 删，否则会出现命中子块却查不到父块的悬空引用。

需要的话，我可以把这一套写成一个 `ParentChildStore` 模块，包含双写入库、双路检索、父块批量回溯和父子一体删除。