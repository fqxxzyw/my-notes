# test/evaluation/run_system_health.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/evaluation/run_system_health.py`，共 353 行。它从“系统整体”评估三个指标：

1. **P95 延迟**：95% 的 QA 请求在多少毫秒内返回；
2. **兜底率**：`fallback_used=True` 或 `answer_mode="llm_direct"` 的比例；
3. **Langfuse token 用量**（可选）。

前置条件：后端、PostgreSQL、Milvus 已启动；`gold/qa_gold.json` 已准备；LLM 可用。

## 配置与请求（L45–97）

```python
GOLD_FILE = "qa_gold.json"
ROUNDS = 2
```

```python
payload = {
    "session_id": session_id,
    "message": question,
    "course_id": None,
    "enable_web_search": False,
}
```

**每个请求用新 session。** `sid = f"health_{r}_{idx}"`（L123），因此没有多轮记忆收益，每次都是冷启动式的单轮问答；这会让延迟偏高，但更接近“首问”体验。
**非流式。** 用 `POST /qa/chat`，等完整回答；延迟包含检索 + 生成全过程。

```python
if resp.status_code != 200:
    return latency_ms, True, "error"
...
mode = data.get("answer_mode", "")
fallback = data.get("fallback_used", False) or mode == "llm_direct"
```

**兜底判定。** HTTP 非 200、异常、`fallback_used=True`、`answer_mode=="llm_direct"` 都算兜底。注意：`llm_direct` 是“低置信度直接让 LLM 回答”，在业务上是一种降级路径，但不一定是错误；把它计入兜底率是有意为之。

## 批量执行（L101–140）

```python
token = login()
headers = auth_headers(token)
async with httpx.AsyncClient() as client:
    for r in range(ROUNDS):
        for q_item in questions:
            ...
            lat, fb, mode = await send_qa_request(client, headers, question, sid)
```

**“压测”其实是串行循环**：外层轮次、内层问题，逐个 `await`，没有并发。因此：

- 样本量 = 问题数 × 2；
- 总耗时 ≈ 单请求延迟之和；
- P95 反映的是串行请求分布，不是并发压力下的表现；
- 用 `AsyncClient` 只是为了复用连接，不是并发。

## 指标计算（L144–172）

```python
latencies = sorted(r["latency_ms"] for r in results)
n = len(latencies)
p95_idx = int(n * 0.95)
p95_idx = min(p95_idx, n - 1)
p95 = latencies[p95_idx]
p50 = latencies[n // 2]
avg = round(statistics.mean(latencies))
fallback_count = sum(1 for r in results if r["fallback"])
fallback_rate = fallback_count / n
```

**P95 取法。** 排序后取下标 `floor(n*0.95)`，并夹到 `n-1`。例如 n=20 → 下标 19（最大值）；n=100 → 下标 95（第 96 个值）。严格来说常用最近秩法是 `ceil(0.95*n)-1`，这里略有偏差；样本越小，P95 越接近最大值，参考意义越弱。
**P50。** 取 `n//2`，偶数样本时是偏上的中位数。
**兜底率。** 兜底次数 / 总请求数，分母包含 HTTP 错误和异常请求。

## Langfuse token 统计（L176–227）

```python
from langfuse import get_client
client = get_client()
resp = client.api.legacy.observations_v1.get_many(
    limit=100, type="GENERATION", page=page)
```

分页拉取所有 `GENERATION` 观测，累加 `usage.input/output`，统计 `gen_count`。没有数据或 Langfuse 不可用时返回 `None`，不影响主报告。

**注意。** 它统计的是 Langfuse 里的**全部历史** GENERATION，不是本次压测产生的 token；报告标题“最近 N 次 LLM 调用”容易让人误解为本次样本。

## 报告与结论（L231–287）

```python
p95_pass = p95 <= P95_TARGET_MS          # 8000
fb_pass = fb_rate <= FALLBACK_RATE_TARGET # 0.05
all_pass = p95_pass and fb_pass
```

打印请求数、平均/P50/P95、兜底次数/率；不达标时给优化方向（BGE-M3/Milvus/LLM；知识库覆盖/Rerank 阈值）。

## 主流程（L290–346）

```python
async def main(mode: str = "all"):
    if mode in ("latency", "all"): ...
    if mode in ("langfuse", "all"): ...
```

三种模式：`latency` 只压测、`langfuse` 只取 token、`all` 两者。`latency/all` 下如果 gold 为空，`sys.exit(1)`。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 加载 gold | 文件存在 | JSON 合法 | 问题列表；为空 exit 1 |
| 登录 | 后端/账号 | 200 | token |
| 压测 | 问题 × 2 | 串行 POST `/qa/chat` | 每条记录延迟/兜底/mode |
| 计算 | 结果非空 | 排序、分位、比例 | P50/P95/avg/兜底率 |
| 报告 | 指标 | P95≤8000 且兜底率≤5% | 达标/不达标 |
| Langfuse | 可选 | 服务/数据可用 | token 汇总或 None |

**没有 `sys.exit(1)` 表示“不达标”。** `print_verdict` 只打印；脚本退出码仍为 0（除非 gold 缺失或未捕获异常）。要作为门禁需显式设置退出码。

## 面试题

### 题 1 · 这个“P95”算得对吗？样本量有什么影响？

**面试官问法。** P95 的下标怎么取？n=20 时取到哪个值？n=100 时呢？这和标准最近秩法有什么区别？`ROUNDS=2` 的样本量够吗？串行请求能代表系统吞吐吗？

**口述答案。** 排序后取 `int(n*0.95)`，再夹到 `n-1`。n=20 时 `int(19)=19`，取最大值；n=100 时取下标 95（第 96 个值）。标准最近秩法常用 `ceil(0.95*n)-1`，n=100 时是 94（第 95 个值），这里偏高一位。`ROUNDS=2` 乘以问题数通常只有十几到二十几个样本，P95 基本等于最大值，统计意义弱。串行请求只反映单请求延迟，不代表并发吞吐。

**展开推导。**

1. 分位数需要足够样本才稳定；小样本的 P95 对异常值极敏感。
2. `int(n*0.95)` 在 n 较小时容易落到最后一个。
3. 串行执行没有排队/竞争，延迟偏低；并发压测才能暴露连接池/模型排队问题。
4. 每个请求新 session，避免记忆影响，但也少了缓存命中。
5. 应该报告样本量，并区分冷/热请求。

| n | `int(n*0.95)` | 取到 |
|---|---|---|
| 10 | 9 | 最大值 |
| 20 | 19 | 最大值 |
| 100 | 95 | 第 96 个 |
| 200 | 190 | 第 191 个 |

**递进追问。**

**追问 1 · 为什么不用平均值？** 平均值会被长尾拉高/掩盖分布；P95 更关注大多数用户体验和尾部。两者应一起看。

**追问 2 · 怎么才能做真正的压测？** 用 `asyncio.gather`/信号量控制并发，固定 QPS，记录成功率和连接池等待；区分冷启动和热缓存。

**常见误答。** “P95 就是 95% 的平均延迟。” 不是，它是分位值。

### 题 2 · “兜底率”把 `llm_direct` 算进去合理吗？

**面试官问法。** `fallback` 在代码里怎么判定？`llm_direct` 为什么算兜底？HTTP 非 200 和异常算不算？分母是什么？兜底率 5% 说明什么？

**口述答案。** `fallback = fallback_used or answer_mode=="llm_direct"`；HTTP 非 200 和异常也返回 `True`。`llm_direct` 是低置信度时绕过 RAG 直接让 LLM 回答，属于“没检索到好内容”的降级路径，所以计入兜底。分母是全部请求（含失败）。5% 说明大多数请求走了正常 RAG，但不区分“合理 direct”和“故障 direct”。

**展开推导。**

1. `fallback_used` 来自 Agent 的降级标记。
2. `answer_mode` 为 `llm_direct` 表示低置信度分支。
3. 非 200/异常直接标记 `True`，并记 mode=`error`。
4. 兜底率 = 兜底请求数 / 总请求数。
5. 高兜底率可能意味着知识库覆盖不足、Rerank 阈值过高、或服务故障。

| 情况 | fallback | 含义 |
|---|---|---|
| rag | False | 正常 |
| llm_direct | True | 低置信度降级 |
| web_augmented | False | 联网补充 |
| HTTP 500 | True | 服务故障 |
| 异常 | True | 网络/超时 |

**递进追问。**

**追问 1 · 为什么 web_augmented 不算兜底？** 它是主动联网增强，不是失败降级；但如果联网本身是因为知识库缺失，业务上也可以视为一种“补救”。口径要写清楚。

**追问 2 · 怎么区分“合理 direct”和“故障”？** 把 HTTP 错误/异常单独统计为错误率，把 `llm_direct` 单独统计为低置信度率；不要混在一个兜底率里。

**常见误答。** “兜底率只统计 fallback_used 字段。” 代码还把 `llm_direct`、非 200、异常算进去了。
