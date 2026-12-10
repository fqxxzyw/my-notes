# backend/agents/resume/graph.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/resume/graph.py`，共 66 行。它是简历审查 Agent 的“装配文件”：把 `nodes.py` 里的 8 个节点注册进 `StateGraph`，按固定顺序连边，最后 `compile()` 成可执行图。

这个图有三个明确特征：

1. **一条直线**：没有条件边、没有循环、没有 `interrupt`；
2. **没有 checkpointer**：一次性任务，不需要跨请求恢复；
3. **节点只返回增量**：每个节点返回 dict，由 LangGraph 合并进 `ResumeState`。

前置知识：`StateGraph(StateSchema)` 的节点/边 API、`START`/`END` 常量、`compile()` 的返回值，以及“没有 checkpointer 时 `config` 里的 `thread_id` 不会产生持久化”这一点。

## 导入与节点清单（L1–L16）

```python
from langgraph.graph import StateGraph, START, END
from backend.agents.resume.state import ResumeState
from backend.agents.resume.nodes import (
    upload_to_minio_node,
    download_pdf_node,
    extract_text_node,
    extract_structured_node,
    run_six_dimensions_node,
    diagnose_issues_node,
    generate_summary_node,
    save_results_node,
)
```

导入是“函数级”的：`graph.py` 不关心节点内部实现，只要求每个节点签名为 `async def node(state: ResumeState) -> dict`。8 个节点与 State 字段的对应关系如下：

| 节点 | 主要写入字段 | 主要读取字段 |
|---|---|---|
| `upload_to_minio` | 无（返回 `{}`） | `review_id` |
| `download_pdf` | 无（返回 `{}`） | `review_id` |
| `extract_text` | `raw_text`、`page_count` | `pdf_local_path` |
| `extract_structured` | `structured` | `raw_text` |
| `run_six_dimensions` | `dimension_scores`、`weighted_score` | `structured`、`raw_text` |
| `diagnose_issues` | `issues` | `dimension_scores`、`structured`、`raw_text` |
| `generate_summary` | `summary` | `structured`、`dimension_scores`、`issues`、`weighted_score` |
| `save_results` | `fallback_used`、`structured_output` | 几乎全部 + `review_id`/`pdf_local_path` |

## 构建函数（L19–L53）

### 状态类型与节点注册（L22–L32）

```python
def build_resume_graph():
    builder = StateGraph(ResumeState)

    builder.add_node("upload_to_minio",    upload_to_minio_node)
    builder.add_node("download_pdf",       download_pdf_node)
    builder.add_node("extract_text",       extract_text_node)
    builder.add_node("extract_structured", extract_structured_node)
    builder.add_node("run_six_dimensions", run_six_dimensions_node)
    builder.add_node("diagnose_issues",    diagnose_issues_node)
    builder.add_node("generate_summary",   generate_summary_node)
    builder.add_node("save_results",       save_results_node)
```

`StateGraph(ResumeState)` 只负责声明 channel；它不会在编译时检查每个节点是否真的写入了所有字段。节点名（字符串）是图内部的路由标识，节点函数是实际执行体。两者解耦的好处是可以在测试里替换函数，坏处是拼写错误只能在运行时暴露。

### 固定边（L35–L50）

```python
builder.add_edge(START, "upload_to_minio")
builder.add_edge("upload_to_minio", "download_pdf")
builder.add_edge("download_pdf", "extract_text")
builder.add_edge("extract_text", "extract_structured")
builder.add_edge("extract_structured", "run_six_dimensions")
builder.add_edge("run_six_dimensions", "diagnose_issues")
builder.add_edge("diagnose_issues", "generate_summary")
builder.add_edge("generate_summary", "save_results")
builder.add_edge("save_results", END)
```

执行顺序就是代码里的顺序。没有 `add_conditional_edges`，所以不存在“解析失败就跳过评审”这种分支；任何一个节点抛异常，整张图立即中止：

- `extract_text_node` 的 PDF 异常会 `raise`（L123–L126）；
- `save_results_node` 的数据库异常会 `rollback` 后 `raise`（L570–L573）；
- `extract_structured`、六维度、诊断、总结内部的 LLM 失败大多被节点自己捕获并降级，不会让图中止。

### 编译（L52–L53）

```python
    return builder.compile()
```

没有传 `checkpointer`。这意味着：

1. `graph.ainvoke(state, config)` 每次都是一次性执行；
2. `configurable.thread_id` 不会保存任何 checkpoint；
3. 失败后不能“从断点继续”，只能重新跑完整图；
4. 图对象本身不持有每次请求的状态，可以被多请求复用（但要注意节点里的全局/共享资源）。

## 调用方如何使用这张图

### API 路径（`v1/resume.py`）

`v1/resume.py` 用线程本地变量缓存图实例（L20–L28）：

```python
_graph_local = threading.local()

def _get_graph():
    if not hasattr(_graph_local, "graph"):
        _graph_local.graph = build_resume_graph()
    return _graph_local.graph
```

上传接口构造初始 State 后，用 `asyncio.create_task(graph.ainvoke(...))` 后台执行（L148），并持有任务强引用、注册完成回调。这里的 `config` 带 `thread_id` 和 Langfuse 回调，但图没有 checkpointer，`thread_id` 只用于追踪元数据，不会写 checkpoint 表。

### Orchestrator 路径

`core/orchestrator.py` 首次用到 RESUME 时懒加载 `build_resume_graph()` 并缓存（L66–L69）。它传入的 initial_state 至少包含：

```python
{
    "messages": [HumanMessage(content=request.user_message)],
    "student_id": request.student_id,
    "tenant_id": request.tenant_id,
    "session_id": request.session_id,
    **request.context,
}
```

`context` 里需要带 `review_id`、`pdf_local_path` 等 resume 必需字段；否则节点里的 `state["review_id"]`/`state["pdf_local_path"]` 会 `KeyError`。也就是说，这张图虽然能从 Orchestrator 调，但它不是“只给一句话就能审简历”的图，前置的 PDF 上传和数据库记录必须由 API 完成。

## 执行前状态 → 执行后状态

### 执行前

最小可用初始 State（按 API 的实现）：

```python
{
    "messages": [],
    "student_id": "...",
    "tenant_id": "...",
    "review_id": "uuid",
    "pdf_minio_path": "",
    "pdf_local_path": "tmp/xxx_upload.pdf",
    "raw_text": "",
    "page_count": 0,
    "structured": None,
    "dimension_scores": [],
    "weighted_score": 0.0,
    "issues": [],
    "summary": None,
    "fallback_used": False,
    "structured_output": None,
}
```

### 执行后

正常路径下，最终 State 至少包含：

- `raw_text`：PDF 全文，页间用 `---PAGE BREAK---` 分隔；
- `page_count`：页数；
- `structured`：`ResumeStructured.model_dump()`；
- `dimension_scores`：6 个 dict；
- `weighted_score`：0–100 的加权分；
- `issues`：已排序的诊断列表；
- `summary`：`ResumeSummary.model_dump()`；
- `structured_output`：供上层直接读取的汇总；
- `fallback_used=False`。

### 异常路径

| 异常位置 | 图的行为 | 调用方感知 |
|---|---|---|
| PDF 打不开/解析失败 | `extract_text_node` 抛异常，图中止 | API 后台回调标 failed；Orchestrator 捕获成失败响应 |
| 结构化提取两次失败 | 节点内部降级，图继续 | `structured.name="未能提取"`，上层仍 success |
| 六维度单维度失败 | 该维度降级 50 分，图继续 | `weighted_score` 被拉低 |
| 诊断失败 | 用维度 issues 兜底，图继续 | `issues` 全 medium |
| 总结失败 | 固定文案兜底，图继续 | `summary` 仍存在 |
| 数据库 UPDATE 失败 | `save_results` 抛异常，图中止 | API 回调标 failed；临时文件可能已被清理或未清理 |

注意：`save_results_node` 的 UPDATE 如果 `WHERE id = :review_id` 没有命中任何行，SQL 不会报错，`commit` 也会成功。按代码推导，此时图仍返回成功、`structured_output` 也生成，但数据库里没有结果。这是“UPDATE 不检查 rowcount”的隐患。

## 模块自测（L56–L65）

```python
if __name__ == '__main__':
    g = build_resume_graph()
    nodes = [
        n for n in g.get_graph().nodes
        if n not in ("__start__", "__end__")
    ]
    print("图编译成功:", g is not None)
    print("节点数:", len(nodes))
    print("节点:", nodes)
```

这段只验证“图能编译、节点数对不对”，不执行节点，也不检查边是否按预期连接。要验证拓扑，需要进一步读 `g.get_graph().edges` 或跑一个假 State。

## 设计取舍

| 设计 | 好处 | 代价 |
|---|---|---|
| 无分支直线 | 逻辑简单、易调试、每步职责单一 | 无法跳过失败步骤；PDF 解析失败就没有任何评审结果 |
| 无 checkpointer | 不写 checkpoint 表、开销低 | 不能断点恢复；重试要全量重跑，LLM 调用重复计费 |
| 节点内部降级 | 局部失败不拖垮整图 | 降级信息不统一，`fallback_used` 失真 |
| 固定 8 节点 | 流程可预测、报告结构稳定 | 想加“OCR/扫描件处理”必须改图 |

## 面试题

### 题 1 · 为什么 resume 图不传 checkpointer，而 interview 图要传？

**面试官问法。** `build_resume_graph()` 最后是 `builder.compile()`，`build_interview_graph()` 是 `builder.compile(checkpointer=get_memory_saver("interview"))`。同样都是 Agent，为什么一个不要断点、一个必须要？如果给 resume 也加 checkpointer，会改变什么？

**口述答案。** resume 是一次性批处理：上传 PDF 后从头跑到尾，中间不需要用户输入，失败就整单重跑。interview 是多轮对话：每次 HTTP 请求只带一条新消息，必须靠 checkpointer 按 `thread_id` 恢复前一轮的 22 个字段。给 resume 加 checkpointer 不会改变业务结果，但会多写 checkpoint 表、增加序列化开销，并让“重试”可能复用旧状态，反而要处理幂等。

**展开推导。**

1. resume 的 API 用 `asyncio.create_task` 后台跑（`v1/resume.py` L148），前端轮询数据库，不依赖图状态。
2. interview 的 `/chat` 只传 `messages` + 三个 ID（`v1/interview.py` L305–L314），完整 State 由 checkpointer 恢复。
3. resume 图没有 `interrupt`，也没有“等用户下一步”的节点；所有输入在 initial_state 里已经齐了。
4. interview 图每轮都要读上一轮的 `current_stage`、`question_bank`、`followup_count` 等，不持久化就无法继续。
5. 给 resume 加 checkpointer 后，`thread_id` 相同会命中上一次的 checkpoint；如果重试时 initial_state 只传了部分字段，旧字段可能残留，需要显式覆盖。

| 维度 | resume | interview |
|---|---|---|
| 交互 | 一次性 | 多轮 |
| 状态来源 | initial_state 全量 | checkpointer + 增量 |
| 失败恢复 | 整单重跑 | 从上一轮继续 |
| checkpointer | 不需要 | 必须 |

**递进追问。**

**追问 1 · 没有 checkpointer，`config` 里的 `thread_id` 还有用吗？** 对图执行本身没用；它仍会出现在 Langfuse 的 metadata/回调里，用于把一次审查的 trace 串起来。resume API 也不依赖图状态取结果，而是轮询 `resume_reviews` 表。

**追问 2 · 如果 resume 也要支持“失败后从中间继续”，最小改动是什么？** 编译时传 checkpointer，并给图一个稳定的 `thread_id`；同时每个节点要幂等（尤其是 `save_results` 的 UPDATE 和临时文件清理），否则重放会重复写/重复删。

**常见误答。** “所有 LangGraph 都必须有 checkpointer。” 不是；checkpointer 解决的是跨调用恢复，不是图执行的必要条件。

### 题 2 · 8 个节点里，哪一个失败会让整张图中止？为什么其他节点失败还能继续？

**面试官问法。** 六维度 LLM 失败、诊断 LLM 失败、总结 LLM 失败、PDF 解析失败、数据库 UPDATE 失败，这五种情况分别会让图继续还是中止？依据是哪几行代码？如果产品要求“PDF 解析失败也要返回一个 0 分报告”，应该改哪里？

**口述答案。** PDF 解析失败和数据库 UPDATE 失败会让图中止；六维度、诊断、总结失败都在节点内部捕获并降级，图继续。依据是 `extract_text_node` 的 `raise`（L123–L126）和 `save_results_node` 的 `raise`（L570–L573）；其他节点在 `except` 里返回兜底值。要让 PDF 解析失败也出报告，需要把 `extract_text_node` 的异常转成 `raw_text=""` 并继续，同时让后续节点能处理空文本。

**展开推导。**

1. `extract_text_node` 捕获异常后只记日志，然后 `raise`；没有兜底文本。
2. `extract_structured_node` 两次失败后构造 `ResumeStructured(name="未能提取")`，返回而不是抛。
3. `run_six_dimensions_node` 每个维度独立 try；单维度两次失败返回 `_empty_dimension_score`，`asyncio.gather` 不会因单维度异常整体失败（因为异常在子协程内被吃掉）。
4. `diagnose_issues_node` 的 Think 失败被捕获；结构化诊断失败则用维度 issues 兜底。
5. `generate_summary_node` 两次失败用固定 dict 兜底。
6. `save_results_node` 的 DB 异常 `rollback` 后 `raise`，图中止。

| 失败点 | 是否中止 | 证据 |
|---|---|---|
| PDF 解析 | 是 | L123–L126 |
| 结构化提取 | 否 | L165–L167 |
| 六维度单维度 | 否 | L247–L250 |
| 诊断 | 否 | L417–L428 |
| 总结 | 否 | L500–L508 |
| 数据库 UPDATE | 是 | L570–L573 |

**递进追问。**

**追问 1 · 为什么 `asyncio.gather` 不会因为一个维度失败而取消其他维度？** 因为 `review_one_dimension` 内部已经把异常捕获并返回兜底 dict；`gather` 看到的是正常返回值。如果异常漏出子协程，`gather` 默认会把异常抛给调用方，其他任务的结果可能被丢弃。

**追问 2 · 数据库失败后临时文件会被清理吗？** `save_results_node` 先执行 DB 操作，失败就 `raise`，后面的 `os.remove` 不会执行；但 API 的 `_on_task_done` 回调也会尝试清理 `tmp_path`，所以最终是否残留取决于回调是否执行成功。两条清理路径重复，不是一个单一责任。

**常见误答。** “节点里都有 try/except，所以图永远不会失败。” 只有部分节点做了局部降级；PDF 和数据库是故意向上抛的。

### 题 3 · 如果调整边的顺序，比如把 `diagnose_issues` 放到 `run_six_dimensions` 前面，会发生什么？

**面试官问法。** 当前边是 `extract_structured → run_six_dimensions → diagnose_issues → generate_summary`。如果把 `diagnose_issues` 挪到六维度之前，代码能编译吗？运行时会怎样？`weighted_score` 和 `issues` 会变成什么？

**口述答案。** 能编译，因为节点签名和 State 类型没有变；但运行结果会退化。`diagnose_issues` 读 `dimension_scores` 时还是空列表，`raw_issues_text` 变成“（暂无）”，诊断只能基于原文和结构化摘要生成，丢失六维度已发现的问题。随后 `run_six_dimensions` 再算分，`generate_summary` 仍能拿到分数和 issues，但 issues 与维度问题不再对应。

**展开推导。**

1. `diagnose_issues_node` 在 L330 读 `state.get("dimension_scores", [])`；顺序提前时该字段是初始空列表。
2. L337–L342 汇总 `all_raw_issues` 为空，`raw_issues_text="（暂无）"`。
3. Think Prompt 的 `dimension_scores_summary` 为空，宏观分析缺少维度输入。
4. 结构化诊断仍可基于 `raw_text[:3000]` 和 `structured_summary` 生成，但问题覆盖度和优先级判断会变差。
5. `generate_summary` 仍读得到 `weighted_score`（六维度已跑）和 `issues`，不会崩，但 `high_issues` 与六维度问题可能重复或矛盾。

| 顺序 | `dimension_scores` 进入诊断时 | 诊断质量 |
|---|---|---|
| 当前顺序 | 6 条 | 有维度问题可汇总 |
| 提前诊断 | `[]` | 仅靠原文/摘要 |
| 诊断后置到总结后 | 有，但总结已生成 | 总结拿不到 issues |

**递进追问。**

**追问 1 · 编译期能发现这种顺序错误吗？** 不能。`StateGraph` 只检查节点名和边引用是否存在，不检查数据依赖；`TypedDict` 也不表达“必须先写后读”。

**追问 2 · 怎么在测试里防止这种回归？** 用假 LLM 跑整图，断言 `diagnose` 节点执行时 `dimension_scores` 非空，或直接检查边顺序/拓扑；也可以给节点加前置条件断言。

**常见误答。** “边只是控制顺序，字段反正都在 State 里，什么时候读都一样。” State 是增量合并的，读到的是“当前时刻”的值，顺序决定可见性。
