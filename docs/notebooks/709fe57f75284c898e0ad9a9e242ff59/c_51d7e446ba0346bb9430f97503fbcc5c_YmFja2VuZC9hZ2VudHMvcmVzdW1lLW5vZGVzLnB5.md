# backend/agents/resume/nodes.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/resume/nodes.py`，共 793 行。它是简历审查 Agent 的全部节点实现，可分成四段：

1. **基础节点**（L24–L175）：上传/下载空跑、PDF 文本提取、LLM 结构化提取；
2. **六维度评审**（L183–L306）：6 路并发 LLM、加权综合分、维度降级；
3. **诊断与总结**（L327–L512）：Think 宏观分析、逐条问题诊断、整体评价；
4. **持久化与自测**（L523–L793）：UPDATE `resume_reviews`、清理临时文件、四组离线自测。

前置知识：`fitz`（PyMuPDF）的 page/block 读取、`asyncio.get_running_loop().run_in_executor`、`asyncio.gather`、Pydantic 结构化输出、SQLAlchemy `text()` 与 JSONB 列。

这张图的节点没有分支，按 `graph.py` 的固定顺序执行。每个节点返回 dict，LangGraph 将其合并进 `ResumeState`。外部 LLM/DB 的真实行为未实测；涉及模型返回、SQL 驱动和并发调度的结论按代码推导。

## 导入与常量（L3–L19）

```python
import asyncio
from langchain_core.messages import HumanMessage, SystemMessage
from backend.agents.resume.state import (
    ResumeState, ResumeStructured, DimensionScore)
from backend.agents.resume.prompts import (
    SYSTEM_PROMPT, EXTRACT_STRUCTURED_PROMPT, DIMENSION_REVIEW_PROMPTS)
from backend.core.llm_factory import get_structured_llm
from backend.core.logger import get_logger
```

L313–L322 在文件中部又补了 `get_llm`、`IssueList`、`ResumeSummary` 等导入，说明这个文件是分阶段写成的；功能上不影响执行，但阅读时要意识到下面的诊断/总结节点依赖这些“后半段导入”。

## 节点① upload_to_minio 与节点② download_pdf（L24–L41）

```python
async def upload_to_minio_node(state: ResumeState) -> dict:
    logger.info("upload_to_minio.skip", review_id=state["review_id"],
                reason="local_mode")
    return {}
```

两个节点都是空跑，只记日志：

- `upload_to_minio`：注释说文件已在本地临时路径，不需要上传对象存储；
- `download_pdf`：文件已在 `pdf_local_path`，不需要从对象存储下载。

它们保留了未来接入 OSS/S3 的位置。返回 `{}` 表示“不更新任何 State 字段”，流程继续。注意 `state["review_id"]` 是硬下标，如果 Orchestrator 调 resume 时 context 没带 `review_id`，这两个节点会先 `KeyError`。

## 节点③ extract_text（L45–L126）

### 同步解析 `_sync_extract_text`（L45–L97）

```python
def _sync_extract_text(pdf_path: str) -> dict:
    import fitz
    all_text_parts = []
    with fitz.open(pdf_path) as doc:
        page_count = len(doc)
        for page in doc:
            blocks = page.get_text("blocks")
            text_blocks = [b for b in blocks if b[6] == 0]
            if not text_blocks:
                continue
            sorted_blocks = sorted(
                text_blocks,
                key=lambda b: (round(b[1], 1), b[0])
            )
            page_text = "\n".join(
                b[4].strip() for b in sorted_blocks if b[4].strip())
            all_text_parts.append(page_text)
    raw_text = "\n\n---PAGE BREAK---\n\n".join(all_text_parts)
    return {"raw_text": raw_text, "page_count": page_count}
```

关键点：

1. `fitz.open(pdf_path)` 用上下文管理器，异常时释放文件句柄；
2. `page.get_text("blocks")` 每块是 7 元组 `(x0,y0,x1,y1,text,block_no,block_type)`；
3. `b[6] == 0` 只保留文字块，过滤图片块；
4. 排序键 `(round(b[1], 1), b[0])`：先按纵坐标，再按横坐标；`round` 消除同一行文本的微小 y 差异；
5. 页与页之间插入 `---PAGE BREAK---`，方便后续 LLM 识别分页；
6. 注释明确“不考虑分栏”，IT 简历通常单栏；双栏简历可能读成左右交错。

### 异步包装 `extract_text_node`（L100–L126）

```python
async def extract_text_node(state: ResumeState) -> dict:
    pdf_path = state["pdf_local_path"]
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None, _sync_extract_text, pdf_path)
        raw_text = result["raw_text"]
        page_count = result["page_count"]
        if len(raw_text.strip()) < 200:
            logger.warning("extract_text.text_too_short",
                           text_length=len(raw_text.strip()))
        return {"raw_text": raw_text, "page_count": page_count}
    except Exception as e:
        logger.error("extract_text.failed", error=str(e))
        raise
```

**执行前**：`pdf_local_path` 指向 API 暂存的 PDF。
**执行中**：同步阻塞解析放到默认线程池，避免卡住事件循环。
**执行后**：写入 `raw_text`、`page_count`。
**异常**：任何解析异常只记日志后 `raise`，图中止；没有“空文本继续”的降级。

`<200` 字符只告警，不改变流程。扫描件/图片 PDF 会得到几乎空的 `raw_text`，后续结构化提取仍会调用 LLM，但输入几乎是空的；LLM 可能返回 `name="未能提取"` 或空字段。

## 节点④ extract_structured（L130–L175）

```python
raw_text = state["raw_text"]
text_for_llm = raw_text[:4000] if len(raw_text) > 4000 else raw_text
prompt = EXTRACT_STRUCTURED_PROMPT.format(resume_text=text_for_llm)

structured_llm = get_structured_llm("resume", ResumeStructured)
structured_dict = None
for attempt in range(2):
    try:
        result = await structured_llm.ainvoke([
            SystemMessage(content=SYSTEM_PROMPT),
            HumanMessage(content=prompt),
        ])
        if result is None:
            raise ValueError("structured output returned None")
        structured_dict = result.model_dump()
        break
    except Exception as e:
        if attempt == 0:
            logger.warning("extract_structured.retry", error=str(e))
            await asyncio.sleep(1)
        else:
            logger.warning("extract_structured.failed", error=str(e))

if structured_dict is None:
    structured_dict = ResumeStructured(name="未能提取").model_dump()
return {"structured": structured_dict}
```

**执行前**：`raw_text` 非空（至少 API 传了）。
**参数来源**：`raw_text[:4000]`，防止超长简历撑爆上下文。
**重试**：最多 2 次；第一次失败等 1 秒；第二次失败不抛。
**降级**：两次都失败，构造 `ResumeStructured(name="未能提取")`，其余字段用默认值（空列表/空串）。
**返回**：`{"structured": dict}`。

注意：`result is None` 被当成异常处理，这是针对 DeepSeek 偶发返回无效 JSON 的防御；是否真的会返回 None 取决于模型和 LangChain 适配层，按代码推导。

## 六维度定义与加权（L183–L196）

```python
SIX_DIMENSIONS = [
    {"key": "project_depth",  "name": "项目深度",   "weight": 0.30,
     "focus": "项目描述是否有量化数据、技术选型理由、个人贡献、难点解决"},
    {"key": "tech_match",     "name": "技术匹配度", "weight": 0.25,
     "focus": "技术栈是否与目标岗位匹配，技能描述是否有层次"},
    {"key": "expression",     "name": "表达规范性", "weight": 0.15,
     "focus": "动词开头、STAR 结构、无错别字、无主语省略歧义"},
    {"key": "structure",      "name": "简历结构",   "weight": 0.15,
     "focus": "模块完整性、排版逻辑、信息密度、重要内容是否放前面"},
    {"key": "quantification", "name": "量化程度",   "weight": 0.10,
     "focus": "性能指标、用户量、优化幅度等量化数据的使用情况"},
    {"key": "authenticity",   "name": "真实可信度", "weight": 0.05,
     "focus": "表述是否夸大、技术深度描述是否与经验年限匹配、时间线是否合理"},
]
```

权重和为 1.0。这个列表同时是：

- Prompt 路由表：`DIMENSION_REVIEW_PROMPTS.get(dim["key"])`；
- 评分元数据来源：`dimension`、`weight`、`key`；
- 前端展示的维度顺序。

如果新增一个维度，必须同时改 `prompts.py` 的 dict，否则 `get` 返回空串，该维度直接走 `_empty_dimension_score` 降级。

## 节点⑤ run_six_dimensions（L202–L268）

### 单个维度评审（L210–L250）

```python
async def review_one_dimension(dim: dict) -> dict:
    prompt_template = DIMENSION_REVIEW_PROMPTS.get(dim["key"], "")
    if not prompt_template:
        return _empty_dimension_score(dim)
    prompt = prompt_template.format(
        resume_text=state["raw_text"][:3000],
        structured_summary=structured_summary,
        focus=dim["focus"],
    )
    for attempt in range(2):
        try:
            structured_llm = get_structured_llm("resume", DimensionScore)
            result: DimensionScore = await structured_llm.ainvoke([
                SystemMessage(content=SYSTEM_PROMPT),
                HumanMessage(content=prompt),
            ])
            if result is None:
                raise ValueError("structured output returned None")
            d = result.model_dump()
            d["dimension"] = dim["name"]
            d["weight"] = dim["weight"]
            d["key"] = dim["key"]
            return d
        except Exception as e:
            if attempt == 0:
                await asyncio.sleep(1)
            else:
                return _empty_dimension_score(dim)
```

**执行前**：`structured`（可能为空 dict）、`raw_text`。
**参数来源**：`focus` 来自 `SIX_DIMENSIONS`；`structured_summary` 来自 `_build_structured_summary`；`resume_text` 取 `raw_text[:3000]`。
**并发**：外层 L253–L254 用 `asyncio.gather` 同时跑 6 个维度。
**降级**：单维度两次失败返回 50 分 + “建议人工复核”，不影响其他维度。

### 汇总与加权（L256–L268）

```python
tasks = [review_one_dimension(dim) for dim in SIX_DIMENSIONS]
dimension_scores = await asyncio.gather(*tasks)

weighted_score = sum(d["score"] * d["weight"] for d in dimension_scores)
return {
    "dimension_scores": dimension_scores,
    "weighted_score": round(weighted_score, 2),
}
```

`dimension_scores` 顺序与 `SIX_DIMENSIONS` 一致。`weighted_score` 落在 0–100（前提是每个 `score` 也在 0–100；Schema 没有范围约束，模型返回 120 会拉高总分）。

### 辅助函数（L272–L306）

`_build_structured_summary` 只取：

- 姓名；
- 求职意向；
- 第一条教育经历（学校/专业/学历）；
- 前 10 个技能；
- 项目数量和前 3 个项目名；
- 工作经历段数。

它刻意省略项目描述、工作描述和证书，目的是给 6 个并发 Prompt 一个短摘要，省 token。代价是：项目细节只能靠 `resume_text[:3000]` 原文，结构化摘要无法补足。

`_empty_dimension_score` 返回 50 分、`issues=["该维度评审失败，建议人工复核"]`、空建议。它没有 `fallback_used` 标记。

## 节点⑥ diagnose_issues（L327–L442）

### 汇总原始问题（L330–L343）

```python
dimension_scores = state.get("dimension_scores", [])
for dim in dimension_scores:
    for issue_text in dim.get("issues", []):
        all_raw_issues.append(f"[{dim['dimension']}] {issue_text}")
raw_issues_text = "\n".join(f"- {i}" for i in all_raw_issues) or "（暂无）"
```

每个问题前加维度名，方便诊断 Prompt 判断归属。六维度全部降级时，`raw_issues` 会有 6 条“该维度评审失败，建议人工复核”。

### Think 前置分析（L345–L393）

```python
dimension_scores_summary = "\n".join(
    f"- {d['dimension']}：{d['score']}分"
    f" — 问题：{', '.join(d.get('issues', [])[:2])}"
    for d in dimension_scores
)
think_prompt = DIAGNOSE_THINK_PROMPT.format(
    dimension_scores_summary=dimension_scores_summary,
    raw_issues=raw_issues_text,
)
think_llm = get_llm("resume", temperature=0)
think_resp = await think_llm.ainvoke([HumanMessage(content=think_prompt)])
reasoning_trace = (
    think_resp.text
    if hasattr(think_resp, "text") and not callable(think_resp.text)
    else str(think_resp.content)
).strip()
```

- 用普通 LLM（非结构化），温度 0；
- 兼容 `AIMessage.text` 是属性/方法/不存在三种情况；
- Think 失败被 `except` 吞掉，`reasoning_trace=""`，主诊断继续。

### 结构化诊断（L395–L428）

```python
think_context = f"\n\n【诊断前宏观分析】\n{reasoning_trace}" if reasoning_trace else ""
prompt = DIAGNOSE_ISSUES_PROMPT.format(
    resume_text=raw_text[:3000],
    structured_summary=_build_structured_summary(structured),
    raw_issues=raw_issues_text,
) + think_context

try:
    structured_llm = get_structured_llm("resume", IssueList)
    result = await structured_llm.ainvoke([
        SystemMessage(content=SYSTEM_PROMPT),
        HumanMessage(content=prompt),
    ])
    if result is None:
        raise ValueError("structured output returned None")
    issues = [item.model_dump() for item in result.items]
except Exception as e:
    issues = [
        {"priority": "medium",
         "dimension": dim["dimension"],
         "description": issue,
         "location": "简历全文",
         "suggestion": "请参考评审建议修改"}
        for dim in dimension_scores
        for issue in dim.get("issues", [])
    ]
```

**降级策略**：结构化诊断失败时，把六维度已有的 issues 摊平成 `medium` 问题，位置统一“简历全文”，建议统一“请参考评审建议修改”。它不会丢问题，但会丢失优先级和精确定位。

### 排序（L430–L442）

```python
priority_order = {"high": 0, "medium": 1, "low": 2}
issues.sort(key=lambda x: priority_order.get(
    x.get("priority", "low")
))
return {"issues": issues}
```

排序使用 `dict.get`，但没有给 `priority_order.get` 提供默认值。如果 LLM 返回 `"HIGH"`（未在 Prompt 约束下仍可能），key 变成 `None`；多个元素排序时 Python 3 可能抛 `TypeError: '<' not supported between instances of 'NoneType' and 'int'`。Schema 的 `priority: str` 没有枚举约束，这是潜在风险。

## 节点⑦ generate_summary（L448–L512）

```python
high_issues = [
    i["description"] for i in issues if i.get("priority") == "high"
][:5]
high_issues_text = "\n".join(f"- {i}" for i in high_issues) or "（无高优先级问题）"
scores_text = "\n".join(
    f"- {d['dimension']}：{d['score']}分（权重{int(d['weight'] * 100)}%）"
    for d in dimension_scores
)
prompt = GENERATE_SUMMARY_PROMPT.format(
    structured_summary=_build_structured_summary(structured),
    scores_summary=scores_text,
    weighted_score=round(weighted_score, 1),
    high_issues=high_issues_text,
    target_position=structured.get("target_position", "后端开发"),
)
structured_llm = get_structured_llm("resume", ResumeSummary)
```

**输入**：结构化摘要、六维度分数、加权总分、前 5 条 high 问题、目标岗位。
**重试**：2 次，第一次失败等 1 秒。
**降级**：

```python
summary_dict = {
    "highlights": ["简历内容已完整提交"],
    "core_improvements": high_issues[:2] if high_issues else ["请参考各维度建议修改"],
    "overall_comment": f"综合评分 {round(weighted_score, 1)} 分，请参考各维度详细反馈。",
    "fit_assessment": "与目标岗位匹配度评估暂不可用",
}
```

它保留了分数和 high 问题，但亮点/匹配度是模板化文本。`target_position` 缺失时默认“后端开发”。

## 节点⑧ save_results（L523–L581）

### 汇总 structured_output（L525–L535）

```python
structured_output = {
    "review_id": review_id,
    "student_id": state["student_id"],
    "structured": state.get("structured"),
    "weighted_score": state.get("weighted_score", 0),
    "dimension_scores": state.get("dimension_scores", []),
    "issues": state.get("issues", []),
    "summary": state.get("summary"),
}
```

这是给 Orchestrator/API 直接读的完整结果；Pipeline 用它拿 `review_id` 和 `weighted_score`。

### 写库（L537–L573）

```python
async with AsyncSessionLocal() as session:
    try:
        await session.execute(
            text("""UPDATE resume_reviews
                    SET structured_data = :structured_data,
                        scores          = :scores,
                        issues          = :issues,
                        summary         = :summary,
                        status          = 'done',
                        updated_at      = NOW()
                    WHERE id = :review_id """),
            {
                "structured_data": json.dumps(state.get("structured"), ensure_ascii=False),
                "scores": json.dumps({
                    "dimension_scores": state.get("dimension_scores", []),
                    "weighted_score": state.get("weighted_score", 0)
                }, ensure_ascii=False),
                "issues": json.dumps(state.get("issues", []), ensure_ascii=False),
                "summary": json.dumps(state.get("summary"), ensure_ascii=False),
                "review_id": review_id,
            },
        )
        await session.commit()
    except Exception as e:
        await session.rollback()
        logger.error("save_results.db_failed", error=str(e))
        raise
```

关键点：

1. 这是 **UPDATE**，不是 INSERT；记录必须由 API 在上传时先插入（`v1/resume.py` L87–L96）。
2. 没有检查 `rowcount`；`review_id` 不存在时 SQL 不报错，`commit` 成功，图仍返回成功。
3. JSONB 列用 `json.dumps(..., ensure_ascii=False)` 保留中文；列类型转换由数据库驱动完成。
4. 失败时 `rollback` 后 `raise`，图中止；API 后台回调会尝试把 `processing` 标成 `failed`。

### 清理临时文件与返回（L575–L581）

```python
local_path = state.get("pdf_local_path", "")
if local_path and os.path.exists(local_path):
    os.remove(local_path)
    logger.info("save_results.tmp_cleaned", path=local_path)

return {"fallback_used": False, "structured_output": structured_output}
```

清理失败没有 try/except；如果 `os.remove` 抛 `OSError`（权限/占用），图会在最后一步失败，尽管数据库已经 `commit`。此时记录是 `done`，但图报错，API 回调可能会把已 `done` 的记录再标 `failed` 吗？`_mark_review_failed` 的 WHERE 条件是 `status='processing'`（`v1/resume.py` L45），所以不会覆盖 `done`；最终表现为“数据已写入但任务回调报错”。

## 降级与失败路径总表

| 阶段 | 失败条件 | 节点行为 | State 结果 | 图是否继续 |
|---|---|---|---|---|
| PDF 解析 | 打不开/损坏 | 记日志后 `raise` | 无更新 | 否 |
| 结构化提取 | 2 次 LLM 失败 | `ResumeStructured(name="未能提取")` | 空简历 | 是 |
| 单维度评审 | 2 次 LLM 失败 | 50 分 + 人工复核 | 该维度低分 | 是 |
| 维度 Prompt 缺失 | key 不在 dict | 直接 50 分 | 该维度降级 | 是 |
| Think | LLM 失败 | 空分析 | 无 | 是 |
| 诊断 | LLM 失败 | 维度问题转 medium | 有 issues | 是 |
| 总结 | 2 次 LLM 失败 | 固定评价 dict | 有 summary | 是 |
| 落库 | SQL 异常 | rollback + `raise` | 无 | 否 |
| 删临时文件 | `OSError` | 未捕获 | 无 | 否 |

## 离线自测（L584–L793）

文件末尾有四组自测，默认大多被注释掉：

1. `check_extract_structured`：真实读取 PDF + 真实 LLM，验证文本和结构化字段；
2. `check_six_dimensions_fake`：用 `FakeLLM` 替换 `get_structured_llm`，验证并发计时和全失败降级；
3. `check_diagnose_and_summary_fake`：用 `FakeThink`/`FakeStructured` 验证优先级排序、诊断降级、总结成功；
4. `save_results` 自测：需要 PostgreSQL，先插入一条 `processing` 记录再调用节点。

它们通过 `global get_structured_llm` 覆盖模块级函数，属于“猴子补丁”式测试；不会影响生产代码，但也说明这些节点对 LLM 工厂是硬依赖，测试时必须替换。

## 面试题

### 题 1 · 六维度全失败时，`weighted_score` 是多少？这个分数会怎样影响 Pipeline？

**面试官问法。** 假设 6 个维度的 LLM 全部失败，`_empty_dimension_score` 每个都给 50 分，权重和为 1.0。`weighted_score` 是多少？Orchestrator 的 `job_preparation` Pipeline 会用这个分数做什么判断？如果简历因此被跳过面试，调用方能从 `success` 看出来吗？

**口述答案。** 6 × 50 × 对应权重相加 = 50 分。Pipeline 在 `_run_pipeline` 里检查 `score < 60`，50 分会 `break`，不进入面试。顶层 `success` 仍然是 True（简历步骤成功），调用方只看 `success` 会以为流程正常，实际上面试被跳过。

**展开推导。**

1. `_empty_dimension_score` 返回 `score=50`，权重保留 `dim["weight"]`。
2. `weighted_score = 0.30*50 + 0.25*50 + 0.15*50 + 0.15*50 + 0.10*50 + 0.05*50 = 50.0`。
3. `run_six_dimensions_node` 返回 `round(50.0, 2)`。
4. Pipeline 的 `current_context[f"{agent_type.value}_result"]` 拿到 `structured_output`，取 `weighted_score`；50 < 60，`break`。
5. `_aggregate_pipeline` 的 `any_success` 为 True，顶层 `success=True`，但 `steps` 只有简历一步。

| 场景 | weighted_score | 面试 | 顶层 success |
|---|---|---|---|
| 全部失败 | 50.0 | 跳过 | True |
| 全部 80 | 80.0 | 进入 | True |
| 简历真实 55 | 55.0 | 跳过 | True |
| 简历节点异常 | 无 | 不进入 | False |

**递进追问。**

**追问 1 · 这个 50 分是“中性分”还是“及格分”？** 从 Pipeline 的 60 分门槛看，50 分是“不及格”，会直接阻断面试。它本意是“未知/待人工复核”，但 Pipeline 把它当成了真实低分。更好的做法是给降级单独标记，让 Pipeline 不因降级分跳过。

**追问 2 · 怎么让调用方区分“真实 50 分”和“降级 50 分”？** 需要在维度结果里加 `degraded=True`，或让 `weighted_score` 附带 `score_valid=False`；当前 `issues` 里的“该维度评审失败”只能靠文本匹配。

**常见误答。** “降级给 50 分，所以 Pipeline 会继续。” 60 分门槛下，50 分是阻断的。

### 题 2 · Think 阶段失败和主诊断失败，分别会发生什么？

**面试官问法。** `diagnose_issues_node` 先调 `DIAGNOSE_THINK_PROMPT`，再调 `DIAGNOSE_ISSUES_PROMPT`。如果 Think LLM 超时，主诊断还会跑吗？如果主诊断的结构化输出失败，最终 `issues` 是什么？两种情况 `fallback_used` 会变吗？

**口述答案。** Think 失败会被 L392–L393 捕获，`reasoning_trace` 保持空串，主诊断继续，只是少了“诊断前宏观分析”这段上下文。主诊断失败会被 L417 捕获，降级成把六维度 issues 摊平、统一 medium、位置“简历全文”。两种情况下 `fallback_used` 都不会变，仍是 `save_results` 写的 False。

**展开推导。**

1. Think 在 `try` 里，异常只 `logger.warning`，不 `raise`。
2. `think_context` 只有 `reasoning_trace` 非空时才拼接；空串时主 Prompt 不变。
3. 主诊断的 `try` 覆盖 `get_structured_llm`、`ainvoke`、`None` 检查、`model_dump`。
4. 失败后列表推导遍历 `dimension_scores` 的 `issues`，每个问题生成一条 medium。
5. 如果六维度也全失败，`dimension_scores` 里每个维度有一条“该维度评审失败”，最终 issues 是 6 条 medium。
6. 整个节点只返回 `{"issues": issues}`，没有降级标记。

| 失败点 | 主诊断 | 最终 issues | fallback_used |
|---|---|---|---|
| Think | 继续 | LLM 生成 | False |
| 主诊断 | 不执行 | 维度问题转 medium | False |
| 两者都失败 | 不执行 | 维度问题转 medium | False |

**递进追问。**

**追问 1 · 为什么 Think 要单独捕获，而不是和主诊断共用 try？** Think 是增强项，失败不应让主诊断也跳过；分开捕获可以保留主流程。代价是多一次 LLM 调用和一段可能无用的上下文。

**追问 2 · 主诊断降级后，排序还有意义吗？** 所有问题都是 medium，排序稳定但不改变顺序；`priority_order` 仍能工作，因为没有 high/low 混排。

**常见误答。** “Think 失败会直接返回空 issues。” 不会，Think 只是前置分析，主诊断仍会执行。

### 题 3 · `save_results` 的数据库 UPDATE 为什么可能“成功但没写入”？

**面试官问法。** `save_results_node` 用 `UPDATE resume_reviews ... WHERE id = :review_id`，然后 `commit`。如果 `review_id` 不存在，SQL 会报错吗？节点会返回什么？API 最终看到的状态是什么？临时文件会被删吗？

**口述答案。** SQL 不会报错；UPDATE 匹配 0 行也是成功语句，`commit` 正常。节点会返回 `fallback_used=False` 和完整的 `structured_output`，图继续；API 的后台任务看到图成功，不会把记录标 failed。临时文件会被删除（L576–L579）。最终数据库里没有结果，但调用方以为成功。

**展开推导。**

1. `review_id` 来自 initial_state，正常情况下 API 已插入对应行。
2. SQLAlchemy `session.execute(text(...))` 不检查 `rowcount`；0 行更新不抛异常。
3. `commit()` 提交一个空事务，成功。
4. `logger.info("save_results.db_written")` 仍会打印，日志有误导性。
5. 随后清理 `pdf_local_path`，文件被删。
6. 返回 `structured_output`，Orchestrator/API 认为审查完成。

| review_id 状态 | UPDATE | commit | 节点返回 | 数据库 |
|---|---|---|---|---|
| 存在 | 1 行 | 成功 | 成功 | 已更新 |
| 不存在 | 0 行 | 成功 | 成功 | 无变化 |
| 类型不匹配 | 可能报错 | 回滚 | 抛异常 | 无变化 |

**递进追问。**

**追问 1 · 怎么修复？** 在 `session.execute` 后检查 `result.rowcount`，为 0 时 `raise` 或 INSERT；也可以把 UPDATE 改成 UPSERT（`INSERT ... ON CONFLICT (id) DO UPDATE`），但这需要补齐 `tenant_id/student_id` 等非空列。

**追问 2 · 为什么 API 的 `_on_task_done` 不能兜底？** 它只在任务抛异常/取消时标记 failed；UPDATE 0 行不抛异常，回调看到的是成功任务，不会标记。

**常见误答。** “SQL 的 UPDATE 没命中会报错。” 不会，UPDATE 是集合操作，0 行是合法结果。
