# backend/core/llm_factory.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/llm_factory.py`，共 286 行。它是全项目获取大模型的唯一入口：按 Agent 类型选择 chat/code 模型，缓存模型实例，统一配置 OpenAI 兼容接口、httpx 客户端、thinking 开关，并提供 `with_structured_output` 的结构化模型。

## httpx 客户端：绕代理与长超时（L20–43）

```python
_HTTP_ASYNC_CLIENT = httpx.AsyncClient(
    trust_env=False,
    timeout=httpx.Timeout(120.0, connect=15.0),
)
_HTTP_SYNC_CLIENT = httpx.Client(
    trust_env=False,
    timeout=httpx.Timeout(120.0, connect=15.0),
)
```

**`trust_env=False`。** 禁止 httpx 读取 `HTTP_PROXY`/`HTTPS_PROXY`/系统代理；国内云模型通常可直连，代理反而会造成 SSL/502。**长超时。** 总超时 120 秒、连接 15 秒，适配大模型慢响应；同步/异步各一个，分别给 `invoke`/`ainvoke` 用。

## Agent 路由与模型映射（L45–60）

```python
_AGENT_MODEL_ROUTING: dict[str, str] = {
    "qa": "chat",
    "exam_subjective": "chat",
    "exam_code": "code",
    "resume": "chat",
    "interview": "chat",
    "intent": "chat",
    "summarize": "chat",
}

_MODEL_ID_MAP: dict[str, str] = {
    "chat": get_settings().deepseek_model_chat,
    "code": get_settings().deepseek_model_coder,
}
```

**两层映射。** 第一层把业务 Agent 映射到 `chat`/`code`，第二层把 `chat`/`code` 映射到配置里的实际模型名。代码题（`exam_code`）走 code 模型，其余走 chat。未知 `agent_type` 在 `get_llm` 里直接 `ValueError`，不会发请求。

## 模型缓存 get_llm（L63–161）

```python
class LLMFactory:
    _instances: dict[str, BaseChatModel] = {}

    @classmethod
    def get_llm(cls, agent_type, temperature=0, streaming=False,
                thinking="enabled"):
        if agent_type not in _AGENT_MODEL_ROUTING:
            raise ValueError(...)

        model_key = _AGENT_MODEL_ROUTING[agent_type]
        cache_key = f"{model_key}_{temperature}_{streaming}_{thinking}"
        if cache_key not in cls._instances:
            kwargs = cls._build_model_kwargs(model_key)
            kwargs["streaming"] = streaming
            kwargs["extra_body"] = {
                "enable_thinking": thinking == "enabled"
            }
            kwargs["temperature"] = temperature
            llm = init_chat_model(**kwargs)
            cls._instances[cache_key] = llm
        return cls._instances[cache_key]
```

**缓存键。** `{model_key}_{temperature}_{streaming}_{thinking}`；四个维度任一不同都会新建实例。`thinking` 必须进键，因为同一 Agent 可能同时要开/关 thinking。

**`_build_model_kwargs`。** 设置 `model`、`model_provider="openai"`、`temperature`、`api_key`、`base_url`、`max_retries=0`、同步/异步 httpx 客户端。`max_retries=0` 是因为重试统一由 `retry.py` 管，避免模型层再重试导致次数放大。

**thinking 开关。** 当前代码用 `extra_body={"enable_thinking": thinking == "enabled"}` 适配 Qwen；代码注释保留了 DeepSeek V4 的 `{"thinking": {"type": ...}}` 写法。开 thinking 时温度可能被服务端锁定，结构化输出必须关闭 thinking。

## 结构化模型 get_structured_llm（L163–184）

```python
@classmethod
def get_structured_llm(cls, agent_type, output_schema,
                       temperature=0):
    llm = cls.get_llm(
        agent_type,
        temperature=temperature,
        thinking="disabled",
    )
    return llm.with_structured_output(
        output_schema,
        method="json_schema"
    )
```

**返回什么。** 一个绑定了 Pydantic Schema 的 `Runnable`；`ainvoke` 后直接得到 `output_schema` 实例，不是文本。底层模型可能命中 `get_llm` 缓存，但 `with_structured_output` 每次都会新建 Runnable。

**method。** 当前用 `json_schema` 适配 Qwen；注释保留了 `function_calling` 的 DeepSeek V4 适配。不同提供商支持程度不同，不能假设两者等价。

## 其他入口（L186–207）

```python
@classmethod
def get_configurable_llm(cls, temperature=0): ...
@classmethod
def clear_cache(cls): cls._instances.clear()
```

**`get_configurable_llm`。** 不读 `_AGENT_MODEL_ROUTING`，直接用配置里的 chat 模型，关闭 thinking；适合运行时动态决定模型的场景。

**`clear_cache`。** 清空模型实例缓存；lifespan 关闭时调用，测试也可用。清空后下一次 `get_llm` 会重新创建客户端。

## 面试题

### 题 1 · 缓存键为什么必须包含 thinking 和 streaming？

**面试官问法。** `get_llm("qa")` 和 `get_llm("qa", thinking="disabled")` 是同一个实例吗？`get_llm("qa", streaming=True)` 呢？`get_llm("qa", temperature=0.3)` 呢？如果缓存键只写 `agent_type`，会发生什么？

**口述答案。** 都不是同一个；缓存键是 `model_key_temperature_streaming_thinking`，四个维度任一不同就新建。只写 `agent_type` 会导致“先创建的实例赢”：先要非流式，后来要流式会拿到非流式客户端；先开 thinking，后来结构化输出要关 thinking 也会拿到开着的，导致结构化失败。

**展开推导。**

1. `model_key` 由 `_AGENT_MODEL_ROUTING[agent_type]` 得到，比如 qa→chat、exam_code→code。
2. `cache_key` 包含温度、是否流式、thinking 开关；`_instances` 以它为键。
3. `init_chat_model` 的 `streaming` 和 `extra_body` 是创建时配置，不能靠调用参数临时切换；所以必须按组合缓存。
4. 如果只按 agent_type 缓存，后一次请求会拿到前一次配置的客户端，行为和预期不符。

| 调用 | 缓存键 | 是否复用 |
|---|---|---|
| `get_llm("qa")` ×2 | `chat_0_False_enabled` | 是 |
| `get_llm("qa", temperature=0.3)` | `chat_0.3_False_enabled` | 新建 |
| `get_llm("qa", streaming=True)` | `chat_0_True_enabled` | 新建 |
| `get_llm("qa", thinking="disabled")` | `chat_0_False_disabled` | 新建 |

**递进追问。**

**追问 1 · 模型实例能共享吗？会不会串对话？** 能共享；模型对象只保存客户端配置，不保存消息。每次调用把 messages 传进去，状态在调用方/图里，不在模型对象上。

**追问 2 · 为什么 `get_structured_llm` 不缓存？** 它返回的是 Runnable 包装器，Schema 可能不同；缓存键还要加 Schema。当前每次新建，底层 `get_llm` 仍可能复用；如果创建开销大，可以按 `(agent_type, schema, temperature)` 加缓存。

**常见误答。** “同一个 agent_type 就一定是同一个模型实例。” 不对，温度/流式/thinking 都会改变缓存键。

### 题 2 · 为什么 `max_retries=0`、`trust_env=False`？

**面试官问法。** `_build_model_kwargs` 里 `max_retries=0`，但项目又有 `with_retry`；两者会不会冲突？httpx 客户端为什么 `trust_env=False`？如果本地开了代理，会发生什么？

**口述答案。** `max_retries=0` 是让模型层不重试，把重试集中到 `retry.py` 的三层兜底；否则模型层 2 次 × 外层 3 次会放大成 6 次以上，延迟和费用都不可控。`trust_env=False` 让 httpx 忽略环境/系统代理，直连模型接口；本地代理不排除 localhost/云接口时，可能导致 SSL 握手失败或 502。

**展开推导。**

1. `init_chat_model`/OpenAI 客户端有自己的重试；设 0 后，失败立即抛给 `with_retry`。
2. `with_retry` 统一做 3 次尝试、1s/3s 退避、30s 超时，再降级/系统兜底；重试策略只在一处。
3. httpx 默认 `trust_env=True`，会读 `HTTP_PROXY`/`HTTPS_PROXY`/系统代理；`False` 强制直连。
4. 如果必须走代理，应该显式配置 `proxy=`，而不是依赖环境变量。

| 配置 | 效果 |
|---|---|
| `max_retries=0` | 模型层不重试，交给外层 |
| `max_retries>0` + 外层重试 | 次数相乘，延迟放大 |
| `trust_env=True` + 系统代理 | 可能 SSL/502 |
| `trust_env=False` | 直连，忽略代理 |

**递进追问。**

**追问 1 · 如果公司网络必须走代理怎么办？** 显式给 httpx 客户端传 `proxy=`，或配置 `NO_PROXY` 排除模型域名；不要用 `trust_env=True` 碰运气。

**追问 2 · `max_retries=0` 会不会让瞬时抖动更容易失败？** 外层 `with_retry` 仍会重试；如果某些调用没走 `with_retry`（比如直接 `ainvoke`），就没有重试。要确认所有关键调用都在重试包装里。

**常见误答。** “两层都重试更稳。” 次数相乘会让尾延迟和费用失控；重试应该只有一层策略。
