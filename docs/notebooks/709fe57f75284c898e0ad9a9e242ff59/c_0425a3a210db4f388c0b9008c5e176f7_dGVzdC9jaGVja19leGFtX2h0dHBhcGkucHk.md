# test/check_exam_httpapi.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_exam_httpapi.py`，共 319 行。它是**试卷批改 HTTP API 的端到端手测脚本**，模拟完整业务链路：

```text
学员登录 → 提交 Word 答卷 → 轮询 AI 批改
→ 教师登录 → 待审列表 → 批改详情 → 确认发布
→ 学员查看最终成绩 / 提交列表
```

前置条件（文件头 L4–9）：

1. 后端已启动：`uvicorn backend.main:app --port 8000`；
2. 数据库已初始化，并执行过 `scripts/seed_data.py`、`scripts/seed_standard_exam.py`；
3. `tmp/student_answer.docx` 存在；
4. LLM、PostgreSQL 可用。

## 配置与工具（L24–90）

```python
BASE_URL = "http://localhost:8000/api/v1"
EXAM_ID  = "e0000001-0000-0000-0000-000000000001"
WORD_FILE = get_abs_path("tmp/student_answer.docx")
STUDENT_USER = "student01"; STUDENT_PWD = "Student@123456"
TEACHER_USER = "teacher01"; TEACHER_PWD = "Teacher@123456"
POLL_INTERVAL = 3; POLL_TIMEOUT = 120
```

**账号来源。** 种子数据写入的固定测试账号；密码是明文常量。
**文件路径。** `get_abs_path` 以项目根为基准，避免 CWD 影响；注释也说明是相对项目根。
**轮询参数。** 每 3 秒一次，最多 120 秒；AI 批改涉及解析 Word、三轨批改、薄弱点分析，耗时可能接近上限。

`login`（L42–52）走 `POST /api/v1/auth/login`，`raise_for_status()` 后取 `access_token`；`trust_env=False` 避免系统代理。`auth_header` 拼 Bearer。

`cleanup_old_submissions`（L60–90）直接连数据库：先查 `student01` 对该 `exam_id` 的提交，先删 `exam_reviews`，再删 `exam_submissions`。这样重跑不会撞 `UNIQUE(exam_id, student_id)`。

## 九步流程与请求/断言

### 第 0 步：清理（L98–103）

`asyncio.run(cleanup_old_submissions())`。执行前 CWD 必须能找到 `.env.local`（`AsyncSessionLocal` 在 `backend.dependencies` 导入时创建引擎）。若旧记录存在，打印其 ID。

### 第 1 步：学员登录（L105–109）

`POST /auth/login`，`student01/Student@123456`；失败由 `raise_for_status` 抛异常。

### 第 2 步：提交试卷（L111–140）

```python
resp = httpx.post(
    f"{BASE_URL}/exam/submit",
    headers=auth_header(student_token),
    data={"exam_id": EXAM_ID},
    files={"file": ("student_answer.docx", f, "...wordprocessingml.document")},
    timeout=30.0, trust_env=False,
)
```

请求是 `multipart/form-data`：`exam_id` 走表单字段，`file` 走文件字段。
响应断言：

- 状态码 `202`；
- `submission_id` 存在；
- `status == "ai_processing"`。

**409 特判。** 如果数据库还有旧记录，接口返回 409；脚本打印 `detail` 并 `exit(1)`，提示“清理步骤未生效”。这说明 409 是“该学员对该试卷已有进行中的提交”，不是普通参数错误。

### 第 3 步：轮询（L142–171）

```python
while time.time() - start < POLL_TIMEOUT:
    time.sleep(POLL_INTERVAL)
    resp = httpx.get(f"{BASE_URL}/exam/my-submissions/{submission_id}", ...)
    resp.raise_for_status()
    current_status = resp.json()["status"]
    if current_status in ("pending_review", "published"):
        final_status = current_status
        break
else:
    print("超时"); exit(1)
```

**状态机。** 提交后 `ai_processing`，AI 批改完成 → `pending_review`（等教师确认），教师发布后 → `published`。轮询同时接受两者，因为可能在其他地方已发布。
**超时。** 120 秒未到终态则退出 1；这意味着慢模型/大文档可能误判失败。

### 第 4 步：教师登录（L173–177）

`teacher01/Teacher@123456`，拿教师 Token。

### 第 5 步：待审列表（L179–206）

```python
resp = httpx.get(f"{BASE_URL}/exam/pending-reviews", headers=auth_header(teacher_token))
pending = resp.json()
print(f"待审总数: {pending['total']}")
for item in pending["items"]:
    if item["submission_id"] == submission_id:
        ...
```

读取字段：`total`、`items[].submission_id/student_name/exam_title/pre_review.total_score/full_score/needs_review_count`。
**未找到只警告，不失败**（L203–204），因为该提交可能已被发布。

### 第 6 步：批改详情（L208–241）

`GET /exam/submissions/{submission_id}/review`。
**404 容忍。** 如果状态已是 `published`，详情接口可能读不到暂停时的 State，返回 404；脚本打印提示后继续，不退出。
否则 `raise_for_status()`，读取 `pre_review_summary.total_score/full_score/score_rate/needs_review_count/by_question[]`、`weak_points[]`，打印前 5 题和前 3 个薄弱点。

### 第 7 步：教师确认发布（L243–266）

```python
resp = httpx.post(
    f"{BASE_URL}/exam/submissions/{submission_id}/confirm",
    headers=auth_header(teacher_token),
    json={"action": "approve", "modifications": []},
    timeout=60.0, trust_env=False,
)
if resp.status_code == 500:
    print(f"发布失败: {resp.json().get('detail')}"); exit(1)
resp.raise_for_status()
confirm_result = resp.json()
assert confirm_result["status"] == "published"
```

**请求语义。** `approve` 表示 AI 分数即最终分；`modifications=[]`。接口返回 `status/final_score/full_score/score_rate/weak_points/...`。
**500 特判。** 发布阶段的 500 通常表示后端恢复图/落库失败，脚本直接退出并打印 detail。

### 第 8 步：学员查看最终成绩（L268–295）

`GET /exam/my-submissions/{submission_id}`，断言 `status == "published"`；读取 `pre_review_summary.total_score/full_score/score_rate/by_question[].final_score`、`weak_points`、`weak_points_summary`。

### 第 9 步：提交列表（L297–313）

`GET /exam/my-submissions`，读取 `items[].exam_title/status/submitted_at`；没有断言数量。

## 执行前状态 → 条件命中 → 执行后断言

| 步骤 | 执行前 | 条件/参数 | 执行后断言/输出 |
|---|---|---|---|
| 0 清理 | DB 可连 | student01 + exam_id | 删除旧 reviews/submission |
| 1 学员登录 | 后端、账号 | 密码 | 200 + token |
| 2 提交 | 文件存在 | multipart exam_id/file | **202**、`ai_processing` |
| 3 轮询 | 提交成功 | 3s/120s | 进入 `pending_review`/`published`，否则 exit 1 |
| 4 教师登录 | 账号 | 密码 | 200 + token |
| 5 待审 | 有 pending | GET | 找到则打印；未找到仅警告 |
| 6 详情 | 未发布 | GET review | 404 容忍；否则打印 summary |
| 7 确认 | 教师 Token | `approve` | **published** |
| 8 学员成绩 | 已发布 | GET | **published**，打印逐题最终分 |
| 9 列表 | 已发布 | GET | 打印前 3 条 |

**断言集中在状态码/状态字段**，不校验分数是否合理、`by_question` 是否非空、薄弱点是否正确。任何 `raise_for_status()` 失败都会终止后续步骤。

## 面试题

### 题 1 · 为什么提交用 202 + 轮询，而不是同步等批改完成？

**面试官问法。** `POST /exam/submit` 返回什么状态码和字段？为什么不在这一个请求里等 AI 批改完？前端怎么知道什么时候完成？轮询的终态有哪些？

**口述答案。** 提交返回 202 Accepted、`submission_id`、`status=ai_processing`。批改涉及 Word 解析、三轨批改和薄弱点分析，耗时远超普通请求；同步会占住连接、容易网关超时。前端用 `submission_id` 轮询 `/exam/my-submissions/{id}`，终态是 `pending_review`（AI 完成等教师）或 `published`（已发布）。

**展开推导。**

1. 202 的语义是“已接受、异步处理”，不是“已完成”。
2. 后台任务/图执行把状态从 `ai_processing` 推进到 `pending_review`。
3. 教师确认后 `published`。
4. 轮询间隔 3s、上限 120s，是折中：太快浪费请求，太慢体验差。
5. 更优方案是 SSE/WebSocket 推送状态，避免轮询。

| 状态 | 含义 | 谁推进 |
|---|---|---|
| `ai_processing` | AI 批改中 | 提交接口/后台任务 |
| `pending_review` | 等教师确认 | 批改图 |
| `published` | 已发布 | 教师 confirm |

**递进追问。**

**追问 1 · 为什么轮询同时接受 `published`？** 可能教师在脚本轮询期间已发布，或者上一次运行留下的记录已发布；只认 `pending_review` 会误判超时。

**追问 2 · 409 是什么语义？** 通常是 `UNIQUE(exam_id, student_id)` 冲突或已有进行中的提交；脚本把它当成“清理没干净”并退出。

**常见误答。** “202 就是成功拿到结果。” 202 只表示受理，结果还没出来。

### 题 2 · 教师确认接口做了什么？为什么详情可能 404？

**面试官问法。** `POST /exam/submissions/{id}/confirm` 的请求体是什么？`approve` 和 `modify` 有什么区别？为什么第 6 步的详情接口可能返回 404？脚本为什么容忍它？确认后学员看到的数据从哪里来？

**口述答案。** 请求体是 `{"action": "approve"|"modify", "modifications": [...]}`，`modify` 时每项含 `question_id/new_score/comment`。详情接口从 checkpointer 读暂停时的 State；如果状态已是 `published`，暂停 State 可能已被清理/不可读，就返回 404。脚本把 404 当“可能已发布”的提示，不中断。确认后 `apply_teacher_decision` 计算最终分并 `publish_results` 落库，学员从 `exam_reviews` 读最终成绩。

**展开推导。**

1. confirm 用 `Command(resume=decision)` 恢复图。
2. `approve`：`final_score = ai_score`。
3. `modify`：按 `question_id` 覆盖 `final_score/teacher_score`。
4. `publish_results` 写 `exam_reviews` 和提交状态。
5. 教师详情接口读 checkpoint；发布后 checkpoint 可能不再是“待审”形态。
6. 学员详情接口读数据库，所以发布后仍可看到。

| 接口 | 数据源 | 发布后 |
|---|---|---|
| `GET /submissions/{id}/review` | checkpoint State | 可能 404 |
| `GET /my-submissions/{id}` | `exam_reviews` + `exam_submissions` | 正常 |

**递进追问。**

**追问 1 · 为什么脚本对 confirm 的 500 特别处理？** 500 通常意味着恢复图/写库失败，继续跑第 8 步没有意义；直接打印 detail 退出，便于定位。

**追问 2 · 这个测试会留下什么数据？** 一条已发布 submission 和若干 `exam_reviews`；脚本末尾不清理，靠下次第 0 步删除。并发跑两份会互相干扰。

**常见误答。** “404 说明接口不存在/后端挂了。” 这里更可能是业务状态导致详情不可读，脚本因此容忍。
