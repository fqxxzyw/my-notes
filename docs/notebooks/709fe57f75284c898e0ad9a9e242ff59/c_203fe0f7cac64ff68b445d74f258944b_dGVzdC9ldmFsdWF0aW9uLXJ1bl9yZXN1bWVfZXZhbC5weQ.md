# test/evaluation/run_resume_eval.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_resume_eval.py`，共 279 行。它让 AI 审查简历，并与专家标注对比，计算两个指标：

1. **Issue Recall（问题召回率）**：专家标注的问题中，AI 发现了多少；
2. **Score MAE（评分一致性）**：`|AI 综合分 - 专家综合分|` 的平均值。

前置条件：PostgreSQL 已启动（`save_results` 节点要写库）；`tmp/简历示例.pdf` 存在；`gold/resume_gold.json` 已准备；LLM 可用。

**安全前提（文件头 L24–27）。** `save_results` 节点执行完会删除 `pdf_local_path` 指向的文件；所以脚本先把原始简历复制成临时副本，再把副本路径传给图，避免误删用户简历。

## 加载 gold（L54–71）

```python
GOLD_FILE = "resume_gold.json"
RESUME_DIR = PROJECT_ROOT / "tmp"
```

每条 gold：

```json
{"resume_file": "简历示例.pdf", "expert_score": 78,
 "expert_issues": ["项目缺少量化指标", "..."]}
```

为空时 `sys.exit(0)`。

## 跑简历图（L75–102）

```python
graph = build_resume_graph()
initial_state = {
    "messages": [],
    "student_id": "eval_student",
    "tenant_id": "tenant_default",
    "review_id": str(uuid.uuid4()),   # 假 ID，UPDATE 空操作
    "pdf_minio_path": "",             # 本地模式，留空
    "pdf_local_path": pdf_path,       # 临时副本路径
}
state = await graph.ainvoke(initial_state)
```

**简历图无 interrupt、无 checkpointer**，一次跑完（resume/graph.py 也注明“一次性任务”）。
**随机 `review_id`。** `save_results` 按 review_id UPDATE 记录；随机 ID 匹配不到，相当于空操作，不会污染数据库。
**`pdf_minio_path=""`。** 本地模式跳过对象存储下载。

## 单个专家问题的判定（L106–131）

```python
llm = get_llm("resume", temperature=0)
prompt = f"""请判断以下专家发现的简历问题，是否被 AI 审查出来了。
（只要 AI 的问题列表中有一条与专家问题语义相同或相近，就算发现）
...
请只输出一个词：Yes 或 No"""
resp = await llm.ainvoke([HumanMessage(content=prompt)])
text = resp.content.strip().lower()
return "yes" in text
```

**判定。** 对每个专家问题单独问一次 LLM；AI 问题列表拼成 `- description` 文本。`"yes" in text` 对 `No` 不会误判（`no` 不含 `yes`），但 `Yesterday` 之类含 `yes` 的词理论上会误判；模型被要求只输出一个词，风险较低。

## Issue Recall（L135–156）

```python
agent_issues_text = "\n".join(
    f"- {item.get('description', '')}" for item in agent_issues
) or "（AI 未发现问题）"

for expert_issue in expert_issues:
    found = await judge_issue_found(expert_issue, agent_issues_text)
    ...
total = len(expert_issues)
recall = matched / total if total > 0 else 0.0
```

**逐条判定**，不是一次性比较整个列表；召回率 = 命中数 / 专家问题数。
**风险。** 如果 `agent_issues` 的元素不是 dict（例如字符串），`item.get` 会 `AttributeError`；当前 State 定义 `issues: list[dict]`。

## 主流程（L160–271）

```python
src_pdf = RESUME_DIR / resume_file
if not src_pdf.exists(): ...
tmp_pdf = RESUME_DIR / f"_eval_resume_{uuid.uuid4().hex}.pdf"
shutil.copy2(src_pdf, tmp_pdf)
try:
    state = await run_resume_graph(str(tmp_pdf))
except Exception as e:
    ...
    if tmp_pdf.exists(): os.remove(tmp_pdf)
    continue

weighted_score = state.get("weighted_score", 0)
agent_issues = state.get("issues", [])
dimension_scores = state.get("dimension_scores", [])
```

**为什么复制。** `save_results` 在图末尾 `os.remove(pdf_local_path)`（resume/nodes.py L575–579）；传原件会被删。副本命名带 UUID，避免并发冲突；图成功时由 `save_results` 删除，失败时脚本补删。

**指标。**

```python
recall, matched, n = await compute_issue_recall(expert_issues, agent_issues)
score_err = abs(weighted_score - expert_score)
...
avg_recall = sum(recalls) / len(recalls)
score_mae = sum(score_errors) / len(score_errors)
```

**聚合口径。** 每份简历的 recall 先算比例，再对简历等权平均；不是把所有问题混在一起按总数算。评分误差同理，每份简历等权。

**报告。**

```python
Issue Recall : avg_recall*100  ≥ 60%
Score MAE    : score_mae       ≤ 5.0
all_pass = avg_recall >= ISSUE_RECALL_TARGET and score_mae <= SCORE_MAE_TARGET
```

如果没有任何成功评估的简历，打印错误并 `return`，不输出结论。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| gold | 文件存在 | JSON 合法 | 简历条目；空则 exit 0 |
| 文件 | `tmp/<resume_file>` | 存在 | 复制成 `_eval_resume_<uuid>.pdf` |
| 图 | LLM、PDF、PG | 8 节点直线跑完 | `weighted_score/issues/dimension_scores` |
| Recall | 专家问题列表 | 每个问题 LLM Judge | 命中数/总数 |
| MAE | AI 分 vs 专家分 | 绝对差 | 每份误差 |
| 报告 | 平均 recall/MAE | 60%/5 分 | 达标/不达标，无退出码 |

## 面试题

### 题 1 · 为什么一定要复制简历文件？随机 `review_id` 有什么用？

**面试官问法。** `run_resume_graph` 传的是原文件还是副本？为什么？`save_results` 会做什么？如果直接传 `tmp/简历示例.pdf` 会怎样？随机 `review_id` 为什么能避免污染数据库？

**口述答案。** 传的是 `shutil.copy2` 出来的临时副本；因为 `save_results` 节点末尾会 `os.remove(pdf_local_path)`，传原件会把用户的简历删掉。随机 `review_id` 让 `save_results` 的 UPDATE 匹配不到任何记录，相当于空操作，不会把评估结果写进真实审查记录。

**展开推导。**

1. 图初始化时 `pdf_local_path` 指向副本。
2. `extract_text` 读副本。
3. `save_results` 先按 `review_id` UPDATE 数据库，再删除 `pdf_local_path`。
4. 随机 review_id → UPDATE 0 行，不污染数据。
5. 成功时副本被节点删除；异常时脚本 `os.remove` 补删。

| 传入 | 结果 |
|---|---|
| 原文件 | 图成功后原文件被删 |
| 副本 | 只删副本，原文件安全 |
| 随机 review_id | UPDATE 空操作 |
| 真实 review_id | 会覆盖真实记录 |

**递进追问。**

**追问 1 · 为什么不在 `finally` 里统一删副本？** 最稳是 `finally`，因为节点可能在删除前失败。当前只在异常分支补删，成功路径依赖节点。

**追问 2 · 空操作会不会导致图认为保存失败？** 取决于 `save_results` 是否检查 UPDATE rowcount；按当前实现只执行 SQL，不校验行数，所以不会失败。

**常见误答。** “图只读文件，不会删。” `save_results` 明确删除临时 PDF。

### 题 2 · Issue Recall 的判定和聚合有什么偏差？

**面试官问法。** 专家问题怎么判定被 AI 发现？是逐条还是一起？`agent_issues_text` 怎么构造？多份简历怎么聚合？如果专家标了 5 个问题、AI 发现 3 个，recall 是多少？LLM Judge 的偏差会怎样影响结果？

**口述答案。** 每个专家问题单独问一次 LLM，判断 AI 问题列表里是否有语义相同/相近的一条；AI 问题列表拼成 `- description` 文本。多份简历先算每份比例，再对简历等权平均。5 个发现 3 个 → 0.6。LLM Judge 可能把“相关但不相同”判成发现，抬高 recall；也可能漏判同义表述，压低 recall。

**展开推导。**

1. `judge_issue_found` 输入单个专家问题 + 整个 AI 列表。
2. 返回 `"yes" in text` 的布尔。
3. `matched/total` 得到单份 recall。
4. 外层 `avg_recall = mean(recalls)`，每份简历权重相同。
5. 问题多的简历不会因为问题多而权重更大。

| 专家问题 | AI 发现 | 单份 recall |
|---|---|---|
| 5 | 3 | 0.6 |
| 2 | 2 | 1.0 |
| 10 | 5 | 0.5 |

**递进追问。**

**追问 1 · 为什么按简历等权而不是按问题总数？** 避免问题多的简历主导指标；但若想衡量整体问题发现能力，可以按问题总数加权。两种口径要明确。

**追问 2 · 怎么降低 Judge 偏差？** 固定 Judge prompt/模型/温度，给 AI 问题加结构化标签，要求返回问题编号或结构化布尔；抽样人工复核。

**常见误答。** “AI 问题数 / 专家问题数就是 recall。” 不是简单数量比，而是逐条语义匹配后的命中比例。
