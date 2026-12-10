# test/evaluation/run_health_check.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_health_check.py`，共 135 行。它是第 11 章的**前置连通性检查**：验证后端已启动、JWT 登录正常、四个 Agent 的路由可达，作为 11-2 ~ 11-6 深入评估的门槛。

前置条件：后端 `uvicorn backend.main:app --reload --port 8000` 已启动；数据库已 seed；`student01` 账号存在。

前置知识：它只检查“路由可达”，不验证业务功能；判定标准是 **HTTP < 500**。

## 登录（L29–51）

```python
def check_login() -> tuple[str, int]:
    start = time.time()
    try:
        resp = httpx.post(f"{API_PREFIX}/auth/login",
            json={"username": STUDENT_USERNAME, "password": STUDENT_PASSWORD},
            timeout=10.0)
        latency = round((time.time() - start) * 1000)
        if resp.status_code == 200:
            return resp.json().get("access_token", ""), latency
        print(f"    登录返回 HTTP {resp.status_code}：{resp.text[:100]}")
        return "", latency
    except Exception as e:
        ...
        return "", latency
```

**成功条件。** 200 且有 `access_token`。
**失败条件。** 非 200、网络异常、超时；都返回空 token 和耗时。`main` 看到空 token 就终止后续检查，并打印三条排查建议（后端、seed、账号）。

**注意。** `httpx.post` 没有 `trust_env=False`，系统代理可能影响 localhost。

## 单端点探活（L54–84）

```python
resp = httpx.request(method, url, headers=headers, timeout=10.0)
latency = round((time.time() - start) * 1000)
ok = resp.status_code < 500
```

**判定逻辑。**

- HTTP < 500（包括 200、401、403、404、422）→ `ok=True`；
- HTTP ≥ 500 或连接异常 → `ok=False`，`status=0`，`note` 记录异常前 80 字。

这意味着它验证的是“服务进程活着、路由注册了、没有 5xx”，**不验证** Token 是否被接受、资源是否存在、业务是否成功。401/404 也算“可达”。

## 四个端点（L109–116）

```python
endpoints = [
    ("QA Agent",    "GET", "/qa/sessions/_health_check/history"),
    ("Resume Agent", "GET", "/resume/reviews"),
    ("Exam Agent",  "GET", "/exam/my-submissions"),
    ("Interview",   "GET", "/interview/sessions"),
]
```

**为什么 QA 用 history 而不是裸列表。** 注释说明 QA 没有裸列表接口，用 `GET /qa/sessions/{id}/history` 探活；即使 session 不存在返回 404，只要 <500 就说明路由存在。

**请求头。** 每个端点都带 `Authorization: Bearer <token>`；返回 401 也会被判为可达（<500）。

## 执行与结论（L118–130）

```python
for name, method, path in endpoints:
    r = check_endpoint(token, name, method, path)
    results.append(r)
    print(f"  {r['name']:<14}: {flag}  {status_info}  ({r['latency_ms']} ms)")
...
all_ok = all(r["ok"] for r in results)
print_verdict(all_ok, pass_msg="系统就绪，可进入 11-2 ~ 11-6 深入评估")
```

`all_ok` 要求四个端点都 <500。`print_verdict` 只打印结论，**不设置退出码**；CI 不能靠它判断。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 登录 | 后端、账号 | 200 + token | 返回 token/耗时；否则中止 |
| QA 探活 | token | GET history | <500 即 OK |
| Resume | token | GET `/resume/reviews` | <500 即 OK |
| Exam | token | GET `/exam/my-submissions` | <500 即 OK |
| Interview | token | GET `/interview/sessions` | <500 即 OK |
| 结论 | 四个结果 | 全部 `ok` | 打印“系统就绪” |

## 面试题

### 题 1 · 为什么“HTTP < 500”就算健康？这检查了什么、没检查什么？

**面试官问法。** `check_endpoint` 的 `ok` 条件是什么？401/403/404 算健康吗？它验证了 Agent 的业务逻辑吗？如果数据库挂了但接口返回 500 呢？如果接口返回 200 但内容是错误提示呢？

**口述答案。** `ok = status_code < 500`，所以 401/403/404/422 都算可达。它验证的是“服务进程活着、路由注册了、没有 5xx”，不验证 Token 有效性、资源存在性或业务正确性。数据库挂了通常 500 → 不健康；但接口捕获异常后返回 200 + 错误文案时，它会误判为健康。

**展开推导。**

1. 4xx 表示“请求有问题/未授权/不存在”，但服务本身能处理。
2. 5xx 表示服务端异常，通常意味着依赖/代码故障。
3. 探活的目的只是“路由在不在”，不是“功能对不对”。
4. 200 也可能是业务失败（错误被吞）。
5. 所以它是 liveness/路由检查，不是 readiness/功能检查。

| 状态码 | `ok` | 含义 |
|---|---|---|
| 200 | ✅ | 正常 |
| 401 | ✅ | 鉴权失败但路由在 |
| 404 | ✅ | 资源不存在但路由在 |
| 500 | ❌ | 服务端异常 |
| 连接失败 | ❌ | 进程/网络不可达 |

**递进追问。**

**追问 1 · 为什么 QA 用 404 的 history 探活？** 只要路由存在，404 也是 <500；这避免为探活专门造一个 QA 列表接口。

**追问 2 · 怎么升级成 readiness？** 对每个 Agent 发一个最小但真实的请求（如 QA 问一句、Exam 查列表），断言 2xx 和关键字段；同时检查 DB/Milvus/LLM 依赖。

**常见误答。** “401 说明服务不可用。” 401 只说明凭据/权限问题，路由是通的。

### 题 2 · 这个脚本能作为 11-2 ~ 11-6 的门槛吗？

**面试官问法。** 脚本通过后能保证后续评估一定跑得通吗？它检查了 PostgreSQL/Milvus/LLM 吗？如果 `student01` 密码错了会怎样？脚本退出码能用于 CI 吗？代理会有什么影响？

**口述答案。** 不能保证。它只证明登录成功、四个路由 <500，没有检查数据库表、Milvus 集合、BGE 模型、LLM Key。密码错会登录失败并中止，这是它能发现的。脚本没有 `sys.exit(1)`，退出码始终 0，不能直接做 CI 门禁。`httpx` 没关代理，localhost 可能被代理影响。

**展开推导。**

1. 登录成功说明 PG 的 `users` 表和密码校验可用。
2. 路由 <500 说明 FastAPI 已加载各 router。
3. 但 QA 探活不检索、Exam 不批改、Interview 不建会话。
4. Milvus/LLM 故障可能只在真正调用时暴露。
5. 退出码缺失使 CI 无法据此阻断。

| 依赖 | 本脚本 | 后续评估 |
|---|---|---|
| PG 连接 | 登录间接验证 | 多处直接用 |
| Milvus | 不验证 | QA/建库需要 |
| LLM | 不验证 | 全部需要 |
| 路由 | 验证 | 需要 |

**递进追问。**

**追问 1 · 怎么让门槛更可信？** 增加依赖探活（`SELECT 1`、Milvus `has_collection`、LLM 一次最小调用），并对关键接口断言 2xx/字段，而不是只 <500。

**追问 2 · 为什么登录失败要直接中止？** 后续所有请求都带 Token；没有 Token 再探活只会得到 401，无法区分“路由在”和“服务坏”，继续检查意义不大。

**常见误答。** “四个端点都 <500 就说明四个 Agent 都能用。” 只能说明路由存在。
