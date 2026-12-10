# scripts/manual_tests/uc_08_07_e2e.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/uc_08_07_e2e.py`，共 95 行。它是**统一入口 `/api/v1/chat/stream` 的手工端到端脚本**：登录、写入一份简历 fixture，然后用五句话依次触发前置拦截、QA、multi_agent、interview、前置拦截五条分支。

前置条件：

1. 后端已启动在 `http://localhost:8000`；
2. PostgreSQL 已初始化，`student01` 存在；
3. `.env.local` 可读（`itv_fixtures.load_env()` 按当前工作目录加载）；
4. `itv_fixtures.seed_resume()` 能写 `resume_reviews`；
5. 能访问 LLM（QA/multi_agent 路由需要）。

运行：

```bash
python scripts/manual_tests/uc_08_07_e2e.py
```

脚本把 `scripts/manual_tests` 加入 `sys.path`（L8），所以 `from itv_fixtures import ...` 可用；但 `load_env()` 用的是相对路径 `".env.local"`，因此仍建议在项目根目录执行。

## 登录与 fixture（L13–15、L27–31、L84–88）

```python
BASE_URL   = "http://localhost:8000/api/v1"
STUDENT_UN = "student01"
STUDENT_PW = "Student@123456"
```

```python
def login(username: str, password: str) -> str:
    resp = httpx.post(f"{BASE_URL}/auth/login",
                      json={"username": username, "password": password},
                      trust_env=False)
    resp.raise_for_status()
    return resp.json()["access_token"]
```

`raise_for_status()` 保证登录失败立即抛异常；`trust_env=False` 避免系统代理把 localhost 请求带偏。

`seed_resume()`（itv_fixtures L413–454）做三件事：按邮箱查 `student01` 的真实 UUID、向 `resume_reviews` 插入 `structured_data`（李明的 AI 大模型岗简历）、返回 `resume_review_id`。脚本把它赋给 `seeded` 并打印，但**后续五句话并没有把这个 ID 传进请求**；它只是为“求职链路”准备数据，真正需要它的面试页面不在本脚本里。

## 五句话与预期分支（L17–24）

```python
MESSAGES = [
    "你好",                      # → 前置拦截（HELLO 模板，零 Token）
    "什么是 RAG 的核心原理？",    # → LLM 路由 qa → QA Agent 流式作答
    "帮我准备求职",              # → LLM 路由 multi_agent → 求职全链路计划
    "我要模拟面试",              # → LLM 路由 interview → 引导跳转 /interview
    "谢谢",                      # → 前置拦截（THANKS 模板，零 Token）
]
```

| 输入 | 命中层 | 预期事件序列 |
|---|---|---|
| `你好` | `_pre_filter` HELLO | `token` → `done` |
| `什么是 RAG 的核心原理？` | LLM 路由 `qa` | `routing_decision` → `progress`/`token` → `meta` → `done` |
| `帮我准备求职` | LLM 路由 `multi_agent` | `routing_decision` → `pipeline_plan` → `done` |
| `我要模拟面试` | LLM 路由 `interview` | `routing_decision` → `guidance`（`/interview`） → `done` |
| `谢谢` | `_pre_filter` THANKS | `token` → `done` |

注意：`multi_agent` 分支只返回计划，不会真的执行简历+面试；`interview` 分支只返回引导卡片，不会创建面试会话。真正的执行在前端跳转后的专用页面。

## SSE 读取（L38–80）

```python
with httpx.stream(
    "POST", f"{BASE_URL}/chat/stream",
    headers=headers,
    json={"session_id": session_id, "message": message},
    timeout=60.0,
) as resp:
    for line in resp.iter_lines():
        if not line.startswith("data:"):
            continue
        data_str = line[len("data:"):].strip()
        if not data_str:
            continue
        event = json.loads(data_str)
        etype = event.get("type")
```

逐事件处理（L58–79）：

| `type` | 读取字段 | 打印内容 |
|---|---|---|
| `routing_decision` | `agent_display`、`execution_mode`、`reason` | 路由卡片 |
| `progress` | `stage` | 进度提示 |
| `token` | `content` | 原样输出，拼成回答 |
| `guidance` | `message`、可选 `action_url/action_label` | 引导卡片/按钮 |
| `pipeline_plan` | `title`、`intro`、`steps[].step/label/action_url` | 两步计划 |
| `meta` | `sources` | 来源 |
| `error` | `message` | 警告 |
| `done` | — | 循环自然结束 |

**同步阻塞。** `print(..., end="", flush=True)` 让 token 逐个显示；`httpx.stream` 是同步客户端，脚本本身不在事件循环里。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件/参数来源 | 执行后 |
|---|---|---|---|
| 登录 | 后端、账号可用 | `student01/Student@123456` | 拿到 JWT；失败抛异常 |
| seed | DB 可用、邮箱存在 | fixture 里的李明简历 | 插入一条 `resume_reviews` |
| 第 1 句 | 已登录 | `你好` | 模板 token + done |
| 第 2 句 | 已登录、LLM 可用 | QA 问题 | 路由 qa，流式回答 + meta |
| 第 3 句 | 已登录、LLM 可用 | “帮我准备求职” | 路由 multi_agent，计划事件 |
| 第 4 句 | 已登录、LLM 可用 | “我要模拟面试” | 路由 interview，guidance |
| 第 5 句 | 已登录 | “谢谢” | 模板 token + done |

**关键事实：脚本没有断言。** 它不检查 `resp.status_code`，`httpx.stream` 也没有 `raise_for_status()`；即使接口返回 401/500，循环可能读到空体或非 JSON 行，表现为无输出/`JSONDecodeError`，而末行仍会打印“✅ ... 全分支验证完成”。因此它是**演示脚本**，不是可回归的测试。另外 `httpx.stream` 没有传 `trust_env=False`，有系统代理时 localhost 可能被代理拦截。

## 面试题

### 题 1 · 为什么 interview 只返回 guidance，不直接执行 Agent？

**面试官问法。** 统一入口收到“我要模拟面试”后做了什么？为什么不直接调用 Interview Agent？`pipeline_plan` 和 `guidance` 有什么区别？脚本里 `seed_resume()` 的 `resume_review_id` 为什么没被用上？

**口述答案。** 统一入口只做“前置拦截 → LLM 路由 → 按 label 分发”。interview 分支返回 `guidance` 卡片，带 `action_url=/interview`，让前端跳转到专用页面；因为启动面试还需要目标岗位、技术方向、简历 ID 等参数，统一入口没有收集。`pipeline_plan` 是 multi_agent 的两步计划，也是引导性质；两者都不执行 Agent。`seed_resume()` 只是为后续专用页面准备简历数据，当前五句话没有把它传进 `/chat/stream`，所以脚本里没用到。

**展开推导。**

1. `_llm_route` 返回 label=interview、mode=single。
2. `event_generator` 进入 `elif label in ("exam","resume","interview")`。
3. 从 `_GUIDANCE[AgentType.INTERVIEW]` 取文案和 `/interview`。
4. yield `guidance`，最后 yield `done`。
5. 没有调用 Orchestrator，也没有创建 `interview_sessions`。
6. multi_agent 分支同样只 yield `pipeline_plan`，步骤指向 `/resume`、`/interview`。

| label | 事件 | 是否执行 Agent | 需要的前端动作 |
|---|---|---|---|
| qa | token/meta | 是（QA 图） | 无 |
| interview | guidance | 否 | 跳 `/interview` |
| multi_agent | pipeline_plan | 否 | 依次跳两个页面 |
| clarify | guidance | 否 | 补充描述 |

**递进追问。**

**追问 1 · 这样设计的代价是什么？** 用户体验上多一次跳转；好处是参数收集、文件上传、权限校验都在专用页面完成，统一入口保持轻量。若强行在入口执行，接口会变得又长又难测。

**追问 2 · 怎么让 E2E 真正覆盖面试？** 在脚本里继续调用 `POST /interview/sessions` 和 `/interview/sessions/{id}/chat`，或直接复用第 7 章的 `itv_07_13_e2e.py`；统一入口只验证“路由到正确页面”。

**常见误答。** “multi_agent 会立刻跑简历和面试两个 Agent。” 不会，它只返回计划。

### 题 2 · 这个脚本的失败 detection 有什么缺口？

**面试官问法。** `stream_one` 有没有检查 HTTP 状态码？如果后端返回 401 或 500，脚本会怎样？最后为什么还会打印“全分支验证完成”？`trust_env` 在这里有什么影响？怎么改造成可靠的测试？

**口述答案。** 没有检查状态码，也没有 `raise_for_status()`；非 2xx 时可能读到空体或错误体，`json.loads` 失败或事件类型不认识，循环结束，脚本继续下一句，最后无条件打印成功。`httpx.stream` 没设 `trust_env=False`，系统代理可能拦截 localhost。要可靠，应在进入循环前检查 `resp.status_code == 200`、校验 `content-type`、为每个预期分支断言事件序列，并设 `trust_env=False`。

**展开推导。**

1. `with httpx.stream(...) as resp` 只建立流，不自动抛 HTTP 错误。
2. `iter_lines()` 对错误响应也会逐行产出。
3. `if not line.startswith("data:")` 会跳过普通 JSON 错误体。
4. 没有 `assert`，异常（如 KeyError）会中断脚本，但不会给出“哪条分支失败”的结构化结论。
5. 末行 `print_section("✅ ...")` 在 `__main__` 末尾无条件执行；如果前面某句抛异常，脚本会终止，末行不会执行——所以“打印了成功”只能说明没抛异常，不能说明分支正确。

| 故障 | 当前表现 | 应然 |
|---|---|---|
| 401 | 可能空输出，继续 | 立即失败并提示登录 |
| 500 | 可能 JSONDecodeError/无输出 | 断言状态码 |
| 代理拦截 | 连接错误/502 | `trust_env=False` |
| 路由错分支 | 打印了别的卡片 | 断言 `type` 序列 |

**递进追问。**

**追问 1 · 为什么 SSE 测试不能只看最后答案？** SSE 的价值在事件序列：`routing_decision` 是否先到、`progress` 是否出现、`meta` 是否带来源。只看拼接文本会漏掉路由/降级问题。

**追问 2 · 怎么处理流式超时？** 当前 `timeout=60.0` 是整体超时；可以设置 connect/read 分离超时，并对“长时间无 token”做心跳检测。服务端也应定期发注释帧保活。

**常见误答。** “`httpx.stream` 会自动对 4xx/5xx 抛异常。” 不会，需要显式 `raise_for_status()` 或检查状态码。
