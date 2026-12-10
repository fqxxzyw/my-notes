# EduAgent 面试高频题与深度解析

> 所有题目都从本仓库的真实代码出发。每题按“面试官问法 → 口述答案 → 展开推导 → 递进追问 → 常见误答”组织；先给结论，再沿代码走到具体分支。涉及真实 LLM、Milvus、PostgreSQL、MCP 服务的结果，文中会标明“按代码推导”或“取决于实际服务”。

## 目录

- [Q1 启动时迁移失败，服务还会起来吗？](#q1-启动时迁移失败服务还会起来吗)
- [Q2 配置少一个必填项，什么时候报错？](#q2-配置少一个必填项什么时候报错)
- [Q3 登录失败、账号禁用、Token 过期分别返回什么？](#q3-登录失败账号禁用token-过期分别返回什么)
- [Q4 LLMFactory 的缓存键是什么？](#q4-llmfactory-的缓存键是什么)
- [Q5 Orchestrator 的单 Agent 与 Pipeline](#q5-orchestrator-的单-agent-与-pipeline)
- [Q6 QA 图怎么按 Query 类型和置信度分流？](#q6-qa-图怎么按-query-类型和置信度分流)
- [Q7 QueryClassifier 的 0.85 阈值怎么用？](#q7-queryclassifier-的-085-阈值怎么用)
- [Q8 RAG 两阶段检索：Milvus 分数能当置信度吗？](#q8-rag-两阶段检索milvus-分数能当置信度吗)
- [Q9 三层兜底到底重试几次？](#q9-三层兜底到底重试几次)
- [Q10 Checkpointer 为什么要按 Agent 隔离？](#q10-checkpointer-为什么要按-agent-隔离)
- [Q11 QA 的 SSE 为什么只推三个节点的 token？](#q11-qa-的-sse-为什么只推三个节点的-token)
- [Q12 统一入口的五类零 Token 拦截](#q12-统一入口的五类零-token-拦截)
- [Q13 试卷批改的 interrupt 怎么恢复？](#q13-试卷批改的-interrupt-怎么恢复)
- [Q14 简历六维度并行，一个维度失败会怎样？](#q14-简历六维度并行一个维度失败会怎样)
- [Q15 模拟面试什么时候强制结束？](#q15-模拟面试什么时候强制结束)
- [Q16 MCP 工具调用怎么解析返回值？](#q16-mcp-工具调用怎么解析返回值)

---

## Q1 启动时迁移失败，服务还会起来吗？

**面试官问法。** 看 `backend/main.py` 的 `lifespan`：`run_migrations()` 包在 `try/except` 里，失败只 `logger.warning`；`init_checkpoint_pool()` 和三个本地模型预热也都包在 `try/except` 里。假设数据库密码写错，执行 `uvicorn backend.main:app`，服务会启动吗？`GET /health` 返回什么？第一个 QA 请求会在哪一步失败？如果模型预热失败，首个 QA 请求会怎样？关闭时如果 checkpoint 清理任务没有被取消，会有什么问题？

**口述答案。** 服务会启动。迁移失败只记 warning，不阻断启动；`/health` 仍然返回 `{"status":"ok","env":...}`，因为它不查数据库、不查 Milvus、也不查模型。第一个依赖数据库的请求才会失败，比如登录、QA 读摘要、Exam 写提交记录。模型预热失败也只记 warning；首次真正用到某个模型时，`get_instance()` 会再次懒加载，可能让首个请求卡住或直接失败。关闭时必须取消并等待 `_checkpoint_cleanup_loop`，再关闭 checkpoint 连接池、清空 LLM 缓存；否则后台任务可能挂在旧循环上。

**展开推导。**

1. `lifespan` 的执行顺序是：配置日志 → `run_migrations()` → `init_checkpoint_pool()` → 三个本地模型并行预热 → 进入两个 MCP 子应用的 lifespan → 启动 checkpoint 清理任务 → `yield`。每一步的异常处理不同：
   - 迁移失败：`except Exception` 只 warning，继续。
   - checkpoint 池失败：`init_checkpoint_pool` 内部捕获，`_checkpoint_pool = None`，后续 `get_memory_saver` 降级为 `MemorySaver`。
   - 模型预热失败：外层 `except` 只 warning，继续。
2. `/health` 只读 `settings.app_env`，不触发 DB/Milvus/LLM，所以它是“进程活着”的 liveness 探针，不是“依赖都可用”的 readiness 探针。
3. 首个 DB 请求：`get_db()` 借连接 → 认证失败 → 抛异常；登录接口返回 500 或由全局异常处理包装。首个 QA 请求在 `classify_query` 读 `qa_sessions.summary` 时失败，但该段有 `try/except`，只会 warning，然后继续走检索；如果 Milvus 也不可用，检索失败后走低置信度直答。
4. 模型预热失败后，`BGEMEmbedder.get_instance()` / `BGEReranker.get_instance()` / `QueryClassifier.get_instance()` 都是懒加载单例；首次调用会重新加载，加载时间可能很长，甚至再次失败。
5. 关闭阶段：`memory_module._cleanup_task.cancel()`，然后 `await` 它并吞掉 `CancelledError`；接着 `close_checkpoint_pool()`、`LLMFactory.clear_cache()`。不取消的话，后台 `while True` 任务可能继续持有连接池/循环引用。

| 失败点 | 启动是否继续 | 首个受影响请求 | 现象 |
|---|---|---|---|
| `run_migrations` | 是 | 登录/QA 读摘要/Exam 写库 | 连接或表不存在错误 |
| `init_checkpoint_pool` | 是 | 对话记忆 | 降级为 MemorySaver，重启丢历史 |
| 本地模型预热 | 是 | 首次检索/分类 | 首请求变慢或失败 |
| MCP 子应用 lifespan | 否（异常会冒泡） | — | 启动失败 |

**递进追问。**

**追问 1 · 为什么 MCP 子应用要用 `async with _kb_app.router.lifespan_context(_kb_app)` 手动嵌套？** 因为 `app.mount()` 只挂载 ASGI 应用，不会自动调用子应用的 lifespan。FastMCP 的 `streamable_http_app()` 需要在启动时初始化自己的会话管理器；不手动进入它的 `lifespan_context`，MCP 端点可能在运行时报“会话管理器未初始化”。

**追问 2 · 迁移失败只 warning，是否应该改成启动失败？** 要看部署策略。开发环境希望“服务先起来，方便看日志”；生产环境通常希望 readiness 失败、滚动发布不切流量。更稳的做法是把迁移失败暴露到 `/ready`，由编排系统决定是否摘流量，而不是让 `/health` 永远 ok。

**常见误答。** “`/health` 返回 ok 就说明数据库、Milvus、模型都正常。” 不对，它只证明 FastAPI 进程能响应；真正的依赖健康要单独做 readiness 检查。

---

## Q2 配置少一个必填项，什么时候报错？

**面试官问法。** `backend/config.py` 的 `Settings` 里，`db_user`、`db_password`、`jwt_secret_key` 没有默认值。假设 `.env.local` 里删掉 `DB_USER`，应用会在什么时候报错？`get_settings()` 被 `@lru_cache` 装饰，两次调用是同一个对象吗？第一次调用之后修改环境变量，再调用 `get_settings()` 会拿到新值吗？如果 `.env.local` 里写 `DB_PORT=abc`，或者多写一个未定义字段，分别会怎样？

**口述答案。** 删除 `DB_USER` 会在第一次构造 `Settings()` 时抛 `ValidationError`，也就是模块导入/应用启动阶段，服务起不来。`get_settings()` 有 `lru_cache`，两次调用返回同一个对象；第一次之后改环境变量不会更新，除非 `get_settings.cache_clear()`。`DB_PORT=abc` 会在 `int` 校验时报错，同样起不来；未定义字段因为 `extra="ignore"` 被忽略。进程环境变量通常优先于 `.env.local`。

**展开推导。**

1. `Settings` 继承 `BaseSettings`，`env_file` 指向工程根目录的 `.env.local`，`case_sensitive=False`，`extra="ignore"`。没有默认值的字段是必填项。
2. `get_settings()` 第一次调用时执行 `Settings()`；Pydantic 读取 init 参数、环境变量、`.env.local`、默认值，按优先级合并并做类型校验。缺必填项 → `ValidationError`；`DB_PORT=abc` → `int_parsing`。
3. `@lru_cache()` 把返回值缓存；之后调用直接返回同一对象。`Settings` 不是每次请求重新读文件，所以运行中改 `.env.local` 不会生效。
4. `database_url` 是 `@property`，每次访问都用当前字段拼串；但它依赖的字段已经被缓存，所以也不会感知外部变化。
5. `deepseek_api_key: str = os.getenv('AliApiKey')` 有一个隐蔽点：如果环境变量不存在，默认值是 `None`；Pydantic 默认不校验默认值（`validate_default=False`），所以这个字段可能是 `None`，尽管注解写的是 `str`。到 `init_chat_model(api_key=None)` 时才在请求阶段暴露。

| 条件 | 报错时机 | 结果 |
|---|---|---|
| 缺 `DB_USER` | 首次 `Settings()` | 启动失败 |
| `DB_PORT=abc` | 首次 `Settings()` | 启动失败 |
| `.env.local` 多一个键 | 不报错 | `extra="ignore"` |
| 首次调用后改环境变量 | 不生效 | 返回缓存对象 |
| 缺 `AliApiKey` | 不一定在启动时报 | 字段可能为 `None`，请求时失败 |

**递进追问。**

**追问 1 · 进程环境变量和 `.env.local` 谁优先？** 在 pydantic-settings 的默认优先级里，init 参数 > 环境变量 > dotenv 文件 > 默认值。所以部署时用环境变量覆盖 `.env.local` 是可行的；但 `.env.local` 如果被打进镜像，仍可能泄露密钥，生产应只注入环境变量。

**追问 2 · 测试时怎么换配置？** 可以 `Settings(_env_file=".env.test")` 直接构造，或先 `get_settings.cache_clear()` 再改环境变量。不要在测试里直接改 `get_settings()` 返回对象的字段，因为它是全局单例，会影响其他测试。

**常见误答。** “注解写了 `str`，默认值就一定是字符串。” 不对，默认值默认不参与校验；`os.getenv()` 返回 `None` 时字段可能就是 `None`。这个误答在环境变量恰好存在时看不出来。

---

## Q3 登录失败、账号禁用、Token 过期分别返回什么？

**面试官问法。** 看 `backend/api/v1/auth.py` 的 `/login` 和 `backend/dependencies.py` 的 `get_current_user`。分别请求：用户名不存在、账号 `is_active=False`、密码错误、正确登录。状态码和响应体是什么？Token 里装了哪些字段？如果用户登录后管理员把账号禁用，或者把角色从 student 改成 teacher，旧 Token 还能用吗？Token 过期、签名错误、缺少 `sub` 分别会怎样？

**口述答案。** 用户名不存在 → 401“用户名或密码错误”；账号禁用 → 403“账号已被禁用”；密码错误 → 401“用户名或密码错误”；正确 → 200，返回 `access_token`、`token_type=bearer`、`expires_in`、`role`、`user_id`。Token 的 payload 是 `sub`（用户 ID）、`role`、`tenant_id`、`exp`，只是签名，不是加密。旧 Token 在过期前仍然可用：`get_current_user` 只验签和取 payload，不再查数据库，所以禁用账号/改角色不会立即失效。过期或签名错误 → 401；缺少 `sub` → 401。

**展开推导。**

1. `/login` 的参数化 SQL 用 `username = :val OR email = :val LIMIT 1` 同时支持用户名/邮箱；找不到 → 401。
2. 找到后先看 `is_active`，False → 403；再用 `pwd_context.verify` 校验 bcrypt，放在 `run_in_executor` 里，避免 ~100ms 的 CPU 计算阻塞事件循环。
3. 校验通过后 `_create_access_token` 把 `sub/role/tenant_id` 加上 `exp`，用 `jwt_secret_key` 和 `HS256` 签名；`TokenResponse` 里 `expires_in = 分钟 * 60`。
4. `get_current_user` 用 `HTTPBearer` 取 Token，`jwt.decode` 验签/过期；`payload.get("sub")` 为空 → 401；`role` 默认 student，`tenant_id` 默认 `tenant_default`。
5. 整个过程不查 `users` 表，所以“禁用/改角色”不会影响已签发 Token；这是无状态 JWT 的典型取舍。要立即失效，需要短 TTL + 刷新令牌、Token 黑名单/版本号，或每次请求查一次用户状态。

| 场景 | 状态码 | 关键响应 |
|---|---|---|
| 用户名不存在 | 401 | 用户名或密码错误 |
| 账号禁用 | 403 | 账号已被禁用 |
| 密码错误 | 401 | 用户名或密码错误 |
| 正确登录 | 200 | token + expires_in + role + user_id |
| Token 过期/签名错 | 401 | 无效的认证凭证 |
| Token 缺 sub | 401 | 无效的认证凭证 |

**递进追问。**

**追问 1 · 为什么密码校验要放进线程池？** bcrypt 是故意设计成慢的 CPU 操作；在 `async def` 里直接 `verify` 会占住事件循环，其他请求排队。`run_in_executor` 把它挪到工作线程，循环可以继续调度。

**追问 2 · JWT 的 payload 能被用户看到吗？** 能。JWT 是 Base64URL 编码 + 签名，不是加密；任何人都能解出 `sub/role/tenant_id`。所以不要往 payload 里放密码、密钥等敏感信息；需要保密就再加一层加密（JWE）或改用服务端会话。

**常见误答。** “把用户禁用后，旧 Token 立刻失效。” 不会；无状态 JWT 在过期前仍然有效。这个误答在只测“登录瞬间”时看不出来。

---

## Q4 LLMFactory 的缓存键是什么？

**面试官问法。** 看 `backend/core/llm_factory.py`。连续调用 `LLMFactory.get_llm("qa")` 两次，返回同一个实例吗？再调用 `get_llm("qa", temperature=0.3)`、`get_llm("qa", streaming=True)`、`get_llm("qa", thinking="disabled")`，分别会新建实例吗？`get_structured_llm("resume", Schema)` 和 `get_llm("resume")` 是同一个对象吗？为什么 `max_retries=0`？为什么 httpx 客户端要 `trust_env=False`？

**口述答案。** 缓存键是 `{model_key}_{temperature}_{streaming}_{thinking}`；参数完全相同才复用，任一不同都会新建。`get_structured_llm` 先取 `thinking="disabled"` 的普通模型，再 `with_structured_output(..., method="json_schema")`，返回的是一个新的 Runnable，不是缓存的模型对象；底层模型仍可能命中缓存。`max_retries=0` 是因为重试统一由 `retry.py` 管，模型层再重试会放大次数。`trust_env=False` 是为了绕过系统/环境代理，避免本地或云端请求被代理劫持导致 SSL/502。

**展开推导。**

1. `_AGENT_MODEL_ROUTING` 把 `qa/exam_subjective/exam_code/resume/interview/intent/summarize` 映射到 `chat` 或 `code`；`_MODEL_ID_MAP` 再把 `chat/code` 映射到配置里的实际模型名。
2. `get_llm` 先校验 `agent_type`，未知直接 `ValueError`；然后拼 `cache_key`。`thinking` 必须进键，因为同一个 Agent 可能同时要开/关 thinking。
3. `_build_model_kwargs` 统一设置 `model_provider="openai"`、`temperature`、`api_key`、`base_url`、`max_retries=0`、同步/异步 httpx 客户端；`get_llm` 再补 `streaming` 和 `extra_body={"enable_thinking": thinking == "enabled"}`。
4. `get_structured_llm` 用 `thinking="disabled"` 取模型，然后 `with_structured_output(output_schema, method="json_schema")`。结构化包装器每次调用都会新建，但底层 `get_llm` 可能复用缓存。
5. 关闭 Qwen 的 thinking 是结构化输出的前提；代码注释说明 DeepSeek V4 默认 thinking，开启时不能结构化输出，所以这里强制关闭。

| 调用 | 缓存键/对象 | 是否复用 |
|---|---|---|
| `get_llm("qa")` ×2 | `chat_0_False_enabled` | 是 |
| `get_llm("qa", temperature=0.3)` | `chat_0.3_False_enabled` | 新实例 |
| `get_llm("qa", streaming=True)` | `chat_0_True_enabled` | 新实例 |
| `get_llm("qa", thinking="disabled")` | `chat_0_False_disabled` | 新实例 |
| `get_structured_llm("resume", S)` | 底层模型 + 新 Runnable | 底层可能复用，Runnable 新建 |

**递进追问。**

**追问 1 · 缓存会不会导致不同请求共享对话状态？** 不会。模型对象只保存客户端配置，不保存某次对话的消息；消息由调用方传入。共享模型实例是安全的，前提是不要往模型对象上挂请求级状态。

**追问 2 · 如果结构化输出连续返回 `None`，应该在哪一层重试？** 业务节点自己重试（例如简历六维度和面试报告都写了 2~3 次），或依赖 `with_retry` 的通用重试；不要同时让模型层 `max_retries` 再重试，否则次数相乘、延迟放大。结构化解析失败通常不是网络抖动，重试前最好检查 Prompt/Schema 是否匹配。

**常见误答。** “同一个 `agent_type` 就一定是同一个模型实例。” 不对，温度、流式、thinking 都会改变缓存键；`get_structured_llm` 还会额外包一层 Runnable。

---

## Q5 Orchestrator 的单 Agent 与 Pipeline

**面试官问法。** 看 `backend/core/orchestrator.py`。`AgentRequest.pipeline_mode=False` 和 `True` 分别走哪条路径？`job_preparation` 的步骤是什么？如果简历步骤返回 `weighted_score=50`，面试步骤还会执行吗？最终 `AgentResponse.success` 是什么？`session_id` 为什么要加 `_step{idx}`？如果某个步骤抛异常，`handle` 会向上抛吗？再看 `_run_single_agent` 的返回契约：`with_retry` 的降级结果如果没有 `messages` 字段，会发生什么？

**口述答案。** `pipeline_mode=False` 走 `_run_single_agent`，直接调用目标 Agent 的图；`True` 走 `_run_pipeline`。`job_preparation` 是 `[RESUME, INTERVIEW]`。简历 `weighted_score=50 < 60` 时，循环在简历步骤后 `break`，面试不执行；但 `_aggregate_pipeline` 看到简历成功，会把整体 `success` 置为 `True`，`structured` 只有 `step_1`，调用方如果只看 `success` 会误以为整条求职链路都完成了。`session_id` 加 `_step{idx}` 是为了让每一步有独立的 checkpoint thread，避免简历和面试共用同一份状态。`handle` 捕获所有异常，返回 `success=False` 的 `AgentResponse`，不向上抛。按代码推导，`_run_single_agent` 在 `_invoke` 后直接读 `result_state["messages"][-1]`；如果 `with_retry` 的降级结果没有 `messages`（例如 resume/interview 的降级 dict），这里会 `KeyError`，随后被 `handle` 捕获成通用失败响应，降级文案反而丢失。

**展开推导。**

1. `handle` 先看 `request.pipeline_mode`；False → `_run_single_agent`，True → `_run_pipeline`；最外层 `try/except` 把任何异常转成 `AgentResponse(success=False, content="系统处理请求时遇到问题...")`。
2. `_run_single_agent` 懒加载图（`_get_agent_graph`），构造 `initial_state`：`messages` + `student_id/tenant_id/session_id` + `**request.context`；`config` 里放 `thread_id` 和 Langfuse metadata。
3. `_invoke` 被 `@with_retry(agent_type=...)` 包裹；成功后从 `result_state["messages"][-1]` 取最后一条消息的文本，`structured_output` 和 `fallback_used` 从 state 取。
4. `_run_pipeline` 取 `context["pipeline_key"]`（默认 `job_preparation`），按 `[RESUME, INTERVIEW]` 顺序构造 `step_request`，`session_id` 加 `_step{idx}`，`pipeline_mode=False` 防止递归。
5. 每一步调用 `_run_single_agent`；失败 → `break`；成功且有 `structured` → 把 `{agent_type}_result` 注入 `current_context`。简历步骤额外注入 `review_id`，并检查 `weighted_score < 60` → `break`。
6. `_aggregate_pipeline` 遍历 steps：任一步成功 → `any_success=True`；把所有成功步骤的 `content` 用 `\n\n---\n\n` 拼接；`structured` 是 `step_1/step_2...` 的明细；`fallback_used` 是各步的 `any`。

| 场景 | 面试步骤 | 最终 success | structured |
|---|---|---|---|
| 简历 80 分，面试成功 | 执行 | True | step_1 + step_2 |
| 简历 50 分 | 不执行 | True（简历成功） | 只有 step_1 |
| 简历步骤失败 | 不执行 | False（如果没别的成功） | 可能为空 |
| 面试步骤失败 | 执行但失败 | True（简历成功） | step_1 + step_2（success=False） |

**递进追问。**

**追问 1 · 为什么 Pipeline 失败不直接抛给 API？** 因为编排层希望“部分成功”也能返回：简历审完了、面试失败了，用户至少能看到简历结果。`handle` 统一转成 `AgentResponse`，API 层不用处理多种异常类型。代价是调用方必须看 `steps`/`structured` 里的每步 `success`，不能只看顶层 `success`。

**追问 2 · 降级结果的字段契约哪里不一致？** `with_retry` 的 `_qa_fallback` 返回 `messages + [AIMessage]`，`_run_single_agent` 能读；`_resume_fallback`/`_interview_fallback` 只返回 `content` + `fallback_used` + `structured_output`，没有 `messages`；`_exam_*_fallback` 返回 `**state`，`messages` 里可能只有用户消息。于是 `_run_single_agent` 要么 `KeyError`，要么把用户问题当回答。修复思路是统一降级返回结构，或在 `_run_single_agent` 里优先读 `content`、再回退到 `messages`。

**常见误答。** “Pipeline 里简历 50 分，整体一定失败。” 不会，简历步骤本身成功，`any_success=True`；只是面试被跳过。另一个误答是“`handle` 会把异常抛给 FastAPI”，实际上它全部捕获并转成失败响应。

---

## Q6 QA 图怎么按 Query 类型和置信度分流？

**面试官问法。** 看 `backend/agents/qa/graph.py`。用户问“什么是 Spring IOC”，`enable_web_search=True`。如果 `classify_query` 返回 `GENERAL`，走哪条路？如果返回 `PRECISE`，检索置信度 0.8 / 0.6 分别走哪条？如果返回 `VAGUE` 或 `BROAD`，先经过什么节点？`web_search` 节点被两条路径共用，它怎么知道搜索完去哪？

**口述答案。** `GENERAL + web=True` → `web_search` → `generate_general`；`GENERAL + web=False` → `generate_general`；`PRECISE` → `retrieve`，置信度 ≥0.75 → `generate_rag`，<0.75 且 web=True → `web_search` → `generate_direct`，<0.75 且 web=False → `generate_direct` → `enqueue_pending` → `save_memory`；`VAGUE` → `hyde_generate` → `retrieve`；`BROAD` → `multi_query_rewrite` → `retrieve`。`web_search` 出口用 `_route_after_web_search` 看 `query_type`：`GENERAL` 去 `generate_general`，否则去 `generate_direct`。

**展开推导。**

1. `classify_query_node` 先用规则识别问候/时间/通用问题，再用课程关键词快速判专业，最后才用 MiniLM 二分类；返回 `query_type`（GENERAL/PRECISE/VAGUE/BROAD）。
2. `_route_by_query_type` 在 `GENERAL` 且 `enable_web_search` 为真时返回 `GENERAL_WEB`，否则原样返回 query_type。`path_map` 把它映射到对应节点。
3. `retrieve_node` 的 `is_high_confidence = confidence >= 0.75`；`_route_by_confidence` 决定 `high/low_web/low_direct`。
4. `web_search` 是共享节点；`_route_after_web_search` 用 `state["query_type"] == "GENERAL"` 区分“通用问题先联网”还是“低置信度补充”。
5. `generate_direct` 固定接 `enqueue_pending`，再 `save_memory`；`generate_rag`/`generate_general` 直接接 `save_memory`。低置信度问题会被记录，方便后续补知识库。

| query_type | web 开关 | 路径 |
|---|---|---|
| GENERAL | True | web_search → generate_general |
| GENERAL | False | generate_general |
| PRECISE | 任意，confidence≥0.75 | retrieve → generate_rag |
| PRECISE | True，confidence<0.75 | retrieve → web_search → generate_direct |
| PRECISE | False，confidence<0.75 | retrieve → generate_direct → enqueue_pending |
| VAGUE | 任意 | hyde_generate → retrieve → … |
| BROAD | 任意 | multi_query_rewrite → retrieve → … |

**递进追问。**

**追问 1 · 置信度高但用户勾了联网，会联网吗？** 不会。`_route_by_confidence` 先看 `is_high_confidence`，为真直接 `high`；`enable_web_search` 只影响低置信度和 GENERAL 分支。这是“知识库够好就不浪费联网”的设计。

**追问 2 · 低置信度 + 联网，但 web_search 返回空，会怎样？** `web_search_node` 捕获异常并返回 `{"web_search_results": []}`；`generate_direct` 仍然执行，只是没有网络上下文，会在回答末尾加“⚠️ 知识库未命中”的提示（具体文案看 Prompt）。流程不会因为搜索为空而中断。

**常见误答。** “只要 `enable_web_search=True` 就一定联网。” 不对，高置信度 PRECISE 和部分路径不会走 `web_search`。

---

## Q7 QueryClassifier 的 0.85 阈值怎么用？

**面试官问法。** 看 `backend/core/query_classifier.py` 的 `classify`。如果模型输出 `P(general)=0.84`，返回什么 label、什么 confidence？如果 `P(general)=0.86` 呢？为什么 general 侧阈值定在 0.85？规则层和 MiniLM 谁先执行？如果 pipeline 结果里没有 `general` 这个 label，会发生什么？

**口述答案。** `P(general)=0.84 < 0.85` → `("specialized", 0.16)`；`0.86 ≥ 0.85` → `("general", 0.86)`。阈值偏高是因为“专业问题被误判成 general”的代价更高：LLM 会用自身知识回答，可能与课程内容矛盾；宁可多走一次 RAG，也不要漏掉课程相关问题。规则层先于 MiniLM：问候/时间/通用问题走规则，课程/项目关键词走快速专业通道，剩下的才进 MiniLM。如果结果里没有 `general`，`general_score` 为 `None`，`None >= 0.85` 会抛 `TypeError`，这是当前代码的隐含假设。

**展开推导。**

1. `classify` 调 `self._pipeline(text)[0]`，拿到 `[{"label": ..., "score": ...}]`；遍历找 `label == "general"` 的分数。
2. 如果 `general_score >= 0.85` → general，confidence 就是 `P(general)`；否则 specialized，confidence 是 `1 - P(general)`。所以 specialized 的 confidence 不是 P(specialized) 直接读出来的，而是补数。
3. `classify_query_node` 的顺序是：规则 general → 关键词 specialized → MiniLM；MiniLM 只处理前两层没命中的 query。
4. MiniLM 推理放在 `run_in_executor`，避免 CPU 推理阻塞事件循环；`top_k=None` 让 pipeline 返回所有标签分数。
5. 阈值 0.85 是业务取舍，不是模型校准结果；它可以通过验证集/混淆矩阵调整。

| P(general) | label | confidence |
|---|---|---|
| 0.86 | general | 0.86 |
| 0.84 | specialized | 0.16 |
| 0.50 | specialized | 0.50 |
| 缺失 | 代码会 `TypeError` | — |

**递进追问。**

**追问 1 · 为什么 confidence 对 specialized 是 `1 - P(general)`？** 因为二分类下两个概率互补；这样返回的 confidence 始终是“当前 label 的概率”。如果模型输出没归一化，这个补数就不成立，所以训练/推理要保证 softmax 输出。

**追问 2 · 规则层会不会抢掉 MiniLM 的判断？** 会，规则优先是刻意的：问候/时间这类明显 general 不需要模型；课程/项目关键词明显 specialized，也不值得再推理。代价是规则写得不全时，边界样本仍要靠 MiniLM。

**常见误答。** “阈值 0.85 是模型准确率。” 不是，它是一条业务决策线；模型准确率要看验证集指标，阈值是人为选的偏保守值。

---

## Q8 RAG 两阶段检索：Milvus 分数能当置信度吗？

**面试官问法。** 看 `backend/core/knowledge_base.py` 的 `_hybrid_search` 和 `backend/core/reranker.py` 的 `rerank_with_confidence`。Milvus 返回的 `score` 是 `WeightedRanker(0.7, 0.3)` 的融合分数；精排返回 Top-1 的 BGE 分数。假设 Milvus 融合分 0.9、精排 Top-1 只有 0.4，`retrieve_node` 的 `is_high_confidence` 是什么？Milvus 返回空、Milvus 抛异常、reranker 抛异常分别会怎样？为什么要两阶段，不直接用 Milvus 分数？

**口述答案。** `is_high_confidence` 只看精排 Top-1 是否 ≥0.75；0.4 → False，走低置信度分支。Milvus 融合分 0.9 只是“召回排序信号”，不是概率。Milvus 返回空 → `retrieve` 返回 `([], 0.0)`，低置信度；Milvus 抛异常 → `_hybrid_search` 捕获并返回 `[]`，同样低置信度；reranker 抛异常 → `retrieve` 没有捕获，异常向上冒泡，可能触发 `with_retry`。两阶段是因为向量/关键词召回追求“别漏”，CrossEncoder 精排追求“排序准”；Milvus 的融合分不能直接解释为相关性概率。

**展开推导。**

1. `BGEMEmbedder.encode_query` 一次输出 dense（1024 维）和 sparse（token→weight）两种向量。
2. `_hybrid_search` 构造两个 `AnnSearchRequest`：dense 用 `COSINE`、`ef=64`；sparse 用 `IP`；`WeightedRanker(0.7, 0.3)` 在服务端融合，取 `top_k=10`。
3. `retrieve()` 把候选交给 `BGEReranker.rerank_with_confidence`：CrossEncoder 对 `(query, doc[:1200])` 打分，按分数降序取 Top-3；`confidence = top_results[0].score`。
4. `retrieve_node` 把 `RankedDocument` 转 dict，`confidence` 取 Top-1，`is_high_confidence = confidence >= 0.75`。
5. 过滤条件：`_build_filter(tenant_id, course_id)` 拼 `tenant_id == "..."`，有 course_id 再加 `and course_id == "..."`；空结果/异常都收敛到低置信度（异常只在 Milvus 层被捕获）。

| 场景 | 返回 | is_high_confidence |
|---|---|---|
| Milvus 0.9，精排 0.4 | Top-3，confidence 0.4 | False |
| Milvus 空 | `[], 0.0` | False |
| Milvus 抛异常 | `[], 0.0`（被捕获） | False |
| 精排抛异常 | 异常向上冒泡 | 由重试/降级处理 |

**递进追问。**

**追问 1 · 为什么 dense 权重 0.7、sparse 0.3？** 这是语义 vs 关键词的取舍：课程问答里语义匹配更重要，但专有名词/代码符号需要 sparse 精确匹配。权重可以通过评测集调；调之前要先有“召回率/精排 Top-1 准确率”的指标。

**追问 2 · `course_id` 过滤会不会把结果过滤没？** 会。如果租户/课程不匹配，Milvus 返回空，`retrieve` 返回 0 置信度；QA 会走低置信度直答/联网，而不是报错。多租户隔离靠这个硬过滤，不能只靠 Prompt。

**常见误答。** “Milvus 的 score 就是相关性概率，可以直接和 0.75 比。” 不对，融合分是排序信号；真正的置信度来自精排 Top-1。

---

## Q9 三层兜底到底重试几次？

**面试官问法。** 看 `backend/core/retry.py`。`MAX_RETRIES=2`、`RETRY_DELAYS=[1.0, 3.0]`、`TIMEOUT_PER_ATTEMPT=30`。一次调用最多尝试几次？`InvalidInputError` 会重试吗？`RETRYABLE_ERRORS` 定义了，但 `except` 真的只捕获它吗？如果 `graph.ainvoke` 在 30 秒时超时，`wait_for` 对内部协程做了什么？重试时同一个 `thread_id` 会不会读到上一次的半成品？降级失败后返回什么？

**口述答案。** 最多 3 次尝试（首次 + 2 次重试），间隔 1 秒、3 秒，每次 30 秒超时。`InvalidInputError`/`AuthenticationError` 属于不可重试，立即抛出。`RETRYABLE_ERRORS` 虽然定义了，但实际 `except` 是 `except Exception`，所以除了明确列出的不可重试异常，其他异常（包括 `KeyError`、`ValueError`）都会被重试。`asyncio.wait_for` 超时会取消内部协程；LangGraph 可能在节点中途被取消，checkpoint 里可能留下部分状态，重试再用同一个 `thread_id` 要小心重复副作用。降级失败后返回 `_system_fallback_response` 的 dict，保证用户有响应。

**展开推导。**

1. `for attempt in range(MAX_RETRIES + 1)`：0、1、2 三次。
2. `asyncio.wait_for(func(...), timeout=30)`：超时抛 `TimeoutError`，并取消 `func` 的协程。
3. `except NON_RETRYABLE_ERRORS` 先命中 `InvalidInputError`/`AuthenticationError`，直接 `raise`；其余 `except Exception` 记录 `last_error`，未到上限就 `sleep(RETRY_DELAYS[attempt])` 后重试。
4. 三次都失败 → `AgentFallbackHandler.handle` 按 `agent_type` 选降级：`qa` 直接 LLM、`exam_code`/`exam_subjective` 标记教师复核、`resume` 返回提示、`interview` 返回基础反馈。没有对应 handler → 抛原异常。
5. 降级也失败 → `_system_fallback_response` 返回 `{"messages": [], "content": ..., "fallback_used": True, "system_fallback": True}`。
6. 注意 `RETRYABLE_ERRORS` 没有被 `except` 使用；代码的意图是“只重试可重试异常”，实际行为是“除不可重试外都重试”。

| 异常 | 是否重试 | 结果 |
|---|---|---|
| `LLMAPIError`/`MilvusConnectionError`/`TimeoutError` | 是 | 最多 3 次 |
| `InvalidInputError`/`AuthenticationError` | 否 | 立即抛出 |
| `KeyError`/`ValueError`（非上述） | 是（当前代码） | 可能浪费重试 |
| 三次都失败 | — | 进入降级/系统兜底 |

**递进追问。**

**追问 1 · 超时重试对图状态安全吗？** 不一定。`wait_for` 取消的是协程，节点可能已经写入数据库或 checkpoint；重试会从同一个 `thread_id` 再跑一遍，可能重复插入、重复扣减。对写操作要幂等（唯一键/事务/状态机），或者把超时放在节点内部、让节点自己决定是否继续。

**追问 2 · 为什么 QA 降级能返回消息，而 resume 降级不能？** `_qa_fallback` 返回 `messages + [AIMessage]`，符合 `_run_single_agent` 的读取契约；`_resume_fallback`/`_interview_fallback` 只返回 `content`，`_run_single_agent` 读 `result_state["messages"][-1]` 会 `KeyError`，最终被 `handle` 转成通用失败。这是降级返回结构不统一导致的，不是重试本身的问题。

**常见误答。** “`MAX_RETRIES=2` 就是总共 2 次。” 不是，首次 + 2 次重试 = 3 次。另一个误答是“只有 `RETRYABLE_ERRORS` 会重试”，实际 `except Exception` 范围更大。

---

## Q10 Checkpointer 为什么要按 Agent 隔离？

**面试官问法。** 看 `backend/core/memory.py`。`get_memory_saver("qa")` 和 `get_memory_saver("exam")` 是同一个对象吗？`LANGGRAPH_CHECKPOINT_URL` 为空或初始化失败时，历史存到哪里？`build_thread_id` 的格式是什么？`trim_messages_to_window` 保留什么？`should_trigger_summary` 什么时候为真？如果 `get_memory_saver` 在 `init_checkpoint_pool` 之前被调用，会怎样？

**口述答案。** 不同 Agent 返回不同的 saver，不能共用；因为各 Agent 的 State schema 不同，共用会在 msgpack 序列化时字段冲突。配置了 `LANGGRAPH_CHECKPOINT_URL` 且池初始化成功 → `AsyncPostgresSaver`；否则 → `MemorySaver`，进程重启历史丢失。`thread_id` 是 `student_{student_id}_session_{session_id}`。窗口裁剪保留所有 `SystemMessage` + 最近 `window_size * 2` 条对话；摘要触发是对话消息数 ≥ `threshold * 2`。如果 saver 在池初始化前创建，它会缓存成 `MemorySaver`，后续池初始化不会替换，历史仍然不持久。

**展开推导。**

1. `_checkpoint_savers` 是 `agent_type -> saver` 的字典；`get_memory_saver` 首次为某 Agent 创建 saver 并缓存，之后复用。
2. `init_checkpoint_pool` 在 lifespan 里调用：没有 URL → 直接返回，`_checkpoint_pool=None`；有 URL → 创建 `AsyncConnectionPool`，`AsyncPostgresSaver.setup()` 建表；失败 → 置 `None`，降级。
3. `get_memory_saver` 看 `_checkpoint_pool` 是否为 `None`：不是 → `AsyncPostgresSaver(pool)`；是 → `MemorySaver()`。
4. `build_thread_id` 把学员和会话拼起来；同一学员不同 session 不共享历史，同一 session 跨请求共享。
5. `trim_messages_to_window` 把 `SystemMessage` 单独留下，其余取最后 `window_size*2` 条；`should_trigger_summary` 数 `HumanMessage`/`AIMessage`，达到 `threshold*2` 触发压缩。
6. `cleanup_old_checkpoints` 按 `checkpoints.metadata->>'created_at'` 找超期 thread，删除 `checkpoint_writes`/`checkpoint_blobs`/`checkpoints` 三张表；每 24 小时跑一次，保留 15 天。

| 条件 | saver | 历史 |
|---|---|---|
| 无 URL | MemorySaver | 进程内，重启丢 |
| URL + 池成功 | AsyncPostgresSaver | PostgreSQL，跨重启 |
| URL + 池失败 | MemorySaver | 进程内，重启丢 |
| saver 先于池创建 | MemorySaver（缓存） | 后续池初始化也不替换 |

**递进追问。**

**追问 1 · 不同 Agent 用同一个 `thread_id` 会串台吗？** 如果用同一个 saver，会；当前代码按 Agent 分 saver，所以 QA 和 Exam 即使 thread_id 相同也互不影响。但同一个 Agent 内，同一 `student_id + session_id` 会共享历史，这是设计目标。

**追问 2 · MemorySaver 适合生产吗？** 不适合多副本/重启场景；它只适合开发、单进程、可丢历史的场景。生产应配置 `LANGGRAPH_CHECKPOINT_URL`，并定期清理过期 checkpoint，避免三张表无限增长。

**常见误答。** “一个全局 checkpointer 就够了。” 不同 Agent 的 State schema 不同，共用会导致序列化冲突；当前代码按 Agent 隔离是必要的。

---

## Q11 QA 的 SSE 为什么只推三个节点的 token？

**面试官问法。** 看 `backend/api/v1/qa.py` 的 `chat_stream`。`_GENERATE_NODES` 只有 `generate_rag`、`generate_direct`、`generate_general`；`classify_query` 里也会调用 LLM 做策略判断，HyDE/Multi-Query 也会调 LLM。为什么这些节点的 token 不推给前端？`meta` 事件什么时候推？如果流中异常，`meta`/`done` 还会推吗？`generate_rag` 里 `messages[:-1]` 是干什么的？每次 `/qa/chat` 都 `build_qa_graph()`，会不会丢记忆？

**口述答案。** 只有“最终答案生成”节点的 token 该给用户看；分类、HyDE、Multi-Query 是内部中间步骤，token 推出去会泄露内部推理、干扰前端打字机效果。`meta` 在 `async for` 正常结束后一次性推，包含 `answer_mode/confidence/sources`；异常时推 `error` 并 `return`，不再推 `meta`/`done`。`messages[:-1]` 去掉最后一条当前 `HumanMessage`，因为它已经填进 RAG Prompt 的 `{query}`，再放进历史窗口会重复。`/qa/chat` 每次 `build_qa_graph()` 会新建图对象，但 `get_memory_saver("qa")` 返回同一个 checkpointer，所以记忆不丢；只是多了一次建图开销，统一入口则复用 Orchestrator 缓存的图。

**展开推导。**

1. `graph.astream_events(initial_state, config, version="v2")` 逐事件产出；`event["event"]` 是事件类型，`metadata.langgraph_node` 是节点名。
2. `on_chain_start` 且节点在 `_PROGRESS_LABELS` → 推 `progress`；`on_chat_model_stream` 且节点在 `_GENERATE_NODES` → 推 `token`；`on_chain_end` 且节点在 `_GENERATE_NODES` → 收集 `answer_mode/sources/confidence`。
3. 流结束 → 推 `meta` → 推 `done`；异常 → 推 `error` → `return`。
4. `generate_rag_node` 里 `messages[:-1]` 去掉当前问题，`trim_messages_to_window` 再裁到最近 10 轮；SystemMessage 单独加，避免历史里的 SystemMessage 重复。
5. `/qa/chat` 每次 `build_qa_graph()`，`build_qa_graph` 里 `get_memory_saver("qa")` 是单例；图对象新建不会清空 checkpointer。

| 事件 | 触发 | 内容 |
|---|---|---|
| `progress` | 节点开始且在进度表 | `stage` 文案 |
| `token` | 生成节点的 LLM 流 | `content` 增量 |
| `meta` | 正常结束 | `answer_mode/confidence/sources` |
| `done` | 正常结束 | 结束标记 |
| `error` | 异常 | 错误提示，之后不再 meta/done |

**递进追问。**

**追问 1 · 如果 `on_chain_end` 的 `output` 没有 `structured_output`，`confidence` 是多少？** 初始值是 0.0；只有 `output["structured_output"]["confidence"]` 存在才覆盖。`generate_direct`/`generate_general` 如果没有写这个字段，前端会看到 0.0，这不代表检索失败，只是没有可用的置信度。

**追问 2 · 客户端中途断开，`meta`/`done` 会怎样？** 生成器被取消，`async for` 退出，后面的 `yield` 不会执行；已经推送的 token 仍在客户端。服务端应在 `finally`/持久化里标记“部分完成”，不要把半截回答当完整。

**常见误答。** “SSE 会把所有 LLM token 都推给前端。” 不会，只推三个生成节点；分类/HyDE/Multi-Query 的 token 被过滤。另一个误答是“每次 `build_qa_graph` 都会丢记忆”，图对象和 checkpointer 是两回事。

---

## Q12 统一入口的五类零 Token 拦截

**面试官问法。** 看 `backend/api/v1/unified_chat.py` 的 `_pre_filter`。输入“你好”“你好，帮我改简历”“谢谢，再见”分别会怎样？五类拦截是“包含关键词”还是“整句精确匹配”？如果没有命中，`_llm_route` 返回非法 label 会怎样？路由到 `exam/resume/interview` 时，统一入口会直接执行 Agent 吗？`routing_decision.confidence` 是模型真实置信度吗？

**口述答案。** “你好”整句匹配 HELLO，直接回模板，零 Token；“你好，帮我改简历”整句不等于任何关键词，不会命中，走 LLM 路由；“谢谢，再见”也不是单一关键词，走 LLM 路由。五类社交/元场景是“去尾部标点后整句精确匹配”，身份/功能询问用正则。`_llm_route` 解析失败、非法 label 或调用异常都降级为 `qa`。路由到 exam/resume/interview 只推 `guidance` 引导卡片（带 `action_url`），不在统一入口直接执行；`multi_agent` 推 `pipeline_plan`。`confidence` 固定 0.85，是给前端展示的占位值，不是模型输出。

**展开推导。**

1. `_pre_filter` 先 `strip`，再 `lower` 并去掉尾部标点；然后按 HELLO/THANKS/BYE 做 `in frozenset` 整句匹配；IDENTITY/CAPABILITY 用正则 `search`。
2. 命中 → `token` 模板 + `done`，直接 `return`，不调 LLM。
3. 未命中 → `_llm_route` 用 `intent` 模型输出 JSON `{"label","reason"}`；label 必须在 `_VALID_LABELS` 里，否则降级 `qa`；异常也降级 `qa`。
4. `_LABEL_TO_AGENT` 把 label 映射到 `AgentType`（multi_agent/clarify 用 QA 占位）；`_LABEL_TO_MODE` 映射到 SINGLE/PIPELINE/CLARIFY。
5. 推 `routing_decision`；然后按 label 分发：qa → `_stream_qa_agent`；exam/resume/interview → `guidance`；multi_agent → `pipeline_plan`；clarify → 追问；最后 `done`。

| 输入 | 是否拦截 | 路径 |
|---|---|---|
| “你好” | 是 | 模板 token → done |
| “你好，帮我改简历” | 否 | LLM 路由 → 可能 guidance |
| “谢谢，再见” | 否 | LLM 路由 |
| 非法 label | 否 | 降级 qa |
| exam/resume/interview | 否 | guidance 卡片，不执行 |

**递进追问。**

**追问 1 · 为什么用整句精确匹配，而不是 `in`？** 为了避免“你好，帮我改简历”被误判成纯问候，丢掉真实业务意图。代价是“你好呀”“谢谢老师”这类带后缀的社交语会走 LLM；如果想覆盖，需要更细的意图识别，而不是简单放宽 `in`。

**追问 2 · `pipeline_plan` 会真的执行简历+面试吗？** 不会。这个事件只是给前端展示两步计划，真正的 Pipeline 执行在 Orchestrator 的 `pipeline_mode=True` 路径，由对应业务接口触发。统一入口目前对 multi_agent 只做引导。

**常见误答。** “包含‘你好’就会被拦截。” 不是，整句匹配；“你好，帮我改简历”会走路由。另一个误答是“routing_decision 的 0.85 是模型置信度”，它是固定占位值。

---

## Q13 试卷批改的 interrupt 怎么恢复？

**面试官问法。** 看 `backend/agents/exam/graph.py` 和 `nodes.py` 的 `teacher_review_node` / `apply_teacher_decision_node` / `publish_results_node`。`interrupt(display_data)` 做了什么？教师 `approve` 和 `modify` 分别怎么影响 `final_score`？如果 `modifications` 里的 `question_id` 不在预批改结果里，会怎样？重复发布会不会产生重复记录？如果教师一直不确认，图和数据分别是什么状态？

**口述答案。** `interrupt` 把 `display_data` 暴露给外部，并把图冻结、State 存入 checkpoint；教师通过 `Command(resume=decision)` 恢复，`interrupt()` 的返回值就是 `decision`。`approve` 时 `final_score` 等于 AI 分数；`modify` 时按 `question_id` 找到题目，写 `teacher_score`、`final_score`、`teacher_comment`、`reviewed_by`；找不到的 `question_id` 被忽略，不报错。`publish_results` 对每个 `question_id` 先 `DELETE` 再 `INSERT`，重复发布不会产生重复记录。教师不确认时，图停在 `teacher_review`，提交状态是 `pending_review`（`notify_teacher` 已写），学生看不到最终成绩。

**展开推导。**

1. `notify_teacher_node` 把 `exam_submissions.status` 更新为 `pending_review`。
2. `teacher_review_node` 构造 `display_data`（提交 ID、预批改总结、薄弱点），调用 `interrupt(display_data)`；LangGraph 需要 checkpointer 才能暂停/恢复，exam 图用 `get_memory_saver("exam")`。
3. 教师确认接口用 `Command(resume=decision)` 恢复图；`teacher_review_node` 返回 `{"teacher_decision": decision}`。
4. `apply_teacher_decision_node` 取 `pre_review_summary.by_question`，先给每题 `final_score = score`；`modify` 时用 `id_to_idx` 按 `question_id` 覆盖；`approve` 或未知 action 不改，等价于接受 AI 分数。
5. `publish_results_node` 在 `session.begin()` 事务里逐题 `DELETE` + `INSERT` `exam_reviews`，再更新 `exam_submissions` 为 `published` 并写 `weak_points`；异常回滚。

| 教师动作 | final_score | 额外字段 |
|---|---|---|
| `approve` | AI 分数 | 不变 |
| `modify` 且命中 | 教师新分 | teacher_score/teacher_comment/reviewed_by |
| `modify` 但 qid 不存在 | AI 分数 | 忽略该条 |
| 未知 action | AI 分数 | 等价 approve |

**递进追问。**

**追问 1 · 如果 checkpoint 用的是 MemorySaver，服务重启后还能恢复吗？** 不能。MemorySaver 只存在进程内；重启后 `thread_id` 对应的状态丢失，教师的 `Command(resume=...)` 找不到暂停点。生产要配置 `LANGGRAPH_CHECKPOINT_URL`，用 `AsyncPostgresSaver` 持久化。

**追问 2 · 重复发布为什么不会重复？** 因为 `publish_results` 对每个 `(submission_id, question_id)` 先删除再插入；即使教师点两次发布，第二次也是删掉第一次的记录再写一遍。整个循环在一个事务里，失败会回滚。

**常见误答。** “`interrupt` 会立即返回教师的 decision。” 不会，它先暂停，等外部 `Command(resume=...)` 才恢复。另一个误答是“重复发布会插入重复行”，代码是先删后插。

---

## Q14 简历六维度并行，一个维度失败会怎样？

**面试官问法。** 看 `backend/agents/resume/nodes.py` 的 `run_six_dimensions_node`。六个维度用 `asyncio.gather` 并行，每个维度最多尝试 2 次；如果某个维度两次都失败，会抛异常吗？它的分数是多少？加权总分怎么算？如果六个维度全失败，总分是多少？简历图为什么没有 checkpointer？如果这个简历分数进入 Orchestrator 的 `job_preparation` Pipeline，会发生什么？

**口述答案。** 不会抛；每个维度内部捕获异常，第二次失败返回 `_empty_dimension_score`，给中性 50 分（并带降级标记）。加权总分是 `Σ(score × weight)`，六维权重和为 1；全失败时总分 50。简历图没有 checkpointer，因为它是八节点线性的一次性任务，不需要断点恢复。50 分进入 Pipeline 后低于 60 分阈值，面试步骤会被跳过；但简历步骤本身成功，Pipeline 顶层 `success` 仍可能是 True。

**展开推导。**

1. `SIX_DIMENSIONS` 六个维度权重：项目深度 0.30、技术匹配 0.25、表达 0.15、结构 0.15、量化 0.10、真实性 0.05，和为 1.00。
2. `review_one_dimension` 取对应 Prompt；找不到 Prompt → `_empty_dimension_score`；否则 `get_structured_llm("resume", DimensionScore)` 调 LLM，最多 2 次；`result is None` 也当失败；第二次失败 → 50 分。
3. `tasks = [review_one_dimension(dim) ...]`，`asyncio.gather(*tasks)` 等六个都完成；因为每个 task 内部捕获了普通异常，gather 看到的是正常 dict，不会因单维失败而整体失败。
4. `weighted_score = sum(d["score"] * d["weight"])`，`round(..., 2)`。
5. `diagnose_issues_node` 再做一次结构化诊断；失败时用各维度 `issues` 拼一个 medium 列表；`generate_summary` 生成整体评价；`save_results` 落库。
6. 简历图 `builder.compile()` 不传 checkpointer；如果进程中途崩溃，这次审查不会从断点恢复，只能重新上传。

| 场景 | 单维分数 | 加权总分 |
|---|---|---|
| 六维正常 | 各自 0-100 | 加权和 |
| 一维两次失败 | 50 | 其他维正常 + 50×weight |
| 六维全失败 | 全 50 | 50 |
| 缺 Prompt | 50 | 同上 |

**递进追问。**

**追问 1 · 为什么单维失败不直接让整份简历失败？** 简历审查是“多维度评估”，一个维度失败不应该让用户拿不到其他五个维度的结果；中性 50 + 降级标记比整体 500 更有用。代价是总分可能被中性分拉平，报告要明确标注哪些维度是降级的。

**追问 2 · 如果 `asyncio.gather` 被取消，单维的 `except` 能接住吗？** 不能。`CancelledError` 在现代 Python 里是 `BaseException`，`except Exception` 不捕获；取消会向上传播。这是有意/无意的边界：普通 LLM 失败被降级，任务取消则应停止。

**常见误答。** “一个维度失败会让整份简历图失败。” 不会，单维内部已经降级为 50；只有取消/`BaseException` 才会整体中断。

---

## Q15 模拟面试什么时候强制结束？

**面试官问法。** 看 `backend/agents/interview/nodes.py` 的 `check_stage_node` 和 `_respond_tech_base` / `_respond_project`。`max_turns=40` 时，`total_turn_count=38` 会发生什么？用户说“结束面试”呢？CLOSING 阶段满 2 轮呢？技术环节回答 `WEAK` 会追问吗？项目环节回答 `ADEQUATE` 会追问吗？每题最多追问几次？报告生成连续失败 3 次会怎样？

**口述答案。** `total_turns >= max_turns - 2`（38）或命中“结束面试/不想继续/面试结束/结束吧/到此为止” → 直接 `FINISHED`，走报告路径。CLOSING 满 2 轮 → `FINISHED`。技术环节只有 `EXCELLENT` 才追问；`WEAK`/`NO_ANSWER`/`ADEQUATE` 都换下一题。项目环节 `EXCELLENT` 或 `ADEQUATE` 都可追问，`WEAK`/`NO_ANSWER` 换项目。每题最多追问 2 次（`MAX_FOLLOWUP_PER_QUESTION`）。报告连续 3 次失败 → 硬编码保守报告，综合分 60。

**展开推导。**

1. `check_stage_node` 先看是否已经 `FINISHED`；是则返回空 dict，让条件边去报告。
2. 强制结束：`total_turns >= max_turns - 2` 或最后一条学员消息包含结束关键词 → `FINISHED`。
3. CLOSING：`stage_turns >= STAGE_MIN_TURNS[closing]`（2）→ `FINISHED`；否则继续。
4. 常规推进：`stage_turns >= stage_max` 强制推进；`stage_turns >= stage_min` 且内容条件满足才推进。TECH_BASE 的内容条件是 `asked_count >= min(8, len(bank))`；PROJECT 是项目全覆盖或无项目。
5. `_respond_tech_base`：`should_followup = current_q and followup_count < 2 and quality == EXCELLENT`；否则出下一题；题库空 → 提示进入项目环节。
6. `_respond_project`：`should_followup = current_q and followup_count < 2 and quality in (EXCELLENT, ADEQUATE)`；否则切下一个项目；项目全覆盖 → 综合题。
7. `generate_report_node` 最多 3 次结构化调用；全失败 → 硬编码 `overall_score=60` 的报告；`save_report` 写库失败只回滚+记日志，不阻断。

| 条件 | 结果 |
|---|---|
| total_turns ≥ 38（max=40） | FINISHED |
| 命中结束关键词 | FINISHED |
| CLOSING ≥ 2 轮 | FINISHED |
| TECH_BASE 回答 WEAK | 不追问，换题 |
| PROJECT 回答 ADEQUATE | 可追问 |
| followup_count = 2 | 换题/换项目 |
| 报告 3 次失败 | 保守报告 60 分 |

**递进追问。**

**追问 1 · 为什么技术环节只对 EXCELLENT 追问？** 技术追问通常更深，回答一般/较弱时继续追问容易让学员更答不上来，体验差；项目环节的追问门槛更低，因为项目经历可以展开讲。这个策略是产品取舍，不是通用规则。

**追问 2 · `max_turns=40` 时为什么是 38 就结束，不是 40？** `check_stage` 在 `evaluate_answer` 之前运行，`total_turn_count` 是上一轮累计值；留 2 轮缓冲，避免在最后一轮刚开始就切断，给报告生成留出余量。阈值是 `max_turns - 2`，不是精确等于 max。

**常见误答。** “回答 WEAK 会继续追问，直到追出答案。” 不会，技术环节只有 EXCELLENT 才追问；WEAK 直接换题。另一个误答是“max_turns=40 就一定能聊满 40 轮”，实际 38 就强制结束。

---

## Q16 MCP 工具调用怎么解析返回值？

**面试官问法。** 看 `backend/mcp_server/client.py` 的 `call_mcp_tool` 和两个 Server。`call_mcp_tool(server_url="http://localhost:8000/mcp/kb", tool_name="search_knowledge_base", ...)` 实际请求哪个 URL？为什么客户端必须带 `Accept: application/json`？FastMCP 返回的 `content` 可能是一个 `TextContent` 包住整个列表，也可能是每个 dict 一个 `TextContent`，客户端怎么兼容？`web_search` 的 Tavily 失败后会怎样？如果 MCP Server 挂了，QA 的 `web_search_node` 会怎样？

**口述答案。** 实际请求 `server_url + "/mcp"`，即 `/mcp/kb/mcp`；`FastMCP(stateless_http=True, json_response=True)` 的端点是 `/mcp`。客户端必须带 `Accept: application/json`，否则 `json_response=True` 的 Server 会返回 `-32600 Not Acceptable`。客户端遍历所有 `content` 项：如果某一项的 `text` 解析出 list，直接返回该 list；否则把每项解析结果收集成 `items`；没有 content 返回 `[]`。`web_search` 优先 Tavily，Tavily 失败/无 key 就降级 DuckDuckGo，DDG 也失败返回 `[]`。MCP Server 挂了，`call_mcp_tool` 会抛 HTTP/连接异常；QA 的 `web_search_node` 捕获后返回空列表，不阻断后续 `generate_direct`。

**展开推导。**

1. `payload` 是 JSON-RPC 2.0：`method="tools/call"`，`params.name`/`params.arguments`；`httpx.AsyncClient(timeout=..., trust_env=False)` 发 POST 到 `f"{server_url}/mcp"`。
2. `resp.raise_for_status()` 把 4xx/5xx 变成异常；`data["error"]` 存在 → `ValueError`；正常则读 `data["result"]["content"]`。
3. FastMCP 对 `list[dict]` 的序列化有两种：每个 dict 一个 TextContent，或整个 list 一个 TextContent；客户端不能只取 `content[0]`，要遍历。
4. `knowledge_base_server.search_knowledge_base` 调 `retrieve()`，返回 content/source_name/score/confidence/is_high_confidence；`web_search_server.web_search` 优先 Tavily，失败降级 DDG，最后返回 []。
5. QA 的 `web_search_node` 用 `timeout=10.0` 调 `web_search`，`except Exception` 返回空列表；`generate_direct` 仍会执行。

| 情况 | 客户端行为 |
|---|---|
| `content` 为空 | 返回 `[]` |
| 每个 dict 一个 TextContent | 解析后收集成 `items` |
| 整个 list 一个 TextContent | 直接返回 `parsed` |
| JSON-RPC `error` | 抛 `ValueError` |
| Server 4xx/5xx/超时 | 抛 HTTP/连接异常 |

**递进追问。**

**追问 1 · 为什么 `trust_env=False`？** 本地 MCP 调用不应该走系统代理；macOS/IDE 设置的代理可能不排除 localhost，导致 502。`trust_env=False` 强制直连，和 LLMFactory 的 httpx 客户端是同一思路。

**追问 2 · 知识库 MCP 和 QA 内部的 `retrieve()` 是什么关系？** `knowledge_base_server.search_knowledge_base` 内部就是调 `backend.core.reranker.retrieve()`；QA 的 `retrieve_node` 也直接调 `retrieve()`，不经过 MCP。MCP 版本是给外部 Agent/客户端复用的工具封装；两条路径共用同一套 BGE-M3 + Milvus + Reranker。

**常见误答。** “MCP 就是普通 REST，一个 `content[0]` 就够了。” 不对，FastMCP 的 `content` 可能是多条 TextContent；只取第一条会丢结果。另一个误答是“MCP Server 挂了 QA 就失败”，`web_search_node` 会静默降级为空结果。

---

## 附：面试前 10 分钟速记

- **启动**：迁移/预热失败只 warning；`/health` 是 liveness，不是 readiness。
- **配置**：`Settings()` 首次构造时校验；`get_settings` 是 lru_cache 单例；默认值默认不校验。
- **鉴权**：401/403 区分；JWT 只签名不加密；禁用/改角色不会立刻废掉旧 Token。
- **LLM**：缓存键 = 模型 + 温度 + 流式 + thinking；结构化输出关 thinking；`max_retries=0`。
- **编排**：单 Agent vs Pipeline；简历 <60 跳过面试；`_step{idx}` 隔离 checkpoint；降级返回结构不统一。
- **QA**：GENERAL/PRECISE/VAGUE/BROAD；置信度 0.75；低置信度 + 联网才搜索；`generate_direct` 记录待处理。
- **RAG**：BGE-M3 dense+sparse → Milvus Hybrid(0.7/0.3) → Reranker Top-3；置信度取精排 Top-1。
- **兜底**：3 次尝试、1s/3s、30s 超时；不可重试立即抛；`RETRYABLE_ERRORS` 实际未用于 except。
- **记忆**：按 Agent 分 saver；PG 失败降级 MemorySaver；thread_id = student+session；窗口/摘要/15 天清理。
- **SSE**：只推三个生成节点 token；meta 在结束后；异常只推 error。
- **Exam**：interrupt 暂停，Command(resume) 恢复；approve/modify；publish 先删后插。
- **Resume**：六维并行、单维失败 50、加权和、无 checkpointer。
- **Interview**：38/40 强制结束、CLOSING 2 轮、技术只追 EXCELLENT、项目可追 ADEQUATE、报告失败 60。
- **MCP**：`server_url + /mcp`、`Accept: application/json`、遍历 content、Tavily→DDG→[]。
