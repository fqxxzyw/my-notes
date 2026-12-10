# backend/core/exceptions.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/exceptions.py`，共 77 行。它定义统一异常基类 `EduAgentBaseError` 和八个子类，给异常带上 `agent_type` 与 `details` 上下文，供 `retry.py` 区分可重试/不可重试。

## 基类与上下文字段（L6–23）

```python
class EduAgentBaseError(Exception):
    def __init__(self,
                 message: str,
                 agent_type: str = "",
                 details: dict = None):
        super().__init__(message)
        self.agent_type = agent_type
        self.details = details or {}
```

**三个信息。** `message` 给人看；`agent_type` 记录哪个 Agent 出错（qa/exam/resume/interview），方便日志过滤；`details` 是额外字典，比如超时秒数、模型名、trace id。`details or {}` 避免 None 导致后续 `.get` 报错。

**继承关系。** 所有子类都继承 `Exception`（通过基类），所以 `except Exception` 能一次捕获；`except EduAgentBaseError` 能捕获所有自定义异常。

## 八个子类（L26–57）

```python
class LLMAPIError(EduAgentBaseError):
    """大模型 API 调用失败（超时 / 限流 / 网络错误）。可重试。"""
    pass

class AgentExecutionError(EduAgentBaseError): ...
class PipelineError(EduAgentBaseError): ...
class IntentRouteError(EduAgentBaseError): ...
class MilvusConnectionError(EduAgentBaseError): ...
class FileParseError(EduAgentBaseError): ...
class InvalidInputError(EduAgentBaseError): ...
class AuthenticationError(EduAgentBaseError): ...
```

**retry.py 的分类。** `RETRYABLE_ERRORS = (LLMAPIError, MilvusConnectionError, TimeoutError, ConnectionError)`；`NON_RETRYABLE_ERRORS = (InvalidInputError, AuthenticationError)`。但 `with_retry` 的实际实现是 `except NON_RETRYABLE_ERRORS` 后 `except Exception`，所以 `RETRYABLE_ERRORS` 定义了却没有用于过滤；除了两个不可重试异常，其他异常都会被重试。

**语义。** `AgentExecutionError` 是 Agent 业务失败；`PipelineError` 是串联 Pipeline 失败；`IntentRouteError` 是意图路由失败；`FileParseError` 是 Word/PDF 解析失败。它们默认走可重试分支（因为不在 NON_RETRYABLE 里），这点需要按业务判断。

## 自测（L59–77）

```python
if __name__ == '__main__':
    try:
        raise LLMAPIError("DeepSeek 超时",
                          agent_type="qa",
                          details={"timeout": 30})
    except EduAgentBaseError as e:
        print(type(e).__name__, e, e.agent_type, e.details)

    print(issubclass(LLMAPIError, EduAgentBaseError))
```

**验证点。** 子类能被基类捕获；`agent_type`/`details` 随异常传递；`issubclass` 为 True。这个自测不依赖外部服务。

## 面试题

### 题 1 · 为什么自定义异常要带 `agent_type` 和 `details`？

**面试官问法。** 直接 `raise ValueError("LLM 超时")` 也能报错，为什么还要定义 `LLMAPIError` 并带 `agent_type`/`details`？在日志和重试里分别有什么用？如果 `details` 传 `None` 会怎样？

**口述答案。** 自定义异常能把“错误类别 + 哪个 Agent + 细节”结构化，日志可以按 `agent_type` 过滤，重试可以按类别决定是否重试，前端/监控可以按 `details` 定位（超时秒数、模型名、trace id）。`details` 传 `None` 时 `details or {}` 兜底成空字典，后续 `.get` 不会 `AttributeError`。

**展开推导。**

1. `LLMAPIError` 继承基类，`except LLMAPIError` 可以精确捕获；`except EduAgentBaseError` 可以捕获全部自定义异常。
2. `agent_type` 让 `retry.py` 的 `with_retry(agent_type=...)` 和日志有统一上下文；`details` 放结构化字段，不用解析字符串。
3. `details or {}` 是防御性写法：None/空字典都得到 `{}`。
4. 如果只抛 `ValueError`，上层无法区分“输入非法”和“网络超时”，会把不可重试错误也重试。

| 异常 | 语义 | 默认重试 |
|---|---|---|
| `LLMAPIError` | LLM 超时/限流 | 是 |
| `MilvusConnectionError` | 向量库连接 | 是 |
| `InvalidInputError` | 用户输入非法 | 否 |
| `AuthenticationError` | 认证失败 | 否 |
| `AgentExecutionError` | Agent 业务失败 | 是（当前实现） |

**递进追问。**

**追问 1 · `AgentExecutionError` 应该重试吗？** 取决于失败原因；业务逻辑错误重试通常没用，网络/临时故障才值得。当前 `except Exception` 会重试它，可能浪费次数；更细的做法是让 Agent 抛 `LLMAPIError`/`MilvusConnectionError`，或扩展不可重试列表。

**追问 2 · `details` 里能放敏感信息吗？** 不要放密码、Token、完整用户输入；日志和监控会扩散。放超时秒数、模型名、请求 ID 这类可排查信息。

**常见误答。** “自定义异常只是为了名字好看。” 它的价值在分类、上下文和可捕获性；没有分类，重试和告警都只能靠字符串匹配。

### 题 2 · 定义了 `RETRYABLE_ERRORS`，为什么实际没有按它过滤？

**面试官问法。** `retry.py` 定义了 `RETRYABLE_ERRORS`，但 `with_retry` 里先 `except NON_RETRYABLE_ERRORS`，再 `except Exception`。这意味着 `RETRYABLE_ERRORS` 起作用了吗？`KeyError`/`ValueError` 会被重试吗？这样设计有什么风险？

**口述答案。** 没有按 `RETRYABLE_ERRORS` 过滤；实际行为是“除了 `InvalidInputError`/`AuthenticationError`，其他 `Exception` 都重试”。所以 `KeyError`、`ValueError` 也会重试，可能浪费 1 秒 + 3 秒，最后走降级。风险是把确定性 bug 当成临时故障，延迟放大、日志噪音；更严格的做法是 `except RETRYABLE_ERRORS` 才重试，其他立即抛。

**展开推导。**

1. `RETRYABLE_ERRORS` 元组定义了四类可重试异常。
2. `with_retry` 的 `except NON_RETRYABLE_ERRORS` 只匹配两个不可重试异常；其余走 `except Exception`。
3. 因此 `RETRYABLE_ERRORS` 没有被引用，等于文档/意图，不是运行时规则。
4. `KeyError` 等编程错误会被重试，最后由降级/系统兜底吞掉，真正的 bug 可能被掩盖。

| 异常 | 预期（按常量） | 实际 |
|---|---|---|
| `LLMAPIError` | 重试 | 重试 |
| `InvalidInputError` | 不重试 | 不重试 |
| `KeyError` | 不重试 | 重试 |
| `ValueError`（非 InvalidInput） | 不重试 | 重试 |

**递进追问。**

**追问 1 · 怎么改成按白名单重试？** 把 `except Exception` 改成 `except RETRYABLE_ERRORS`，再加一个 `except Exception: raise` 的分支；或者在 `except Exception` 里判断 `isinstance(e, RETRYABLE_ERRORS)`，不是就立即抛。

**追问 2 · 为什么现在这样也能跑？** 因为大部分真实失败是网络/LLM/Milvus 异常，重试能恢复；编程错误重试几次也会失败，最终走兜底。但这是“碰巧能用”，不是严格设计。

**常见误答。** “定义了 `RETRYABLE_ERRORS` 就只重试这些。” 代码没有引用它；以实际 `except` 为准。
