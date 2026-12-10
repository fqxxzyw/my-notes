# scripts/build_knowledge_base.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/build_knowledge_base.py`，共 525 行。它是一条离线建库流水线，把 PDF/Markdown 文档变成可写入 Milvus 的 `DocumentChunk`：

```text
load_document → split_documents → add_context（可选）→ embed_chunks → write_to_milvus
```

前置知识：

- `langchain_community` 的 `PyPDFLoader` / `TextLoader` 只负责“读成 Document”，不做切分；
- `MarkdownHeaderTextSplitter` 按标题切、`RecursiveCharacterTextSplitter` 按字符递归切；
- `backend.core.knowledge_base` 提供 BGE-M3 单例、`DocumentChunk`、chunk ID 与 Milvus 客户端；
- `backend.core.llm_factory.get_llm("qa")` 用于 Contextual RAG 的上下文生成。

脚本在 L206–211 把项目根目录插入 `sys.path`，这是它能 `import backend.*` 的前提；这段插入发生在模块导入期，不在 `__main__` 里。

## Part 1：文档加载（L13–73）

```python
def load_pdf(file_path: str) -> list[Document]:
    loader = PyPDFLoader(file_path)
    pages = loader.load()
    print(f"  [PDF] 加载完成：{len(pages)} 页 ← {Path(file_path).name}")
    return pages

def load_markdown(file_path: str) -> list[Document]:
    loader = TextLoader(file_path, encoding="utf-8")
    docs = loader.load()
    ...
```

`load_pdf` 一页一个 `Document`，`metadata` 里有 `source`（文件路径）和 `page`（从 0 开始）。扫描件/纯图片页没有文字层，`page_content` 是空串，加载阶段不报错，留给分块阶段过滤。

`load_markdown` 整个文件只产出一个 `Document`，`encoding="utf-8"` 是硬编码；读 GBK 文件会抛 `UnicodeDecodeError`（按代码推导）。

`load_document`（L46–73）先 `Path.exists()` 判存在，再按后缀小写分派：`.pdf`、`.md/.markdown`，其他抛 `ValueError` 并在消息里提示先用 markitdown 转换。典型异常：

| 情况 | 异常 | 发生位置 |
|---|---|---|
| 路径不存在 | `FileNotFoundError` | L60–61 |
| 后缀不支持 | `ValueError` | L69–73 |
| PDF 加密/损坏 | PyPDFLoader 内部异常 | L23–24 |
| 非 UTF-8 Markdown | `UnicodeDecodeError` | L39–40 |

## Part 2：分块（L87–200）

两个模块级单例，进程内只构造一次：

```python
_MD_HEADER_SPLITTER = MarkdownHeaderTextSplitter(
    headers_to_split_on=[("#", "H1"), ("##", "H2"), ("###", "H3")],
    strip_headers=False,
)
_CHAR_SPLITTER = RecursiveCharacterTextSplitter(
    chunk_size=512,
    chunk_overlap=100,
    separators=["\n\n", "\n", "。", "，", " ", ""],
)
```

`strip_headers=False` 保留标题行本身，让每个 chunk 自带上下文。分隔符从段落、换行、中文句号/逗号一路退到单字符，优先在语义边界切。

**PDF 分块（L103–124）**：先过滤 `len(page_content.strip()) <= 20` 的空页，再递归切；每个 chunk 补两个元数据：

```python
filename = Path(chunk.metadata.get("source", "未知文件")).stem
page_num = chunk.metadata.get("page", 0) + 1
chunk.metadata["source_name"] = f"{filename} 第{page_num}页"
chunk.metadata["chunk_type"] = "text"
```

`page` 是 0 基，展示时 +1。注意：`split_documents` 之后一个 PDF 页可能被切成多个 chunk，它们共享同一个 `source_name`。

**Markdown 分块（L129–187）**：两级切分。第一级对每个文件的全文按 H1/H2/H3 切，切完把原始 `source` 重新绑回每个 section（`MarkdownHeaderTextSplitter` 只保留标题元数据，不保留文件路径）。第二级 `_CHAR_SPLITTER.split_documents(header_chunks)` 把超长 section 再切到 512 字符。最后拼溯源名：

```python
parts = [chunk.metadata.get("H1", ""),
         chunk.metadata.get("H2", ""),
         chunk.metadata.get("H3", "")]
parts = [p for p in parts if p]
if parts:
    chunk.metadata["source_name"] = f"{filename} > {' > '.join(parts)}"
else:
    chunk.metadata["source_name"] = filename
chunk.metadata["chunk_type"] = "text"
```

执行前：`docs` 是加载器输出；条件命中：按文件后缀走 PDF 或 MD 分支；执行后：每个 chunk 至少有 `source`、`source_name`、`chunk_type`，MD 还可能有 `H1/H2/H3`。`source_name` 会原样写进 Milvus，是前端展示“答案出自哪一节”的依据。

## Part 3：嵌入（L213–277）

```python
BATCH_SIZE = 12

embedder = BGEMEmbedder.get_instance()
for batch_start in range(0, total, BATCH_SIZE):
    batch = chunks[batch_start: batch_start + BATCH_SIZE]
    texts = [c.page_content for c in batch]
    dense_vecs, sparse_vecs = embedder.encode(texts, batch_size=BATCH_SIZE)
    for i, (chunk, dense, sparse) in enumerate(
            zip(batch, dense_vecs, sparse_vecs)):
        global_index = batch_start + i
        all_doc_chunks.append(DocumentChunk(
            id=generate_chunk_id(chunk.page_content, document_id, global_index),
            content=chunk.page_content,
            embedding=dense,
            sparse_embedding=sparse,
            course_id=course_id,
            document_id=document_id,
            source_name=chunk.metadata.get("source_name", ""),
            chunk_type=chunk.metadata.get("chunk_type", "text"),
            chunk_index=global_index,
            version=version,
            tenant_id=tenant_id,
        ))
```

关键点：

1. `get_instance()` 是进程级单例，首次调用才加载 BGE-M3；模型路径来自 `settings.bge_m3_model_path`，必须是绝对路径。
2. 分批只为控制内存/显存峰值和推理启动开销，不改变结果顺序；`global_index = batch_start + i` 保证跨批次连续。
3. `generate_chunk_id` 的输入是**当前** `chunk.page_content`。如果先跑了 `add_context`，这里的内容已经带上 LLM 生成的上下文前缀，ID 也随之变化（见下节）。

执行前：`chunks` 非空、`document_id` 已确定；执行后：`len(chunks)` 个 `DocumentChunk`，每个含 1024 维 dense 和 `token→weight` 的 sparse。若模型加载失败或推理 OOM，异常直接向上抛，`build_pipeline` 不捕获。

## Part 4：Contextual RAG（L290–377）

Prompt 要求 LLM 用一句中文说明“这段内容在整个文档中的位置和作用”。`full_doc_text` 取所有页拼接后截断 8000 字，`generate_chunk_context` 用 `asyncio.Semaphore` 限流，`add_context` 用 `asyncio.gather` 并发跑完所有 chunk：

```python
llm = get_llm("qa", temperature=0)
semaphore = asyncio.Semaphore(concurrency)
contexts = await asyncio.gather(
    *[generate_chunk_context(llm, full_doc_text, c.page_content, semaphore)
      for c in chunks])
for chunk, ctx in zip(chunks, contexts):
    if ctx:
        chunk.page_content = f"{ctx}\n\n{chunk.page_content}"
```

失败语义很明确：单个 chunk 的 LLM 调用异常被 `except` 吞掉，返回空串，调用方保留原文本；`enriched` 只统计非空上下文。整批不会因为一个 chunk 失败而中断。

代价是每个 chunk 一次 LLM 调用。100 个 chunk 就是 100 次请求，`MAX_CONTEXT_CONCURRENCY=5` 把并发压在 5；调试时用 `--no-context` 跳过。

**对 chunk ID 的影响（按代码推导）**：`add_context` 原地修改 `page_content`，`embed_chunks` 随后用修改后的内容算 ID。由于上下文句由 LLM 生成，两次建库即使原文相同，前 50 字也可能不同，ID 就不稳定。当前流程在写入前先按 `document_id` 删除旧数据，所以同一文档重建不会残留；但如果换了 `document_id` 或先写后删的顺序被改动，就会出现新旧两套 ID 并存。更稳的做法是用“原始 chunk 文本 + document_id + index”算 ID，上下文只进 `content` 不进 ID。

## Part 5：写入与主流水线（L382–456）

```python
def write_to_milvus(doc_chunks):
    if not doc_chunks:
        return
    kb = KnowledgeBaseClient()
    document_id = doc_chunks[0].document_id
    kb.delete_document_chunks(document_id)
    written = kb.upsert_chunks(doc_chunks)
```

先删同 `document_id` 的旧 chunk，再批量 `upsert`，实现“整篇文档替换”。`document_id` 取自第一个 chunk，隐含假设本批 chunk 属于同一文档。空列表直接跳过。

`build_pipeline`（L401–456）是五步编排：读取 → 分块 → 可选上下文增强 → 嵌入 → 写入。每一步都有独立打印；Step 2.5 仅在 `use_context and chunks` 时执行。执行前的状态与参数来源：

| 阶段 | 输入来源 | 条件 | 输出 |
|---|---|---|---|
| Step 1 | `--file` | 文件存在且后缀支持 | `list[Document]` |
| Step 2 | Step 1 的 docs + 后缀 | `.pdf` 或 `.md` | chunk 列表 |
| Step 2.5 | chunks + docs | `use_context=True` 且非空 | 改写 `page_content` |
| Step 3 | chunks + `course_id/document_id/tenant_id/version` | 模型可加载 | `list[DocumentChunk]` |
| Step 4 | doc_chunks | 非空 | 先删后写 Milvus |

## CLI 入口（L460–505）

`argparse` 定义 `--file`、`--course_id`（必填）、`--document_id`（可选，默认 `uuid4()`）、`--tenant_id`（默认 `tenant_default`）、`--version`（默认 `1.0`）、`--no-context`。`asyncio.run(build_pipeline(...))` 启动异步流水线。

`document_id` 不传就自动生成，脚本最后专门提示“更新此文档时请保留此 document_id”。这是幂等更新的唯一钥匙：丢了它，重建会被当成一篇新文档。

## 与后端契约的易错点

1. **集合名打印不一致。** L397 打印 `→ knowledge_domain`，但 `backend/core/knowledge_base.py` L178 用的是 `settings.milvus_collection_name`，默认 `knowledge_base`（`backend/config.py` L64）。实际写入的是配置里的集合，打印只是文案错误。
2. **chunk 与 Milvus schema 对齐。** `init_milvus.py` 把 `content` 限制为 4096，本脚本 chunk 上限 512，安全；但 `source_name` 在 Markdown 深层标题下可能很长，schema 上限 256，超长会被 Milvus 拒绝（按代码推导）。
3. **Contextual RAG 改变 ID。** 见上文；需要稳定 ID 时优先 `--no-context` 或改 ID 生成输入。
4. **PDF 页码。** `page` 元数据来自加载器，0 基；展示层已 +1，不要重复加。

## 面试题

### 题 1 · 为什么 Markdown 要“先标题切、再递归切”，`source_name` 有什么用？

**面试官问法。** `split_markdown_documents` 为什么做两级切分，只用 `RecursiveCharacterTextSplitter` 不行吗？`strip_headers=False` 影响什么？最后 `source_name` 是怎么拼出来的，它和 `source` 有什么区别？

**口述答案。** 只按 512 字符递归切会把一个章节从中间切断，chunk 失去“属于哪一节”的语义；先按 H1/H2/H3 切，能保证每个 section 的边界就是标题边界，再用递归切处理超长 section。`strip_headers=False` 让标题文本留在 chunk 里，检索时更容易命中章节主题。`source` 是文件路径，`source_name` 是“文件名 > H1 > H2 > H3”的可读溯源串，写进 Milvus 供前端展示。

**展开推导。**

1. `_MD_HEADER_SPLITTER.split_text(doc.page_content)` 产出带 `H1/H2/H3` 元数据的 section。
2. 它不会保留文件路径，所以 L149–150 把 `doc.metadata["source"]` 重新绑回每个 section。
3. `_CHAR_SPLITTER.split_documents(header_chunks)` 继承元数据，超长 section 被切成多个 chunk。
4. L166–180 过滤空标题后拼接 `source_name`；没有标题就只留文件名。
5. `chunk_type` 固定 `"text"`，为将来区分 code/table 留字段。

| 元数据 | 来源 | 用途 |
|---|---|---|
| `source` | 加载器 | 定位原文件 |
| `H1/H2/H3` | 标题切分器 | 层级语义 |
| `source_name` | 脚本拼接 | 检索结果展示 |
| `chunk_type` | 脚本固定 | 区分内容类型 |

**递进追问。**

**追问 1 · 如果标题层级跳级（H1 直接到 H3）会怎样？** 标题切分器只记录实际出现的层级，`parts` 过滤空值后按 H1→H2→H3 拼接，结果会变成“文件名 > H1 > H3”，中间缺 H2，不影响可读性。

**追问 2 · PDF 为什么不用标题切？** PDF 没有可靠的标题结构，`PyPDFLoader` 只给纯文本和页码；强行按行首识别标题会误判。PDF 走“过滤空页 + 递归切”，溯源粒度到页。

**常见误答。** “`source_name` 就是文件名。” 不是，Markdown 下它是文件名加标题链，PDF 下它带页码。

### 题 2 · Contextual RAG 的收益和代价是什么？为什么它会让 chunk ID 不稳定？

**面试官问法。** `add_context` 给每个 chunk 前面拼一句 LLM 生成的描述，这样做解决了什么问题？失败时怎么降级？为什么说它会影响 `generate_chunk_id`？如果重建同一篇文档，旧数据怎么办？

**口述答案。** 一个孤立 chunk 往往缺少“它在全文哪一部分、承担什么作用”的信息，检索时容易语义漂移；在前面补一句定位描述，等于把局部片段放回全文语境，提升召回准确率。代价是每个 chunk 一次 LLM 调用，成本随 chunk 数线性增长，所以有限流和 `--no-context`。单次失败返回空串，保留原文，不阻断整批。因为 `add_context` 原地改了 `page_content`，而 `generate_chunk_id` 取内容前 50 字，LLM 描述变了 ID 就变。重建时脚本先按 `document_id` 删除旧 chunk，所以同文档不会重复；但 ID 不稳定会让“按 ID 增量更新”失效。

**展开推导。**

1. `full_doc_text = "\n\n".join(...)[:8000]`，控制 prompt 长度。
2. `Semaphore(5)` 限制同时在飞的 LLM 请求，`gather` 等全部完成。
3. `except` 返回 `""`，`if ctx:` 决定是否拼接，`enriched` 只统计成功数。
4. `page_content = f"{ctx}\n\n{原文本}"`，后续 embedding 和 ID 都基于新文本。
5. `write_to_milvus` 先 `delete_document_chunks(document_id)` 再 upsert，保证整篇替换。

| 场景 | 上下文 | ID | 旧数据 |
|---|---|---|---|
| 首次建库 | 生成成功 | 基于新文本 | 无 |
| 重建、LLM 输出不同 | 可能不同 | 变 | 先按 document_id 删除 |
| LLM 失败 | 空串，原文 | 与无上下文时一致 | 先删后写 |
| 换 document_id 重建 | — | 全新 | 旧文档残留 |

**递进追问。**

**追问 1 · 为什么全文只截 8000 字？** 模型上下文有限，且上下文描述只需要“全局位置感”，不需要逐字全文；截断降低 token 成本和超时概率。代价是长文档后半段的 chunk 看不到尾部内容，定位可能不准。

**追问 2 · 并发为什么是 5，不是 20？** 受 API 限流和失败重试成本约束；并发越高越容易触发 429，失败后虽然降级为空串，但会拉低整体增强覆盖率。5 是保守值，应按实际配额调整。

**常见误答。** “上下文增强失败会导致整篇文档建库失败。” 不会，单 chunk 失败只降级为原文；只有模型加载、嵌入或 Milvus 写入这类主链路异常才会中断。
