# test/check_build_knowledge.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_build_knowledge.py`，共 50 行。它是一个**手工建库 + 查询验证脚本**：调用 `scripts.build_knowledge_base.build_pipeline` 把一份 Markdown 文档写进 Milvus，然后暂停等人工回车，再用 `pymilvus.MilvusClient` 直接查前 5 条确认写入成功。

前置知识：

- `build_pipeline` 在 `scripts/build_knowledge_base.py` L401–408，参数为 `file_path/course_id/document_id/tenant_id/version/use_context`；
- 流水线包含：读取文档 → 智能分块 → 可选 Contextual RAG → BGE-M3 双向量嵌入 → Milvus upsert；
- `use_context=False` 会跳过 LLM 上下文增强，省 Token、也避免额外模型调用。

依赖：`.env.local` 中的 Milvus 配置、可用的 BGE-M3 模型路径、Milvus 服务、目标 Markdown 文件。脚本没有声明运行目录，但路径设计强烈依赖运行方式（见下）。

## 建库参数（L14–25）

```python
course_id = '5abae311-f79f-4da1-a6ae-a11fcbebe25b'
document_id = '2f46bd48-6f2a-4b07-ab21-9ea86979a093'

asyncio.run(build_pipeline(
    file_path='../tmp/Milvus索引原理.md',
    course_id=course_id,
    document_id=document_id,
    tenant_id='tenant_default',
    version='7.9',
    use_context=False,
))
```

**参数来源。** `course_id/document_id` 是写死的固定 UUID，不是随机生成（L8–9 的随机版本被注释掉）。固定 ID 的意义是：重复运行会落到同一课程/文档，便于用 `tenant_id + document_id` 追踪；但 Milvus 的 chunk 主键如何生成、是否幂等 upsert，取决于 `build_pipeline` 内部实现。

**`file_path='../tmp/...'` 的陷阱。** 这是相对**当前工作目录**的路径：

- 若在 `test/` 目录运行，`../tmp/` = 项目根 `tmp/`，符合预期；
- 若在项目根目录运行，`../tmp/` = 项目根的上一级 `tmp/`，很可能找不到文件。

同时 `from scripts.build_knowledge_base import build_pipeline`（L4）要求项目根目录在 `sys.path` 里。两个条件同时满足的常见方式是：**PyCharm 把工作目录设为 `test/`，并把项目根加入 PYTHONPATH**。命令行直接跑时要自己保证这两个条件，否则会 `ModuleNotFoundError` 或 `FileNotFoundError`。

## 暂停与查询（L28–47）

```python
input('输入回车 ➡️ 开始查询验证：')
```

建库是异步的，但脚本用 `asyncio.run` 等它完全结束后才暂停，所以回车时写入已经完成（除非 `build_pipeline` 内部有后台任务未 await）。

```python
load_dotenv("../.env.local")
from pymilvus import MilvusClient

client = MilvusClient(
    uri=f"http://{os.getenv('MILVUS_HOST')}:{os.getenv('MILVUS_PORT')}",
    db_name=os.getenv('MILVUS_DB_NAME'),
)
rows = client.query(
    collection_name=os.getenv('MILVUS_COLLECTION_NAME'),
    filter='tenant_id == "tenant_default"',
    output_fields=["id", "source_name", "chunk_index", "content"],
    limit=5,
)
```

**查询条件。**

- 过滤表达式只按 `tenant_id == "tenant_default"`，**没有按 `course_id` 或 `document_id` 过滤**；如果库里还有其他文档，查到的 5 条不一定是刚写入的这份。
- `limit=5` 只是展示上限，不是“总共只有 5 条”；打印文案“查到 N 条（展示前5）”里的 N 最多是 5。
- `output_fields` 必须与 collection schema 一致；如果字段名改了（例如 `source_name` 不存在），查询会报错。

**环境变量来源。** `load_dotenv("../.env.local")` 同样是相对 CWD；它把 `MILVUS_HOST/PORT/DB_NAME/COLLECTION_NAME` 注入 `os.environ`。如果 `.env.local` 没加载成功，`os.getenv` 返回 `None`，URI 会变成 `http://None:None`。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件/参数 | 执行后 |
|---|---|---|---|
| 建库 | Milvus 可连、模型可加载、文件存在 | 固定 course/document、tenant_default、version 7.9、跳过 Context | 文档分块、嵌入并 upsert 到 collection |
| 暂停 | 建库完成 | 人工回车 | 进入查询 |
| 查询 | `.env.local` 可读、collection 存在 | tenant 过滤、limit 5 | 打印前 5 条的 chunk_index/source_name |

**没有断言。** 脚本不校验“查到的条数 > 0”，也不校验内容是否来自目标文档；如果写入 0 条，它只打印“查到 0 条”，仍正常退出。要变成测试，至少应断言 `len(rows) > 0`、`rows` 里出现目标 `document_id`，并清理测试数据。

## 面试题

### 题 1 · 这个脚本为什么容易“找不到文件/找不到模块”？

**面试官问法。** `file_path='../tmp/Milvus索引原理.md'` 是相对谁的？`from scripts.build_knowledge_base import ...` 又要求什么？在项目根目录直接 `python test/check_build_knowledge.py` 会发生什么？怎么改才稳？

**口述答案。** 文件路径相对当前工作目录；在 `test/` 下运行才指向项目根 `tmp/`。导入 `scripts.*` 要求项目根在 `sys.path`；直接跑脚本时 `sys.path[0]` 是 `test/`，项目根不一定在，可能 `ModuleNotFoundError`。项目根运行则导入可能成功但 `../tmp` 跑到项目外。稳的做法是用 `Path(__file__).resolve().parents[1]` 计算项目根，文件路径和 `.env.local` 都用绝对路径，并把项目根插入 `sys.path`。

**展开推导。**

1. Python 执行脚本时把脚本所在目录加入 `sys.path[0]`，不是 CWD。
2. `scripts` 包位于项目根，若根不在 `sys.path` 就导入失败。
3. `open`/`load_dotenv`/`build_pipeline` 的文件参数都按 CWD 解析相对路径。
4. 因此“导入成功”和“文件找得到”可能要求不同 CWD，形成矛盾。
5. 用 `__file__` 推导绝对路径可以同时消除两个不确定性。

| 运行方式 | 导入 | `../tmp` |
|---|---|---|
| CWD=项目根 | 可能失败（根不在 sys.path） | 指向项目外 |
| CWD=test | 若根在 PYTHONPATH 则成功 | 指向项目 `tmp/` |
| PyCharm（root 在 path、CWD=test） | 成功 | 正确 |

**递进追问。**

**追问 1 · 为什么很多项目脚本都用 `sys.path.insert(0, ".")`？** 它把 CWD 加入路径，前提是“在项目根运行”。这在本项目其他脚本里很常见，但本脚本没写，所以更依赖 IDE 配置。

**追问 2 · 固定 UUID 有什么风险？** 重复建库可能覆盖同一文档的 chunk；如果 chunk 主键包含随机因素，则可能产生重复数据。需要看 `build_pipeline` 的 upsert 主键策略。

**常见误答。** “相对路径相对脚本文件。” Python 的文件 API 默认相对 CWD，不是脚本目录。

### 题 2 · 建库后如何验证写入正确？当前验证够吗？

**面试官问法。** 脚本查询用了什么过滤条件？`limit=5` 能证明文档全部写入了吗？如果库里有别的课程数据，查询结果会怎样？应该断言哪些字段？

**口述答案。** 只按 `tenant_id == "tenant_default"` 过滤，`limit=5` 只展示前 5 条，不能证明目标文档全部写入，也不能证明查到的是刚写入的文档。库里若有其他租户/课程数据，可能查到无关记录。应增加 `document_id == ...`（以及 `course_id`）过滤，断言条数等于预期 chunk 数或至少大于 0，并校验 `source_name`、`chunk_index` 连续性和内容片段。

**展开推导。**

1. `client.query` 返回的是满足过滤表达式的前 5 条，顺序不保证。
2. 没有 `document_id` 过滤，无法区分同租户的其他文档。
3. 没有断言，0 条也算“运行成功”。
4. 内容校验最多打印 `source_name`，没有打印 `content`，无法确认正文。
5. 重复运行是否幂等也未被验证。

| 验证项 | 当前 | 建议 |
|---|---|---|
| 条数 > 0 | 未断言 | `assert len(rows) > 0` |
| 属于目标文档 | 未过滤 | `document_id == ...` |
| chunk 完整性 | 未检查 | 检查 index 范围/数量 |
| 幂等 | 未检查 | 跑两次比较条数 |

**递进追问。**

**追问 1 · 为什么 `use_context=False`？** Contextual RAG 会为每个 chunk 调 LLM 生成上下文，成本高、耗时长；做连通性/写入验证时关掉更合适。生产建库再按需开启。

**追问 2 · Milvus 查询和向量检索有什么区别？** `client.query` 是按标量条件过滤（类似 SQL），不做向量相似度；向量检索要用 `search` 并传 query 向量。这里只是验证数据在不在。

**常见误答。** “查到 5 条就说明全部写入了。” `limit=5` 是上限，且没有文档过滤。
