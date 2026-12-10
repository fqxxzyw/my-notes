# scripts/manual_tests/itv_07_12_http.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_07_12_http.py`，共 65 行。它从**外部真实 HTTP** 的角度验证 4 个同步接口：

1. `POST /auth/login` 登录取 token；
2. `POST /interview/sessions` 创建会话（首轮开场白）；
3. `POST /interview/sessions/{id}/chat` 发一条消息；
4. `GET /interview/sessions` 历史列表；
5. `GET /interview/sessions/{id}/report` 未结束时应返回 400。

SSE 流式接口留给 07-13。前置条件：PostgreSQL + seed、后端已启动（`uvicorn backend.main:app --reload --port 8000`）、API key 配好。

## 登录与请求配置（L17–30）

```python
BASE = "http://localhost:8000/api/v1"

def login() -> str:
    r = httpx.post(f"{BASE}/auth/login",
                   json={"username": "student01", "password": "Student@123456"},
                   trust_env=False, timeout=15.0)
    r.raise_for_status()
    return r.json()["access_token"]

headers = {"Authorization": f"Bearer {token}"}
```

`trust_env=False` 让 httpx 忽略 `HTTP_PROXY/HTTPS_PROXY/NO_PROXY` 环境变量，避免本机代理把 `localhost` 请求转发走；这是本地测试常见坑。`raise_for_status()` 在 4xx/5xx 时抛 `httpx.HTTPStatusError`，脚本没有捕获，会直接失败。

登录失败（密码错/用户不存在）→ 401 → `raise_for_status` 抛异常，后续不执行。token 取 `access_token` 字段（`backend/api/v1/auth.py` 的响应模型）。

## ① 创建会话（L32–39）

```python
r = httpx.post(f"{BASE}/interview/sessions", headers=headers,
               json={"target_position": TARGET_POSITION},
               trust_env=False, timeout=60.0)
r.raise_for_status()
sid = r.json()["session_id"]
print("开场白:", r.json()["message"][:60], "...")
```

接口返回 201 + `{session_id, target_position, status, message}`。`timeout=60` 是因为首轮要同步等 LLM 生成开场白，可能十几秒。没有传 `resume_review_id`，所以本场面试没有简历联动，PROJECT 阶段会走 `no_resume` 分支。

`session_id` 是 UUID，后续所有请求都带它。`message` 是最后一条 AI 消息（开场白）。

失败方式：401（token 失效）、422（缺 `target_position`）、500（图执行/DB 异常）。

## ② 发一条消息（L41–48）

```python
r = httpx.post(f"{BASE}/interview/sessions/{sid}/chat", headers=headers,
               json={"message": ANSWER_SCRIPT[0]},
               trust_env=False, timeout=60.0)
r.raise_for_status()
d = r.json()
print(f"阶段: {d['current_stage']}  总轮数: {d['total_turns']}  "
      f"结束: {d['is_finished']}")
print("面试官:", d["reply"][:60], "...")
```

`ANSWER_SCRIPT[0]` 是自我介绍。这是创建会话后的第一轮真实对话：

- 创建会话时图已跑一轮，`total_turn_count=1`、阶段 `warmup`；
- 发自我介绍后：`check_stage` 把 WARMUP 推到 TECH_BASE；`evaluate_answer` 计数 2/1；`generate_response` 出第一题。

预期 `current_stage="tech_base"`、`total_turns=2`、`is_finished=False`。`reply` 是 `_get_last_ai_message` 取的最后一条 AI 文本（评价介绍 + 第一题）。

接口内部先校验 `session_id + tenant_id + student_id` 三者匹配，不匹配返回 404；所以不能拿别人的 session_id 调。

## ③ 历史列表（L50–53）

```python
r = httpx.get(f"{BASE}/interview/sessions", headers=headers,
              trust_env=False, timeout=15.0)
r.raise_for_status()
print("历史面试数:", r.json()["total"])
```

返回 `{items: [...], total: n}`，`items` 最多 50 条，按 `created_at DESC`。每项含 `session_id/target_position/overall_score/status/finished_at/created_at`，**不含报告详情**。`total` 是本次查询返回的条数，不是全库总数。

## ④ 未结束查报告（L55–58）

```python
r = httpx.get(f"{BASE}/interview/sessions/{sid}/report", headers=headers,
              trust_env=False, timeout=15.0)
print("HTTP 状态码:", r.status_code, "(进行中 → 400 符合预期)")
```

这里**故意不调用 `raise_for_status()`**，因为期望就是 400。接口逻辑（`interview.py` L409–412）：会话存在但 `status != "finished"` → `HTTPException(400, "面试尚未结束，报告生成中")`。如果返回 200，说明会话状态异常地已是 `finished`；如果 404，说明 session 不属于当前学员或不存在。

脚本只打印状态码，不 assert；人看到 400 才算符合预期。

## ⑤ 说明（L60–61）

SSE 接口 `/chat/stream` 不在本脚本验证范围，07-13 单独测。脚本最后打印完成。

## 执行前 → 条件 → 执行后

| 步骤 | 请求 | 成功条件 | 结果 |
|---|---|---|---|
| 登录 | POST /auth/login | 200 + access_token | Bearer 头 |
| 建会话 | POST /interview/sessions | 201 | session_id + 开场白 |
| 对话 | POST .../chat | 200 | tech_base / turns=2 / reply |
| 列表 | GET /interview/sessions | 200 | items + total |
| 报告 | GET .../report | 400（进行中） | 状态码打印 |
| 任一前四步失败 | 4xx/5xx | `raise_for_status` | 脚本中止 |

## 面试题

### 题 1 · 面试未结束时查报告，为什么返回 400 而不是 404 或返回空报告？

**面试官问法。** `GET /interview/sessions/{id}/report` 在 `status != "finished"` 时抛 400。为什么不是 404？为什么不返回一份空报告让前端自己判断？404 和 400 在这里分别代表什么？

**口述答案。** 404 表示“资源不存在或无权访问”，而这里会话存在、也属于当前学员，只是状态还没到；400 表示“请求在当前状态下不合法”，语义更准确。返回空报告会让前端误以为报告已生成但内容为空，掩盖“还没结束”这个事实。接口用 400 + 明确 detail，前端可以提示“报告生成中”。

**展开推导。**

1. 先按 `session_id + student_id` 查行，查不到 → 404。
2. 行存在但 `status != finished` → 400。
3. `finished` 才解析 `report` JSONB 并摊平 7 个字段返回。
4. `save_report_node` 在报告生成路径里把 status 置 finished，所以正常结束后再查是 200。
5. 400 是客户端可恢复状态（等一会儿再查），404 是不可恢复（换会话/检查权限）。

| 情况 | 状态码 | 含义 |
|---|---|---|
| 会话不存在/别人的 | 404 | 资源不可见 |
| 进行中 | 400 | 状态不满足 |
| 已结束 | 200 | 完整报告 |

**递进追问。**

**追问 1 · 报告数据从哪来？** 从 `interview_sessions.report`（JSONB）读，不是实时重算；写入方是 `save_report_node`。如果该节点失败（吞异常），status 可能仍是 in_progress，接口继续 400。

**追问 2 · 为什么 chat 结束时已经返回 `report_summary`，还要这个接口？** `report_summary` 只有 3 个字段（分数/优势/改进），完整报告有 7 个字段（五维详情、建议复习、下一步），列表页/详情页需要完整版。

**常见误答。** “进行中返回 404，因为报告还不存在。” 会话存在，404 会误导前端以为会话也没了。

### 题 2 · 本地 HTTP 测试为什么要 `trust_env=False`？超时为什么建会话/对话给 60 秒？

**面试官问法。** `httpx` 默认会读环境变量里的代理配置，`trust_env=False` 解决什么问题？`POST /sessions` 和 `/chat` 为什么要 60 秒，而登录/列表只要 15 秒？如果不设超时会怎样？

**口述答案。** 本机可能配了 `HTTP_PROXY`，httpx 会把 `localhost:8000` 也走代理，导致连接失败或超时；`trust_env=False` 强制直连。建会话要同步等 LLM 生成开场白，对话要等完整图跑完（可能两次 LLM + 检索），所以给 60 秒；登录/列表只查库，15 秒足够。不设超时会一直等，测试卡死。

**展开推导。**

1. `trust_env=False` 同时忽略代理和 `.netrc` 等环境配置。
2. 首轮图包含 `load_context`（LLM 出题）+ `generate_response`（开场白），可能 10–30 秒。
3. 对话轮包含评估（可能两次 LLM）+ 回应（一次 LLM），也慢。
4. 登录只做 bcrypt 校验 + JWT 签发；列表只查库。
5. 超时抛 `httpx.ReadTimeout`，脚本未捕获，直接失败。

| 请求 | 主要耗时 | 超时 |
|---|---|---|
| 登录 | bcrypt + DB | 15s |
| 建会话 | 首轮图 + LLM | 60s |
| 对话 | 评估 + 回应 LLM | 60s |
| 列表/报告 | DB | 15s |

**递进追问。**

**追问 1 · 为什么不开 `follow_redirects=True`？** 这些接口不重定向；默认关闭可以避免 307 把 POST 变成 GET 等意外。

**追问 2 · 超时了服务端会停止吗？** 客户端断开不一定取消服务端任务；图可能继续跑完并写库。重试前要先确认会话状态，避免重复推进。

**常见误答。** “`trust_env=False` 是关掉 SSL 校验。” 不是，它关的是环境配置读取；SSL 校验由 `verify` 控制。
