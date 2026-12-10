# test/evaluation/run_interview_eval.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_interview_eval.py`，共 421 行。它用固定答题脚本扮演学员，驱动一场完整模拟面试，评估：

1. **流程完整性**：是否经历 `warmup → tech_base → project → closing → finished` 五阶段；
2. **报告质量**：报告结构检查 + LLM-as-Judge 打分（≥80）。

前置条件：PostgreSQL、`student01` 已 seed、面试题库已 seed、`gold/interview_gold.json` 已准备、LLM 可用。

## 加载 gold 与阶段常量（L52–79）

```python
GOLD_FILE = "interview_gold.json"
EXPECTED_STAGES = ["warmup", "tech_base", "project", "closing", "finished"]
STAGE_NAMES = {"warmup": "热身", "tech_base": "技术基础",
               "project": "项目深挖", "closing": "反问收尾",
               "finished": "面试结束"}
```

gold 结构：

```json
{"target_position": "...", "resume": {...}, "answer_script": ["...", "..."]}
```

## 准备 DB（L83–150）

```python
student_id = 查 users 的 student01 UUID
resume_review_id = str(uuid.uuid4())
session_id = f"eval_itv_{uuid.uuid4().hex[:8]}"
thread_id = build_thread_id(student_id, session_id)

INSERT INTO resume_reviews (id, tenant_id, student_id, pdf_minio_path,
    structured_data, status) VALUES (..., CAST(:data AS JSONB), 'done')
INSERT INTO interview_sessions (id, tenant_id, student_id, session_id,
    thread_id, target_position, resume_review_id, status)
    VALUES (..., 'in_progress') ON CONFLICT (thread_id) DO NOTHING
```

**作用。** `load_context` 首轮会按 `resume_review_id` 读 `structured_data` 的 `projects/skills_list`，用于项目深挖；`interview_sessions` 供会话/报告落库。
**thread_id 一致。** 脚本后面用同一个 `build_thread_id(student_id, session_id)` 作为 config，必须与 DB 行一致。

## 驱动对话（L154–194）

```python
async def start_interview(graph, config, ctx, target_position):
    initial_state = {
        "messages": [HumanMessage(content="[开始面试]")],
        ...
        "current_stage": "warmup", "stage_turn_count": 0,
        "total_turn_count": 0, "max_turns": 40,
        "question_bank": [], "current_question": None, ...
    }
    return await graph.ainvoke(initial_state, config=config)

async def send_answer(graph, config, ctx, answer):
    return await graph.ainvoke({
        "messages": [HumanMessage(content=answer)],
        "student_id": ctx["student_id"],
        "session_id": ctx["session_id"],
        "tenant_id": "tenant_default",
    }, config=config)
```

**关键：多轮只传增量。** 后续轮只给新消息和身份字段，其余 State 由 checkpointer 恢复。面试图 `compile(checkpointer=get_memory_saver("interview"))`；如果 checkpointer 没生效/thread_id 不一致，`total_turn_count` 和阶段会丢，流程很快失败或重复。

**脚本里的答题脚本。** `answer_script` 来自 gold；末尾再补 20 条中性回答：

```python
answer_script += ["这个问题我不太了解，能换一个方向吗？"] * 20
```

注释说明：不能写“请结束面试”，会触发终止信号跳过后续阶段；最坏情况总轮数约 34 - 真实答案 14 = 至少 20 条兜底。

## 流程完整性（L290–350）

```python
result = await start_interview(...)
visited = [result.get("current_stage")]
finished = result.get("current_stage") == "finished"

for i, answer in enumerate(answer_script, start=1):
    if finished: break
    result = await send_answer(...)
    stage = result.get("current_stage")
    if stage not in visited: visited.append(stage)
    if stage == "finished": finished = True

reached = [s for s in EXPECTED_STAGES if s in visited]
completeness = len(reached) / len(EXPECTED_STAGES)
flow_ok = completeness == 1.0 and finished and result.get("report") is not None
```

**通过条件。** 五个阶段全部出现（顺序不校验，只校验集合）、最终 `finished`、且有 `report`。
**visited 去重**，所以阶段来回跳不会增加完整度；缺失任一阶段即失败。
**轮数上限。** 如果脚本+20 条兜底仍未结束，`finished=False`，流程不达标。

## 报告结构检查（L198–217）

```python
if not report: return False, "报告为空"
dims = report.get("dimensions", [])
if len(dims) < 4: problems.append(f"仅 {len(dims)} 个维度")
score = report.get("overall_score", -1)
if not (0 <= score <= 100): problems.append("综合分越界")
if not report.get("strengths"): ...
if not report.get("improvements"): ...
if not report.get("recommended_topics"): ...
```

**注意：要求 ≥4 个维度**，不是严格五维度；`strengths/improvements/recommended_topics` 必须非空。结构检查通过不等于内容质量高。

## 报告质量 LLM Judge（L232–286）

```python
llm = get_llm("interview", temperature=0)
prompt = f"""你是「模拟面试报告的质量审核员」... 
你评的是「报告写得好不好」，绝对不是「候选人面试表现好不好」...
【面试对话记录】{transcript}
【AI 生成的评估报告】...
请只输出一个 0-100 的整数分数..."""
resp = await llm.ainvoke([HumanMessage(content=prompt)])
nums = re.findall(r"\d+", text)
if nums: return min(int(nums[0]), 100)
return 0
```

**设计意图。** 用对话记录核对报告是否“有据可依”，避免“候选人答得差但报告准确”被误判为低质量。

**解析风险。** 取回复中第一个数字。如果模型输出“评分在 0-100 之间，我给 85”，第一个数字是 0 → 质量分 0；如果输出“85/100”，取 85。更稳的是结构化输出或要求只输出整数并校验范围。

## 结论（L352–413）

```python
quality = await judge_report_quality(transcript, report) if report else 0
report_ok = struct_ok and quality >= REPORT_QUALITY_TARGET  # 80
all_pass = flow_ok and report_ok
```

打印阶段、缺失阶段、完整度、是否正常结束、报告结构、报告全文、质量分，最后 `print_verdict`。**没有 `sys.exit(1)`**，不达标也以 0 退出。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| gold | 文件存在 | JSON 合法 | 岗位/简历/答题脚本 |
| DB | PG、student01、题库 | 插入 resume/session | 返回 ctx |
| 首轮 | 图/checkpointer | `[开始面试]` | warmup，面试官开场 |
| 多轮 | 同 thread_id | 逐条回答（+20 兜底） | 阶段推进，直到 finished |
| 流程 | visited | 五阶段齐全 + finished + report | `flow_ok` |
| 结构 | report | ≥4 维度、分数 0–100、三列表非空 | `struct_ok` |
| 质量 | transcript/report | Judge ≥80 | `report_ok` |

## 面试题

### 题 1 · 为什么多轮只传增量消息？checkpointer 失效会怎样？

**面试官问法。** `start_interview` 和 `send_answer` 传入的 State 有什么区别？后续轮为什么不重复传 `current_stage/total_turn_count`？这些字段从哪来？如果 checkpointer 没配或 thread_id 不一致，会发生什么？

**口述答案。** 首轮传完整 `initial_state`；后续只传 `messages` 增量 + `student_id/session_id/tenant_id`，其余字段由 checkpointer 按 thread_id 恢复。如果 checkpointer 失效，后续轮看不到 `total_turn_count/current_stage`，`load_context` 会把它当首轮或状态不完整，阶段无法推进，流程不达标。thread_id 必须与 DB 行、`build_thread_id` 完全一致。

**展开推导。**

1. 面试图编译时绑定 `get_memory_saver("interview")`。
2. 每次 `ainvoke` 用同一 config thread_id。
3. 框架先恢复上次 State，再合并本次输入。
4. 只传增量能避免调用方维护完整 State，也减少字段漂移。
5. 但调用方必须保证身份字段一致，否则恢复错线程。

| 情况 | 结果 |
|---|---|
| 同 thread + 增量 | 正常续接 |
| 换 thread | 当新会话/状态缺失 |
| 无 checkpointer | 每轮只有本次输入 |
| 传全量覆盖 | 可能覆盖服务端状态 |

**递进追问。**

**追问 1 · 为什么 `load_context` 每轮都跑？** 它要在首轮初始化 State、加载简历/题库，非首轮刷新历史摘要；它靠 `total_turn_count == 0` 判断首轮，所以计数必须持久化。

**追问 2 · MemorySaver 和 PG saver 对测试有区别吗？** 同进程内都能续接；PG 可跨进程/重启，但需要连接池初始化。脚本没显式初始化池，默认走 MemorySaver，除非应用启动时已初始化全局池。

**常见误答。** “每轮都要把完整 State 再传一遍。” 框架会合并，增量即可。

### 题 2 · 报告质量 Judge 怎么避免“答得差 = 报告差”？解析有什么坑？

**面试官问法。** Judge 的 prompt 如何区分“候选人表现”和“报告质量”？它看哪些材料？分数怎么从回复里提取？如果模型输出“0-100 之间，我给 85”会怎样？结构检查要求几个维度？这个评估能保证报告真实吗？

**口述答案。** prompt 明确“你评的是报告写得好不好，不是候选人表现”，并给出例子：答得烂但报告准确 = 高质量。它看面试对话记录和报告全文（综合分、维度、优势、改进、推荐复习），按有据性/具体性/合理性/可操作性评分。分数用 `re.findall(r"\d+")` 取第一个数字，所以“0-100 之间，我给 85”会取 0，误判。结构检查只要求 ≥4 个维度。它不能保证报告真实，只能降低“空洞/编造”的概率。

**展开推导。**

1. Judge 输入 transcript（AIMessage/HumanMessage 拼接，排除 `[开始面试]`）。
2. 输入报告的结构化字段。
3. prompt 用“论文审稿人”类比，强调评论证质量。
4. 回复解析取第一个数字，存在前后文数字干扰。
5. 结构检查与质量分是 AND：结构不全直接失败，质量 ≥80 才通过。

| 模型回复 | 提取分数 | 结果 |
|---|---|---|
| `85` | 85 | 通过 |
| `85/100` | 85 | 通过 |
| `0-100 之间，我给 85` | 0 | 误判失败 |
| `分数：78` | 78 | 不达标 |

**递进追问。**

**追问 1 · 怎么让 Judge 更稳？** 用结构化输出 `{"score": int, "reasons": [...]}`，校验 0–100；或要求只输出数字并加 few-shot。温度 0 只是降低波动，不消除解析歧义。

**追问 2 · 五阶段完整性够吗？** 只验证“到过”，不验证每阶段问了什么、是否按顺序、轮数是否合理。更严格应断言阶段转移顺序、每阶段至少一轮、问题与简历项目相关。

**常见误答。** “Judge 分数高就说明候选人表现好。” Judge 评的是报告写作质量，不是候选人水平。
