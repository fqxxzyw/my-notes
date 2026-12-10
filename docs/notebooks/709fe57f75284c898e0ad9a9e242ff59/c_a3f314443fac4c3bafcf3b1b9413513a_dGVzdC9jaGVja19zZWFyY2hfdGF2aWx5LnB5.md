# test/check_search_tavily.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_search_tavily.py`，共 16 行。它直接调用 `backend.mcp_server.web_search_server._search_tavily`，用 Tavily API 做一次搜索并打印结果。

前置知识：

- `_search_tavily` 在 `web_search_server.py` L19–42；
- Tavily 是结构化搜索 API，需要 API Key；
- 返回字段被统一成 `title/url/snippet/content`。

**Key 的来源。** 脚本用 `os.getenv("tavilyApiKey")`（L11），注释说“直接放到了系统环境变量”。注意这与项目配置不一致：`Settings.tavily_api_key` 读的是 `.env.local` 里的 `TAVILY_API_KEY`（大小写不敏感），而 `web_search` 工具用的是 `settings.tavily_api_key`。如果系统环境变量名不是 `tavilyApiKey`，这里会传 `None`。

## 调用（L6–14）

```python
ret = asyncio.run(_search_tavily(
    "艾隆马斯克最近干啥了？",
    5,
    os.getenv("tavilyApiKey")
))
print(ret)
```

**参数。** 查询词、`max_results=5`、API Key。
**执行前。** 需要网络可访问 `https://api.tavily.com/search`；Key 有效。
**执行后。** 打印 list，最多 5 条。

## 被调函数（web_search_server.py L19–42）

```python
async with httpx.AsyncClient(timeout=15.0) as client:
    resp = await client.post(
        "https://api.tavily.com/search",
        json={
            "api_key":             api_key,
            "query":               query,
            "max_results":         max_results,
            "include_answer":      False,
            "include_raw_content": False,
        },
    )
    resp.raise_for_status()
return [
    {
        "title":   r.get("title", ""),
        "url":     r.get("url", ""),
        "snippet": r.get("content", "")[:500],
        "content": r.get("content", ""),
    }
    for r in resp.json().get("results", [])
]
```

**关键点。**

- Key 放在 JSON body 的 `api_key` 字段，不是 `Authorization` 头；
- 15 秒超时，没有 `trust_env=False`，系统代理可能影响外网请求；
- `raise_for_status()` 对 401/429/5xx 抛异常；
- `include_answer=False`、`include_raw_content=False`，只要结果列表；
- `snippet` 截断 500 字，`content` 保留 Tavily 返回的 `content`。

## 执行前状态 → 条件命中 → 执行后断言

| 阶段 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 读取 Key | 系统环境变量 | `tavilyApiKey` 存在且有效 | 传入函数 |
| 请求 | 外网可达 | POST `/search` | 200 + `results` |
| 输出 | 无 | — | `print(ret)` |

**没有断言。** Key 缺失时 `api_key=None`，Tavily 通常返回 401，`raise_for_status()` 抛异常；Key 有效但 0 条结果时打印 `[]`。脚本不区分“Key 错”“限流”“无结果”。

## 面试题

### 题 1 · 为什么这个脚本的 Key 读取方式和项目配置不一致？

**面试官问法。** 脚本从哪里读 Tavily Key？`Settings.tavily_api_key` 从哪里读？两者不一致会怎样？`web_search` 工具实际用哪个？部署时应该怎么配？

**口述答案。** 脚本读系统环境变量 `tavilyApiKey`；`Settings` 读 `.env.local` 的 `TAVILY_API_KEY`（大小写不敏感），字段名是 `tavily_api_key`。脚本是手测，绕过了配置层；`web_search` 工具实际用 `settings.tavily_api_key`。部署时应统一用 `.env.local`/环境变量 `TAVILY_API_KEY`，不要在业务代码里用自定义大小写变量名。

**展开推导。**

1. `os.getenv` 区分大小写（Windows 上通常不区分，Linux 区分）。
2. `Settings` 用 Pydantic 字段 `tavily_api_key` 映射 `TAVILY_API_KEY`。
3. 脚本传 `None` 时，Tavily 返回 401，函数抛 `HTTPStatusError`。
4. 工具的降级路径（L97–103）只在 `settings.tavily_api_key` 非空时才尝试 Tavily；为空直接走 DDG。
5. 因此“脚本能跑”不代表“工具会走 Tavily”。

| 来源 | 变量名 | 使用者 |
|---|---|---|
| 脚本 | `tavilyApiKey` | 本脚本 |
| Settings | `TAVILY_API_KEY` / `tavily_api_key` | `web_search` 工具 |
| 空值 | — | 工具直接降级 DDG |

**递进追问。**

**追问 1 · Key 放在 body 里安全吗？** 只要走 HTTPS，body 与 header 一样受 TLS 保护；但代理/日志可能记录 body，生产要避免把 Key 打进日志。

**追问 2 · 为什么工具要“Tavily 失败再 DDG”？** Tavily 结果结构化、质量较稳；DDG 免费兜底。Key 缺失/限流/网络故障时仍能返回结果。

**常见误答。** “脚本读的就是 `.env.local` 的配置。” 不是，它直接读系统环境变量。

### 题 2 · 这个冒烟脚本的失败模式有哪些？

**面试官问法。** Key 为 `None` 会怎样？Tavily 返回 429 呢？返回 200 但 `results` 为空呢？`trust_env` 没关会有什么影响？脚本有断言吗？

**口述答案。** Key 为 `None` 通常 401，`raise_for_status()` 抛异常；429 同样抛；200 + 空 `results` 返回 `[]`，脚本正常打印、不失败；没关 `trust_env`，系统代理可能把外网请求带走导致 SSL/连接错误；没有断言。

**展开推导。**

1. `httpx.AsyncClient(timeout=15.0)` 默认读取环境代理。
2. `api_key=None` 被 JSON 序列化为 `null`，Tavily 判未授权。
3. `raise_for_status()` 把 4xx/5xx 变成异常。
4. 空结果不是异常，`[... for r in []]` 返回 `[]`。
5. 脚本只 `print`，退出码由是否抛异常决定。

| 情况 | 表现 |
|---|---|
| Key 缺失/错 | 401 → 异常 |
| 限流 | 429 → 异常 |
| 网络/代理 | 连接/SSL 异常 |
| 无结果 | `[]`，正常退出 |
| 返回结构变化 | 字段默认空串，静默 |

**递进追问。**

**追问 1 · 怎么区分“无结果”和“Key 失效”？** 看 HTTP 状态码/错误体；当前函数把非 2xx 都变成异常，调用方可用异常类型区分，但空结果需要业务层判断。

**追问 2 · 为什么不用 `include_answer=True`？** 本项目只需要原始结果列表给 Agent 拼上下文；Tavily 的 answer 是额外生成，增加成本且可能引入不可控内容。

**常见误答。** “返回 0 条就是 Key 错了。” 0 条可能只是查询没结果。
