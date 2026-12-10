# scripts/manual_tests/itv_07_13_e2e.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_13_e2e.py`，共 138 行。它是第 7 章的端到端脚本，目标是把“一份简历跑完整一场模拟面试”串起来：

```text
登录 → 写简历 → 建会话（带 resume_review_id）→ 9 轮对话 → 结束 → 查完整报告 → 查历史列表
```

前置条件：

1. PostgreSQL 已启动 + 已 seed（student01）；
2. 后端已启动 `uvicorn backend.main:app --reload --port 8000`；
3. `.env.local` 配好 API key。

运行：`python scripts/manual_tests/itv_07_13_e2e.py`，cwd 为项目根（脚本用相对路径插入 `scripts/manual_tests`）。

## 登录与简历写入（L48–58）

```python
token = login(STUDENT_UN, STUDENT_PW)
headers = {"Authorization": f"Bearer {token}"}

seeded = asyncio.run(seed_resume())
print(f"简历已写入，resume_review_id: {seeded['resume_review_id']}")
```

`login`（L32–39）POST `/auth/login`，`trust_env=False` 直连，`raise_for_status()` 失败即抛。

`seed_resume()` **直接写 DB**，不走“上传简历 → 解析 → 审查”接口；它把 `RESUME_STRUCTURED` 写进 `resume_reviews`（status=`done`），并返回真实的 `student_id` 和新的 `resume_review_id`。这样建会话时就能带 `resume_review_id`，PROJECT 阶段有简历可联动。

每次运行都会生成新的 `resume_review_id` 并插入新行（`ON CONFLICT (id)` 几乎不会命中），所以 DB 里的简历记录会累积；这是测试脚本，不是生产导入。

`seed_resume` 需要 student01 存在，否则抛 `RuntimeError`。

## 创建会话（L60–74）

```python
resp = httpx.post(
    f"{BASE_URL}/interview/sessions",
    headers=headers,
    json={"target_position": TARGET_POSITION,
          "resume_review_id": seeded["resume_review_id"]},
    timeout=30.0, trust_env=False)
resp.raise_for_status()
session_data = resp.json()
session_id   = session_data["session_id"]
print(f"开场白：\n{session_data['message']}\n")
```

与 07-12 的区别是带了 `resume_review_id`，`load_context` 首轮会真正查 `resume_reviews`，把 `projects/skills_list` 填进 State。`timeout=30` 比 07-12 的 60 更紧，首轮 LLM 慢时可能 `ReadTimeout`。

## 多轮对话（L76–103）

```python
for i, answer in enumerate(ANSWER_SEQUENCE):
    resp = httpx.post(
        f"{BASE_URL}/interview/sessions/{session_id}/chat",
        headers=headers, json={"message": answer},
        timeout=30.0, trust_env=False)
    resp.raise_for_status()
    result = resp.json()

    print(f"阶段：{result['current_stage']}  总轮数：{result['total_turns']}")
    if result["is_finished"]:
        summary = result.get("report_summary", {})
        ...
        break
    time.sleep(1)
```

`ANSWER_SEQUENCE = ANSWER_SCRIPT`（9 条）。每轮打印面试官回复、阶段、总轮数；`is_finished` 为真时打印 `report_summary`（分数/优势/改进）并 `break`。

**关键推导（按代码，未实测）：这场“完整面试”其实是靠第 9 条回答里的强制结束关键词结束的。**

- 每条消息对应一轮 `evaluate_answer`，`total_turn_count` 从创建时的 1 开始递增；
- TECH_BASE 需要 `stage_turns >= 6` **且**已问 8 题才推进，9 条回答不足以自然走到 PROJECT/CLOSING；
- 第 9 条 `ANSWER_SCRIPT[8]` 是“好的，没有其他问题了，结束面试吧。”，`check_stage_node` 的强制结束关键词 `"结束面试"` 命中，直接返回 `finished`，跳过 `evaluate_answer`，走 `generate_report → save_report → save_memory`；
- 因此报告是在“技术面中途被强制结束”的对话上生成的，`total_turns` 约为 9，**PROJECT/CLOSING 的自然流程没有发生**，简历虽然写入了，但报告里未必有项目深挖内容。

这不妨碍脚本验证“结束→报告→列表”的链路，但不要把它当成“完整五阶段面试”的证明。如果去掉最后一条关键词，循环结束也不会 `is_finished`，后面的 `GET /report` 会 400。

## 完整报告（L105–120）

```python
resp = httpx.get(
    f"{BASE_URL}/interview/sessions/{session_id}/report",
    headers=headers, trust_env=False)
resp.raise_for_status()
report = resp.json()

print(f"综合评分：{report['overall_score']} / 100")
print(f"维度数量：{len(report['dimensions'])}")
for dim in report["dimensions"]:
    print(f"  - {dim['dimension']}：{dim['score']}分  {dim['comment'][:40]}")
```

这里能拿到 200 的前提是同一请求链里 `save_report_node` 已把 `status` 置 `finished`。返回字段是 7 个：`session_id/target_position/overall_score/dimensions/strengths/improvements/overall_comment/recommended_topics/next_step_advice`（实际 9 个键，其中报告模型 7 个加 session_id/target_position）。

如果报告生成三次失败，`generate_report` 会写兜底报告（60 分、`dimensions=[]`），`save_report` 仍会置 finished，所以接口仍 200，但维度数量为 0、循环不打印——脚本不会报错。

## 历史列表（L122–134）

```python
resp = httpx.get(f"{BASE_URL}/interview/sessions",
                 headers=headers, trust_env=False)
resp.raise_for_status()
sessions_list = resp.json()
print(f"历史面试数量：{sessions_list['total']}")
for s in sessions_list["items"][:3]:
    print(f"  - {s['session_id'][:8]}... [{s['target_position']}] "
          f"评分：{s['overall_score'] or '进行中'} 状态：{s['status']}")
```

列表按创建时间倒序、最多 50 条；刚结束的这场应在最前面，`status="finished"`、`overall_score` 非空。`s['overall_score'] or '进行中'` 把 `None` 或 0 都显示成“进行中”——0 分也会被误显示，属于展示小瑕疵。

## 执行前 → 条件 → 执行后

| 步骤 | 请求/操作 | 成功条件 | 结果 |
|---|---|---|---|
| 登录 | POST /auth/login | 200 | token |
| 写简历 | `seed_resume` 直连 DB | student01 存在 | resume_review_id |
| 建会话 | POST /sessions | 201 | session_id + 开场白 |
| 9 轮对话 | POST /chat | 200 | 第 9 轮 `is_finished=True` |
| 报告 | GET /report | status=finished | 7 字段报告 |
| 列表 | GET /sessions | 200 | 本场记录 |
| 提前失败 | 任一 `raise_for_status` | 4xx/5xx | 脚本中止，无清理 |

脚本没有 `try/finally`，中途失败会留下 `in_progress` 会话和简历行；重跑会新建会话，不会复用。

## 面试题

### 题 1 · 这个端到端脚本真的跑完了五个阶段吗？报告是基于什么对话生成的？

**面试官问法。** `ANSWER_SEQUENCE` 只有 9 条，TECH_BASE 要求 6 轮且 8 题，它怎么可能在 9 轮内结束？`is_finished` 是在哪一轮变 True 的？这样生成的报告可信吗？如果把最后一条“结束面试吧”删掉会怎样？

**口述答案。** 它不是自然走完五阶段，而是第 9 条回答命中强制结束关键词 `"结束面试"`，`check_stage` 直接把阶段置 `finished`，跳过评估，走报告路径。所以报告基于“WARMUP + 若干技术题”的对话生成，没有项目/反问环节；简历虽然写入了，报告未必覆盖。删掉关键词后，9 轮结束仍在 TECH_BASE，循环退出但 `is_finished=False`，随后 `GET /report` 返回 400，`raise_for_status` 让脚本失败。

**展开推导。**

1. 创建会话时 `total_turn_count=1`、阶段 warmup。
2. 第 1 条自我介绍把阶段推到 tech_base。
3. 之后每条 +1 轮，但 `stage_turns` 到第 9 条也只到 6 左右，题目没问满 8。
4. 第 9 条消息含“结束面试”，`is_forced_end` 为真，返回 `{"current_stage": "finished"}`。
5. 路由走 `generate_report`，`save_report` 置 finished，`save_memory` UPSERT；API 返回 `is_finished=True` 和 `report_summary`。
6. 报告只格式化 `messages[-40:]`，包含 9 条回答，但没有项目深挖记录。

| 结束方式 | 触发 | 报告覆盖 |
|---|---|---|
| 自然 CLOSING 2 轮 | 阶段推进 | 完整五阶段 |
| 关键词强制 | 第 9 条 | 当前已有对话 |
| 轮数上限 | total ≥ 38 | 当前已有对话 |

**递进追问。**

**追问 1 · 为什么第 9 条不经过 `evaluate_answer`？** `check_stage` 在评估之前，强制结束直接返回 finished，条件路由跳到报告分支，`evaluate_answer` 不在路径上；所以这一轮不增加 `total_turn_count`。

**追问 2 · 报告分数会因此偏低吗？** 可能。没有项目/反问表现，项目经验维度缺少证据，模型可能给低分或写“未体现”；这不是脚本 bug，而是测试数据与流程不匹配。

**常见误答。** “9 条回答正好走完 warmup→tech→project→closing。” 轮数和题目覆盖都不够，实际是关键词强制结束。

### 题 2 · 为什么直接 `seed_resume` 写库，而不是走简历上传接口？这样测的行不行？

**面试官问法。** 端到端不是应该从“上传简历”开始吗？`seed_resume` 绕过 HTTP 和解析流程，会不会漏测？它每次运行都插入新 `resume_reviews` 行，有什么副作用？`resume_review_id` 在建会话时起什么作用？

**口述答案。** 本节要测的是面试 Agent，不是简历解析；直接写一条 `status=done` 的结构化简历，能把测试聚焦到“面试如何消费简历”。代价是漏测上传/解析/审查链路，那属于第 4 章的测试。每次新 UUID 插入会累积测试数据，需要定期清理。建会话传 `resume_review_id` 后，`load_context` 会读 `structured_data.projects/skills_list`，PROJECT 阶段才有简历项目可深挖。

**展开推导。**

1. `seed_resume` 查 student01 的真实 UUID，满足外键。
2. `structured_data` 用 `CAST(:structured AS JSONB)` 写入中文 JSON。
3. 建会话把 `resume_review_id` 存进 `interview_sessions` 和 initial_state。
4. `load_context._fetch_resume` 按 ID 查 `structured_data`，只取 `projects` 和 `skills_list`。
5. 每次 `uuid.uuid4()` 新 ID，旧行不删；测试库会越来越大。

| 方式 | 覆盖 | 速度 | 数据副作用 |
|---|---|---|---|
| 直写 DB | 仅面试消费 | 快 | 累积简历行 |
| 上传接口 | 上传+解析+审查+面试 | 慢 | 完整链路 |

**递进追问。**

**追问 1 · 如果 `resume_review_id` 查不到会怎样？** `_fetch_resume` 返回 `{}` + warning，`resume_projects/skills` 为空，PROJECT 阶段走 `no_resume` 分支；面试仍能继续，但不会深挖简历项目。

**追问 2 · 为什么报告接口在 chat 返回 `is_finished` 后立刻能查到？** 同一轮图里 `generate_report → save_report` 已提交，`status=finished`；`GET /report` 读的是 DB 已提交数据（按代码推导）。

**常见误答。** “`seed_resume` 会登录并调用简历接口。” 它直接连库，不需要 token，也不经过任何 HTTP。
