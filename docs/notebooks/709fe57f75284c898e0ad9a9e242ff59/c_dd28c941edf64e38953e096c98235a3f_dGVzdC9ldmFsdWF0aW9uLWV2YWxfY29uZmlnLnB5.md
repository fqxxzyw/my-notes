# test/evaluation/eval_config.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/eval_config.py`，共 105 行。它是第 11 章所有评估脚本的**共享配置与工具模块**：统一项目根、环境变量、后端地址、测试账号、gold 目录、评估阈值，以及登录、请求头、横幅、结论打印。

前置知识：

- `Path(__file__).resolve().parent.parent.parent` 从 `test/evaluation/eval_config.py` 往上三级得到项目根；
- `.env.local` 由 `load_dotenv` 注入 `os.environ`，但不会自动进 `Settings`（Pydantic 自己读文件）；
- 所有阈值都是“课程演示用”的工程目标，不是统计学保证。

## 路径与环境（L12–29）

```python
PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from dotenv import load_dotenv
load_dotenv(PROJECT_ROOT / ".env.local")

BASE_URL = os.getenv("EVAL_BASE_URL", "http://localhost:8000")
API_PREFIX = f"{BASE_URL}/api/v1"

STUDENT_USERNAME = "student01"
STUDENT_PASSWORD = "Student@123456"

GOLD_DIR = Path(__file__).resolve().parent / "gold"
```

**项目根。** 文件在 `test/evaluation/` 下，`parent` 是 `evaluation`，再两级是 `test`、项目根。注释说“上两级”，是相对 `evaluation/` 目录而言。
**URL 可覆盖。** 设置 `EVAL_BASE_URL` 可指向非本机后端；否则默认 `localhost:8000`。
**gold 目录。** 固定为 `test/evaluation/gold/`，各脚本只传文件名。

## 评估阈值（L31–54）

| 常量 | 值 | 用途 |
|---|---|---|
| `RECALL_TARGET` | 0.90 | QA 检索 Recall@K ≥ 90% |
| `CORRECTNESS_TARGET` | 0.85 | QA 回答正确率 ≥ 85% |
| `MAE_TARGET` | 5.0 | 试卷批改平均绝对误差 ≤ 5 分 |
| `KAPPA_TARGET` | 0.6 | 试卷等级一致性 Cohen's κ ≥ 0.6 |
| `ISSUE_RECALL_TARGET` | 0.60 | 简历问题召回率 ≥ 60% |
| `SCORE_MAE_TARGET` | 5.0 | 简历评分 MAE ≤ 5 分 |
| `REPORT_QUALITY_TARGET` | 80 | 面试报告 LLM Judge ≥ 80 |
| `P95_TARGET_MS` | 8000 | 系统 P95 延迟 ≤ 8 秒 |
| `FALLBACK_RATE_TARGET` | 0.05 | 兜底率 ≤ 5% |

**口径差异。** QA 的 0.90/0.85 很严；简历问题召回只要求 0.60，因为“发现问题”本身主观且专家标注可能不完整；报告质量 80 是 LLM Judge 分数，波动大。

## gold 加载（L57–65）

```python
def load_gold(filename: str):
    filepath = GOLD_DIR / filename
    if not filepath.exists():
        print(f"  [WARN] Gold 数据文件不存在：{filepath}")
        print(f"         请先按课件格式准备该文件。")
        return []
    with open(filepath, "r", encoding="utf-8") as f:
        return json.load(f)
```

**失败策略是“返回空列表”而不是抛异常。** 各脚本拿到 `[]` 后自己决定：QA/简历/面试脚本通常 `sys.exit(0)`，系统健康脚本 `sys.exit(1)`。这意味着“缺 gold”在不同脚本里退出码不一致。

## 登录与请求头（L68–85）

```python
def login(username=STUDENT_USERNAME, password=STUDENT_PASSWORD) -> str:
    import httpx
    resp = httpx.post(f"{API_PREFIX}/auth/login",
                      json={"username": username, "password": password},
                      timeout=10.0)
    resp.raise_for_status()
    return resp.json()["access_token"]
```

**注意：没有 `trust_env=False`。** 与手测脚本不同，这里会读取系统/环境代理；localhost 被代理时可能 502。超时 10 秒，登录慢会直接失败。
`auth_headers` 返回 `Authorization: Bearer ...` 和 `Content-Type: application/json`。

## 输出工具（L88–104）

`print_banner` 打 62 个等号的横幅；`print_verdict(passed, pass_msg, fail_msg)` 根据布尔值打印“综合结论：达标 ✅ / 不达标 ❌”。它们只负责展示，不影响退出码。

## 执行前状态 → 条件命中 → 执行后断言

| 使用方 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 任意评估脚本 | 导入本模块 | 项目根、`.env.local`、gold 目录 | 常量与函数可用 |
| `login` | 后端已启动 | 账号密码正确 | 返回 token，否则抛 HTTP 异常 |
| `load_gold` | 文件存在 | JSON 合法 | 返回 list/dict；缺失返回 `[]` |

**本模块自身没有断言。** 它是“配置 + 工具库”；真正的判定在各评估脚本里。

## 面试题

### 题 1 · 为什么评估脚本要共享一个 `eval_config`？

**面试官问法。** 如果把阈值、账号、URL 分别写在 6 个评估脚本里，会有什么问题？`eval_config` 统一了哪些东西？`EVAL_BASE_URL` 有什么用？`load_gold` 缺失时为什么返回空列表而不是抛异常？

**口述答案。** 分散写会导致阈值漂移、账号/URL 不一致、改一处要改六处，评估结果不可比。`eval_config` 统一了项目根/路径、`.env.local`、后端地址、测试账号、gold 目录、所有阈值和登录/打印工具。`EVAL_BASE_URL` 让同一套脚本可以打本地、测试或远端后端。`load_gold` 返回空列表是“软失败”，让各脚本决定是提示退出还是继续；代价是不同脚本退出码不统一。

**展开推导。**

1. 评估指标必须口径一致，否则 11-2 和 11-6 的“达标”不可比。
2. 路径用 `__file__` 推导，避免 CWD 差异。
3. 账号固定为种子数据里的 `student01`。
4. `load_gold` 只负责读文件，不替调用方决定“缺数据算不算失败”。
5. 软失败让脚本能打印友好提示，但也容易漏掉配置问题。

| 配置 | 集中前 | 集中后 |
|---|---|---|
| 阈值 | 各脚本各写 | 一处修改 |
| URL | 硬编码 | `EVAL_BASE_URL` |
| 路径 | 相对 CWD | 项目根绝对 |
| gold | 各自拼路径 | `GOLD_DIR` |

**递进追问。**

**追问 1 · 为什么不用 pytest fixture 统一？** 这些是手工评估脚本，不是单元测试；用模块级常量更直接。要工程化可以改成 pytest + fixture + marker。

**追问 2 · `load_dotenv` 和 `Settings` 读的是同一个文件吗？** 是同一个 `.env.local`，但 `load_dotenv` 注入 `os.environ` 给第三方库（Langfuse/httpx）用；`Settings` 自己解析文件。两套机制可能不一致（例如大小写、类型转换）。

**常见误答。** “有了 `eval_config`，缺 gold 会自动报错。” 不会，它只返回 `[]`。

### 题 2 · 评估脚本的登录为什么可能被代理坑？

**面试官问法。** `login` 用了 `httpx.post`，有没有关代理？如果机器设置了 `HTTP_PROXY`，访问 `localhost:8000` 会怎样？手测脚本为什么经常写 `trust_env=False`？超时 10 秒够吗？

**口述答案。** `eval_config.login` 没有 `trust_env=False`，会读取系统/环境代理；某些代理不排除 localhost，会把请求转发出去导致 502/连接失败。手测脚本（如 `check_qa_httpapi`）显式关代理就是为避免这个。10 秒对本地登录通常够，但数据库慢/冷启动时可能不够。

**展开推导。**

1. `httpx` 默认 `trust_env=True`，读取 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`。
2. 代理软件常只排除 `127.0.0.1` 而不排除 `localhost`，或反之。
3. 本地调用应直连，关代理最稳。
4. 登录接口要查库 + bcrypt 校验，冷启动可能接近 10 秒。
5. 评估脚本大量请求，代理问题会放大成“全挂”。

| 设置 | 本地直连 | 代理环境 |
|---|---|---|
| `trust_env=True` | 可能被代理 | 走代理 |
| `trust_env=False` | 直连 | 忽略代理 |

**递进追问。**

**追问 1 · 为什么不在 `eval_config` 里统一关代理？** 应该统一；目前只有部分手测脚本关了，评估脚本没关，是一致性缺口。

**追问 2 · 超时应该怎么设？** 登录可以短（5–10s），问答/批改要长（60–190s）；按接口分层设置，而不是一个全局值。

**常见误答。** “localhost 永远不会走代理。” 取决于代理的 no_proxy 配置，不能假设。
