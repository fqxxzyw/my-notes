# scripts/manual_tests/itv_07_04_load_context.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_04_load_context.py`，共 63 行。它验证 `load_context_node` 的**首轮初始化**：并行加载简历联动数据、DB 题库、LLM 动态出题、历史摘要，并把 `current_stage` 置为 `warmup`；随后单独验证 `_generate_questions_by_llm`。

这是第一个需要外部服务的脚本：

1. PostgreSQL 已启动（`docker-compose up -d postgres`）；
2. 已跑 `python scripts/seed_data.py`（存在 student01）；
3. `.env.local` 配好 API key。

运行：`python scripts/manual_tests/itv_07_04_load_context.py`，cwd 为项目根。

## 准备 fixture（L21–26）

```python
ctx = await setup_db_fixture()
print("student_id      :", ctx["student_id"])
print("session_id      :", ctx["session_id"])
print("resume_review_id:", ctx["resume_review_id"])
```

`setup_db_fixture()` 做两件事：把 `RESUME_STRUCTURED` 写进 `resume_reviews`（status=`done`），再插一条 `interview_sessions`（status=`in_progress`）。返回的 `resume_review_id` 是本次新生成的 UUID，`student_id` 是 student01 的真实 UUID。

失败方式：

- student01 不存在 → `RuntimeError`，提示先跑 `seed_data.py`；
- DB 不可达 → asyncpg 连接异常；
- `interview_sessions` 插入失败 → 外键/唯一约束异常。

## 首轮 State（L28–36）

```python
state = base_state(
    student_id=ctx["student_id"],
    session_id=ctx["session_id"],
    resume_review_id=ctx["resume_review_id"],
    total_turn_count=0,                      # 关键：0 = 首轮
    messages=[HumanMessage(content="[开始面试]")],
)
updates = await load_context_node(state)
```

`total_turn_count=0` 是 `load_context_node` 判断首轮的唯一依据（L163）。`messages` 里的 `[开始面试]` 是 API 层同样的约定，`load_context` 本身不解析它，只用于后续节点/日志。

`resume_review_id` 非空，所以 `_fetch_resume` 会真的查库；若为 `None`，走 `_noop_resume()` 返回 `{}`，`resume_projects/resume_skills` 保持 state 里的兜底空列表。

## 节点内部：四路并发（后端 L266–334）

`load_context_node` 首轮分支做四件事：

```python
resume_coro    = _fetch_resume(resume_review_id) if resume_review_id else _noop_resume()
questions_coro = _fetch_questions(target)
llm_q_coro     = _generate_questions_by_llm(target)
summary_coro   = _fetch_summary()
resume_data, db_questions, llm_questions, existing_summary = await asyncio.gather(...)
```

| 协程 | 数据源 | 失败兜底 |
|---|---|---|
| `_fetch_resume` | `resume_reviews.structured_data` | `{}` + warning |
| `_fetch_questions` | `interview_questions` 按岗位/general | `[]` + warning |
| `_generate_questions_by_llm` | LLM | `[]` + warning |
| `_fetch_summary` | `interview_sessions.summary` | `None` + warning |

合并顺序：`question_bank = llm_questions + db_questions`，LLM 题在前。然后写入 `existing_summary`。首轮还会写 `current_stage=warmup`、`stage_turn_count=0`、`total_turn_count=0`、`followup_count=0`、`projects_asked=[]`、`last_answer_quality=adequate`、`max_turns=40`、`report=None`、`should_summarize=False`。

## 打印与预期（L38–51）

```python
print("初始化后的阶段:", updates.get("current_stage"),
      "(应为", InterviewStage.WARMUP.value, ")")
print("  resume_projects:", [p["name"] for p in updates.get("resume_projects", [])])
print("  resume_skills  :", updates.get("resume_skills", [])[:5], "...")

bank = updates.get("question_bank", [])
print(f"\n题库 question_bank：共 {len(bank)} 题")
for q in bank:
    print(f"    [{q['id']:>6}] ({q['difficulty']}) {q['content'][:34]}")
print("\n历史摘要 existing_summary:", updates.get("existing_summary"))
```

预期：

- `current_stage == "warmup"`；
- `resume_projects` 是 `["企业知识库 RAG 问答系统", "客服领域大模型 LoRA 微调"]`；
- `resume_skills` 前 5 个是 Python/PyTorch/LangChain/Transformer/RAG；
- `question_bank` 至少 8 道 LLM 题（id 形如 `llm_0`）+ 最多 20 道 DB 题；如果 `seed_interview_questions.py` 没跑，就只有 LLM 题；
- `existing_summary` 为 `None`（新会话没有摘要）。

脚本**不 assert**，只打印。判断是否通过靠人看阶段和题库；`resume_projects` 为空不会报错，只会打印空列表——这通常意味着 `resume_review_id` 查不到或 `structured_data` 结构不对。

## 单独验证 LLM 出题（L53–57）

```python
qs = await _generate_questions_by_llm("AI大模型开发工程师", count=4)
print(f"LLM 生成 {len(qs)} 题：")
for q in qs:
    print(f"  - {q['content'][:40]}  tags={q['tags']}")
```

`_generate_questions_by_llm` 用 `get_llm("interview", temperature=0.3)`，Prompt 要求输出 JSON 数组；代码兼容 ```json 围栏，跳过无 `content` 的项，规整为 `{"id": f"llm_{i}", "content", "difficulty", "tags", "asked": False}`。失败（网络/JSON 解析/模型拒答）返回 `[]`，脚本会打印 0 题但不报错。

注意：`count=4` 只是 Prompt 里的建议，模型可能多给或少给；代码不截断到 `count`，`result` 有多少收多少。

## 执行前 → 条件 → 执行后

| 阶段 | 条件 | 结果 |
|---|---|---|
| fixture | student01 存在 | 简历 + 会话行 |
| 首轮判断 | `total_turn_count == 0` | 走完整初始化 |
| 简历读取 | `resume_review_id` 非空 | 2 个项目、9 项技能 |
| LLM 出题 | API 可用 | 8 题左右，`llm_*` |
| DB 题库 | 表有数据 | 最多 20 题 |
| 摘要 | 新会话 | `None` |
| 任何查询失败 | 各协程内部 catch | 该项为空，节点仍返回 |

## 面试题

### 题 1 · 为什么首轮用四路 `asyncio.gather`？某一项失败会不会拖垮整个初始化？

**面试官问法。** `load_context_node` 首轮同时查简历、查 DB 题库、调 LLM 出题、查摘要。为什么要并发？如果 LLM 超时、DB 某张表不存在，节点会失败吗？`gather` 的异常传播规则是什么？

**口述答案。** 四路都是 I/O，串行总耗时是四者之和，并发后约等于最慢的一路，首轮响应更快。每个内部函数都自己 `try/except` 并返回空值，所以单路失败不会让 `gather` 抛异常；节点仍返回其余结果。`gather` 默认在任一协程抛未捕获异常时立刻向上抛，但这里被内部吞掉了，等价于“全部降级”。

**展开推导。**

1. `_fetch_resume` 捕获异常返回 `{}`，`resume_projects` 保持 state 兜底。
2. `_fetch_questions` 失败返回 `[]`，题库只剩 LLM 题。
3. `_generate_questions_by_llm` 失败返回 `[]`，题库只剩 DB 题。
4. `_fetch_summary` 失败返回 `None`，`existing_summary` 为空。
5. `gather` 等全部完成后一次性解包，顺序与传入顺序一致。

| 失败项 | 结果 | 用户体验 |
|---|---|---|
| 简历 | 无项目可深挖，PROJECT 走 `no_resume` | 降级 |
| DB 题库 | 只有 LLM 题 | 基本正常 |
| LLM 出题 | 只有 DB 题 | 基本正常 |
| 摘要 | 无历史上下文 | 可接受 |

**递进追问。**

**追问 1 · `gather` 和 `gather(return_exceptions=True)` 有什么区别？** 默认第一个未捕获异常会向外抛（其余协程继续跑但不等待）；`return_exceptions=True` 把异常当结果返回。本节点靠内部 catch，不依赖这个参数。

**追问 2 · 为什么 LLM 题排在 DB 题前面？** LLM 按岗位实时生成，针对性更强；DB 题是通用/人工维护的兜底。`_respond_tech_base` 取 `unasked[0]`，所以先问 LLM 题。

**常见误答。** “LLM 出题失败会让首轮 500。” 不会，`_generate_questions_by_llm` 内部捕获并返回空列表。

### 题 2 · 首轮判断为什么只看 `total_turn_count == 0`？非首轮做了什么？

**面试官问法。** `load_context_node` 用 `state.get("total_turn_count", 0) == 0` 判断首轮。这个条件可靠吗？如果 MemorySaver 丢了、API 又没传全量 State 会怎样？非首轮为什么还要跑这个节点？

**口述答案。** 当前流程里 `total_turn_count` 只由 `evaluate_answer_node` 递增，创建会话时初始化为 0，所以 0 等价于“还没发生过一轮评估”。但如果 checkpoint 丢失、调用方只传增量，`total_turn_count` 会回落到默认 0，节点会误判为首轮并重置阶段/题库。非首轮仍要跑，是为了每轮刷新 `existing_summary`，让面试官记得早期对话。

**展开推导。**

1. API `start_session` 的全量 initial_state 里 `total_turn_count=0`。
2. 每轮 `evaluate_answer_node` 返回 `total_turn_count + 1`。
3. 非首轮分支只做 `updates["existing_summary"] = await _fetch_summary()`。
4. 如果 checkpoint 丢失，图会从传入的增量重建 State；API 的 `chat` 传了 `student_id/session_id/tenant_id/messages`，没传 `total_turn_count`，默认 0 → 误判首轮 → 重新初始化题库和阶段。
5. 这也是 API 注释里“显式带上 ID 字段，防 MemorySaver 丢失时图崩掉”的原因，但计数字段仍未带。

| 场景 | `total_turn_count` | 节点行为 |
|---|---|---|
| 首轮 | 0 | 完整初始化 |
| 正常第 N 轮 | N | 只刷新摘要 |
| checkpoint 丢失 | 默认 0 | 误判首轮 |

**递进追问。**

**追问 1 · 为什么不用 `messages` 长度判断首轮？** `messages` 会随轮次增长，但压缩/窗口裁剪后不一定单调；`total_turn_count` 是显式计数，更直接。不过它同样依赖 State 完整性。

**追问 2 · 非首轮刷新摘要有必要每轮都查吗？** 摘要只在 `should_summarize` 时更新，查库开销小；每轮查能拿到其他进程/请求写入的最新值。要优化可以加缓存或版本号。

**常见误答。** “非首轮 `load_context` 什么都不做。” 它每轮都刷新 `existing_summary`，只是不做初始化。
