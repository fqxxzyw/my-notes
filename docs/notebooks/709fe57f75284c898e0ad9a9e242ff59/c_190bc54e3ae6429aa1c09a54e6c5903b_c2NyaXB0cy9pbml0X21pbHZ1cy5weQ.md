# scripts/init_milvus.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/init_milvus.py`，共 100 行。它做一件事：**删除并重建 Milvus 集合**，建好稠密/稀疏双向量字段、标量字段和索引，供 `build_knowledge_base.py` 写入、`backend/core/knowledge_base.py` 检索。

前置知识：

- Milvus 的 collection 需要先定义 schema，再建索引，最后 load 到内存才能查；
- `MilvusClient.create_collection(schema=..., index_params=...)` 会一并建索引并加载；
- 稠密向量用 HNSW + COSINE，稀疏向量用倒排索引 + IP，标量过滤字段用 INVERTED；
- 集合名、数据库名来自 `backend.config.get_settings()`（`milvus_db_name` 默认 `itcast`）。

## 模块级常量与配置（L8–11）

```python
MILVUS_URI = (f"http://{get_settings().milvus_host}:"
              f"{get_settings().milvus_port}")
VECTOR_DIM = 1024
COLLECTION_NAME = "knowledge_base"
```

`get_settings()` 在**导入期**执行。`Settings` 里 `db_user`、`db_password`、`jwt_secret_key` 是必填项，因此即使本脚本不连 PostgreSQL，只要 `.env.local` 缺这些键，导入阶段就会抛 Pydantic `ValidationError`，还没走到 Milvus 连接（按代码推导）。

`MILVUS_URI` 固定 `http://host:port`，默认 `localhost:19530`。`VECTOR_DIM=1024` 必须和 BGE-M3 的 dense 输出维度一致，否则写入时报维度不匹配。

`COLLECTION_NAME` 是**硬编码** `"knowledge_base"`，而读取端用的是 `settings.milvus_collection_name`（默认也是 `knowledge_base`）。如果 `.env.local` 配了 `MILVUS_COLLECTION_NAME` 覆盖默认值，本脚本会建到旧名字，后端却去查新名字，表现为“集合不存在”（按代码推导）。

## Schema：字段与类型（L14–42）

```python
schema = client.create_schema(auto_id=False, enable_dynamic_field=True)
schema.add_field("id", DataType.VARCHAR, is_primary=True, max_length=64)
schema.add_field("embedding", DataType.FLOAT_VECTOR, dim=VECTOR_DIM)
schema.add_field("sparse_embedding", DataType.SPARSE_FLOAT_VECTOR)
schema.add_field("content", DataType.VARCHAR, max_length=4096)
schema.add_field("tenant_id", DataType.VARCHAR, max_length=64)
schema.add_field("chunk_index", DataType.INT64)
schema.add_field("document_id", DataType.VARCHAR, max_length=64)
schema.add_field("course_id", DataType.VARCHAR, max_length=64)
schema.add_field("source_name", DataType.VARCHAR, max_length=256)
schema.add_field("chunk_type", DataType.VARCHAR, max_length=32)
schema.add_field("version", DataType.VARCHAR, max_length=32)
schema.add_field("updated_at", DataType.INT64)
```

逐个对应 `DocumentChunk` 的字段：`id` 是 `generate_chunk_id` 的 MD5（32 位 hex，64 够用）；`content` 是 chunk 文本（建库脚本 chunk 上限 512，4096 有余量）；`tenant_id` 支撑多租户过滤；`chunk_index`、`document_id` 支撑按文档重建；`source_name` 供展示；`chunk_type` 预留 text/code/table；`version` 记录课程版本；`updated_at` 是秒级时间戳。

`auto_id=False` 表示主键由客户端给，这正是建库脚本自己算 MD5 的前提。`enable_dynamic_field=True` 允许写入未声明字段，但检索 `output_fields` 只认已声明字段，动态字段不适合做过滤条件。

## 索引：两路向量 + 两个标量（L45–73）

```python
index_params.add_index(
    field_name="embedding",
    index_type="HNSW",
    metric_type="COSINE",
    params={"M": 16, "efConstruction": 256})
index_params.add_index(
    field_name="sparse_embedding",
    index_type="SPARSE_INVERTED_INDEX",
    metric_type="IP",
    params={"drop_ratio_build": 0.2})
index_params.add_index(field_name="tenant_id", index_type="INVERTED")
index_params.add_index(field_name="course_id", index_type="INVERTED")
```

- **HNSW + COSINE**：图索引，`M=16` 是每个节点的邻居边数，`efConstruction=256` 是建图时的候选集大小。COSINE 与 BGE-M3 dense 的归一化语义匹配；查询时 `knowledge_base.py` 用 `ef=64` 控制搜索候选。
- **SPARSE_INVERTED_INDEX + IP**：稀疏向量本质是 token→weight 的倒排表，内积即加权词项匹配得分；`drop_ratio_build=0.2` 在建索引时丢弃权重最低的 20% token，省存储，代价是极弱信号被裁掉。
- **INVERTED 标量索引**：`tenant_id` 和 `course_id` 是过滤表达式的高频字段，倒排索引把 `==` 过滤从全表扫描变成查倒排表。`document_id` 没建索引，但删除时也按它过滤；数据量大时删除会慢（按代码推导）。

## main：连接、删除、重建、加载（L76–95）

```python
client = MilvusClient(
    uri=MILVUS_URI,
    db_name=get_settings().milvus_db_name)

if client.has_collection(COLLECTION_NAME):
    client.drop_collection(COLLECTION_NAME)

client.create_collection(
    collection_name=COLLECTION_NAME,
    schema=build_schema(client),
    index_params=build_index_params(client),
)
```

执行前：Milvus 服务已启动、`itcast` 数据库存在（Milvus 的 database 需要提前创建，客户端不会自动建库）。条件命中：`has_collection` 为真就 `drop_collection`，**无条件清空**。执行后：集合存在、索引已建、数据已加载，`list_collections()` 能看到。

关键风险：

1. **这是破坏性脚本。** 每跑一次都会删掉全库知识数据，必须重新跑 `build_knowledge_base.py`。
2. **没有二次确认、没有 `--force` 开关。** 误在生产环境执行会直接清库。
3. **schema 变更只能靠重建。** Milvus 不支持随意加字段/改维度，本脚本用“删了重来”保证 schema 一致，也意味着数据必须可重建。
4. **导入路径问题。** 脚本没有像 `build_knowledge_base.py` 那样 `sys.path.insert` 项目根目录；直接 `python scripts/init_milvus.py` 时 `sys.path[0]` 是 `scripts/`，`from backend.config import ...` 可能失败，除非 IDE/环境已设置 `PYTHONPATH`（按代码推导，未实测）。

## 与读取端的契约

`backend/core/knowledge_base.py` 的 `_hybrid_search` 构造两个 `AnnSearchRequest`：`embedding` 用 COSINE，`sparse_embedding` 用 IP，然后 `WeightedRanker(0.7, 0.3)` 融合。因此本脚本的索引类型/metric 必须与查询端一致：

| 字段 | 本脚本建索引 | 查询端 |
|---|---|---|
| `embedding` | HNSW / COSINE | COSINE，`ef=64` |
| `sparse_embedding` | SPARSE_INVERTED / IP | IP |
| `tenant_id` | INVERTED | filter 必带 |
| `course_id` | INVERTED | filter 可选 |

任何一边改了 metric（比如查询端写 L2），Milvus 会报 metric 不匹配或结果异常。

## 面试题

### 题 1 · 为什么稠密用 HNSW+COSINE，稀疏用倒排+IP？

**面试官问法。** `init_milvus.py` 给 `embedding` 建 HNSW、`sparse_embedding` 建 SPARSE_INVERTED_INDEX，metric 分别是 COSINE 和 IP。为什么不能两个都用同一种索引？`M=16`、`efConstruction=256`、`drop_ratio_build=0.2` 各控制什么？

**口述答案。** 稠密向量是 1024 维浮点，语义相似度看方向，COSINE 忽略模长，HNSW 用图近似最近邻，适合高维稠密检索。稀疏向量是 token→weight 的字典，天然适合倒排索引，内积就是加权词项匹配分。两种数据形态不同，索引不能互换。`M` 控制图连通度，`efConstruction` 控制建图精度/成本；`drop_ratio_build` 丢掉低权重 token 省存储。

**展开推导。**

1. dense 每个 chunk 固定 1024 个 float，HNSW 建图后查询复杂度近似对数级。
2. sparse 只存非零 token，倒排表按 token 聚合，IP 直接累加权重乘积。
3. 查询端 `_hybrid_search` 用两个 `AnnSearchRequest` 各取 top_k，再由 `WeightedRanker(0.7, 0.3)` 融合。
4. `M` 越大召回越好、内存越大；`efConstruction` 越大建图越慢但图质量越高。
5. `drop_ratio_build=0.2` 在**建索引**时裁剪，查询时仍按原向量打分，裁掉的是极弱项。

| 数据 | 索引 | metric | 原因 |
|---|---|---|---|
| dense 1024 维 | HNSW | COSINE | 方向相似、高维近似检索 |
| sparse token 权重 | SPARSE_INVERTED | IP | 倒排 + 加权词项 |
| tenant/course | INVERTED | — | 等值过滤加速 |

**递进追问。**

**追问 1 · 为什么查询端 `ef=64`，建索引却是 `efConstruction=256`？** 两者阶段不同：`efConstruction` 决定建图质量，离线一次；`ef` 决定查询时候选集大小，在线每次。64 是延迟/召回的折中，数据量变大要重测。

**追问 2 · `tenant_id` 建了 INVERTED，`document_id` 为什么不建？** 删除按 `document_id` 过滤，数据量大时确实会慢；当前规模下没建，属于可优化点。若频繁按文档重建，应补 INVERTED 索引。

**常见误答。** “稀疏向量也能用 HNSW。” 不能，Milvus 的 HNSW 面向定长稠密向量，稀疏字段必须用稀疏索引类型。

### 题 2 · 为什么脚本每次都要 drop 集合？这样做有什么风险？

**面试官问法。** `main()` 里只要 `has_collection` 就 `drop_collection`，为什么不检测 schema 已存在就跳过？这样做保证了什么、牺牲了什么？如果生产环境误跑会怎样？集合名和读取端如何保持一致？

**口述答案。** 因为 Milvus 的 schema/索引变更通常不能原地改，删了重建是最简单的一致性保证；代价是数据全丢，必须能从源文档重建。生产误跑会清空知识库，所有 RAG 检索立刻失效，直到重新建库完成。集合名目前硬编码 `knowledge_base`，读取端用 `settings.milvus_collection_name`，两者默认一致，但配置覆盖时会错位。

**展开推导。**

1. `has_collection` → `drop_collection` 是无条件分支，没有版本号或指纹比对。
2. `create_collection` 同时建索引并加载，所以脚本结束即可写入/查询。
3. 数据可重建性来自 `build_knowledge_base.py` 的源文件 + `document_id`。
4. 集合名不一致时，`has_collection("knowledge_base")` 可能为假，脚本会新建一个空集合，而后端查另一个集合。
5. 更稳的做法：集合名统一从 `settings.milvus_collection_name` 取；加 `--force` 或环境判断；先建新集合再切别名，避免空窗。

| 方案 | 数据安全 | 一致性 | 复杂度 |
|---|---|---|---|
| 每次 drop+create | 低（全丢） | 高 | 低 |
| 存在则跳过 | 高 | 低（schema 可能旧） | 低 |
| 双集合 + alias 切换 | 高 | 高 | 中 |

**递进追问。**

**追问 1 · 为什么 `create_collection` 之后不用显式 `load_collection`？** 传了 `index_params` 时 Milvus 会在创建后自动加载；读取端 `KnowledgeBaseClient.__init__` 仍会调 `load_collection` 并缓存 `_loaded`，重复 load 是幂等的。

**追问 2 · `enable_dynamic_field=True` 有什么用、有什么坑？** 允许写入未声明字段，方便临时扩展；但动态字段不能建索引、过滤性能差，且 schema 契约变松，容易掩盖字段名拼写错误。

**常见误答。** “drop 只删数据不删索引。” `drop_collection` 连 schema、索引、数据一起删，之后必须完整重建。
