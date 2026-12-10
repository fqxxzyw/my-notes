# backend/core/retry.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/retry.py`，共 315 行。它实现三层兜底：

1. **自动重试**：最多 3 次尝试，间隔 1s/3s，每次 30s 超时；
2. **Agent 级降级**：按 `agent_type` 走不同 fallback；
3. **系统级兜底**：所有降级都失败后，返回友好提示，保证用户有响应。

## 异常分类（L20–36）

```python
RETRYABLE_ERRORS = (
    LLMAPIError,
    MilvusConnectionError,
    TimeoutError,
    ConnectionError,
)
NON_RETRYABLE_ERRORS = (
    InvalidInputError,
    AuthenticationError,
)

MAX_RETRIES = 2
RETRY_DELAYS = [1.0, 3.0]
TIMEOUT_PER_ATTEMPT = 30.0
```

**常量含义。** `MAX_RETRIES=2` 加上首次 = 3 次尝试；`RETRY_DELAYS` 是两次重试前的等待；`TIMEOUT_PER_ATTEMPT=30` 是单次调用超时。**注意：`RETRYABLE_ERRORS` 只被定义，`with_retry` 实际没有用它过滤**，后面会展开。

## 重试装饰器 with_retry（L39–133）

```python
def with_retry(agent_type: str = ""):
    def decorator(func):
        @wraps(func)
        async def wrapper(*args, **kwargs):
            last_error = None
            for attempt in range(MAX_RETRIES + 1):
                try:
                    result = await asyncio.wait_for(
                        func(*args, **kwargs),
                        timeout=TIMEOUT_PER_ATTEMPT,
                    )
                    if attempt > 0:
                        logger.info("retry.succeeded", ...)
                    return result
                except NON_RETRYABLE_ERRORS as e:
                    logger.warning("retry.non_retryable_error", ...)
                    raise
                except Exception as e:
                    last_error = e
                    if attempt < MAX_RETRIES:
                        delay = RETRY_DELAYS[attempt]
                        logger.warning("retry.attempt_failed", ...)
                        await asyncio.sleep(delay)
                    else:
                        logger.error("retry.all_attempts_failed", ...)

            try:
                fallback_result = await AgentFallbackHandler.handle(
                    agent_type=agent_type,
                    original_error=last_error,
                    func=func,
                    args=args,
                    kwargs=kwargs,
                )
                return fallback_result
            except Exception as fallback_error:
                logger.error("retry.fallback_failed", ...)

            return _system_fallback_response(agent_type)
        return wrapper
    return decorator
```

**执行顺序。** `wait_for` 先跑一次；超时抛 `TimeoutError` 并取消内部协程；不可重试异常立即 `raise`；其他异常记录后按 1s/3s 重试；3 次都失败 → 降级 → 系统兜底。

**`RETRYABLE_ERRORS` 未用于过滤。** 代码先 `except NON_RETRYABLE_ERRORS`，再 `except Exception`，所以 `KeyError`/`ValueError` 等也会被重试。这与常量声明的意图不一致。

**超时语义。** `asyncio.wait_for` 超时会取消被包裹的协程；如果协程是 `graph.ainvoke`，图可能在节点中途被取消，checkpoint 里可能留下部分状态。重试再用同一个 `thread_id`，要防止重复副作用。

## Agent 级降级（L136–248）

```python
class AgentFallbackHandler:
    @classmethod
    async def handle(cls, agent_type, original_error, func, args, kwargs):
        fallback_map = {
            "qa": cls._qa_fallback,
            "exam_code": cls._exam_code_fallback,
            "exam_subjective": cls._exam_subjective_fallback,
            "resume": cls._resume_fallback,
            "interview": cls._interview_fallback,
        }
        handler = fallback_map.get(agent_type)
        if handler:
            return await handler(original_error, func, args, kwargs)
        raise original_error
```

**各降级策略。**

- `_qa_fallback`：跳过 RAG，直接调 LLM 回答，返回 `messages + [AIMessage]`，带 ⚠️ 提示。
- `_exam_code_fallback`：返回 `**state` + `needs_teacher_review=True` + 说明。
- `_exam_subjective_fallback`：同上，标记教师人工批改。
- `_resume_fallback`：返回 `fallback_used=True` + `content` + `structured_output=None`。
- `_interview_fallback`：返回基础反馈，不生成报告。

**没有 handler 的 agent_type**（如 `"exam"` 而不是 `exam_code`/`exam_subjective`）会 `raise original_error`，进入系统兜底。**返回结构不统一**：QA 有 `messages`，resume/interview 只有 `content`，exam 是 `**state`；这会影响 Orchestrator 的结果提取（见 Q2）。

## 系统兜底（L251–269）

```python
def _system_fallback_response(agent_type: str) -> dict:
    messages = {
        "qa": "非常抱歉，智能问答服务暂时不可用...",
        "exam": "非常抱歉，试卷批改服务暂时不可用...",
        "resume": "非常抱歉，简历审查服务暂时不可用...",
        "interview": "非常抱歉，模拟面试服务暂时不可用...",
    }
    content = messages.get(agent_type, "服务暂时不可用，请稍后再试。")
    return {
        "messages": [],
        "content": content,
        "fallback_used": True,
        "system_fallback": True,
        "structured_output": None,
    }
```

**最后一道保证。** 无论前面失败多少次，这里都返回一个 dict，不抛异常；Orchestrator 至少能拿到 `content`。但 `messages` 是空列表，`_run_single_agent` 取 `messages[-1]` 会 `IndexError`，又会被 `handle` 捕获成通用失败，见 Q2。

## 面试题

### 题 1 · 一次调用最多尝试几次？哪些异常不会重试？

**面试官问法。** `MAX_RETRIES=2`、`RETRY_DELAYS=[1.0, 3.0]`。一次 `with_retry` 最多调用几次 `func`？两次重试前分别等多久？`InvalidInputError` 会重试吗？`KeyError` 呢？如果三次都失败，接下来走什么？

**口述答案。** 最多 3 次（首次 + 2 次重试），重试前等 1 秒、3 秒。`InvalidInputError`/`AuthenticationError` 立即抛出，不重试。`KeyError` 不在不可重试列表里，会走 `except Exception`，被重试。三次都失败 → `AgentFallbackHandler` 降级；降级失败 → 系统兜底 dict。

**展开推导。**

1. `range(MAX_RETRIES + 1)` = 0/1/2，共 3 次。
2. 失败且 `attempt < 2` → `sleep(RETRY_DELAYS[attempt])`；attempt 0 等 1s，attempt 1 等 3s。
3. `except NON_RETRYABLE_ERRORS` 先命中，直接 `raise`。
4. 其余 `except Exception` 记录 `last_error`，继续循环。
5. 循环结束 → 降级 → 系统兜底。

| 尝试 | 等待 | 失败后 |
|---|---|---|
| 第 1 次 | — | 等 1s |
| 第 2 次 | 1s | 等 3s |
| 第 3 次 | 3s | 降级/兜底 |

**递进追问。**

**追问 1 · 为什么重试间隔要递增？** 给下游恢复时间，避免瞬时故障时连续打满；1s/3s 是简单退避，生产可加随机抖动，避免多个请求同时重试造成惊群。

**追问 2 · `TimeoutError` 是内置异常，还是自定义？** 这里捕获的是 Python 内置 `TimeoutError`；`asyncio.wait_for` 超时抛的就是它。自定义 `LLMAPIError` 等也属于可重试语义，但实际按 `except Exception` 处理。

**常见误答。** “`MAX_RETRIES=2` 就是总共 2 次。” 不是，首次 + 2 次重试 = 3 次。

### 题 2 · 降级结果的结构和 Orchestrator 的读取契约哪里不一致？

**面试官问法。** `_qa_fallback` 返回什么？`_resume_fallback` 返回什么？`_system_fallback_response` 返回什么？`Orchestrator._run_single_agent` 在 `_invoke` 后读什么字段？如果降级结果没有这个字段，会发生什么？

**口述答案。** QA 降级返回 `messages + [AIMessage]`；resume/interview 只返回 `content`/`fallback_used`/`structured_output`；系统兜底返回 `messages: []`。`_run_single_agent` 读 `result_state["messages"][-1]`。resume/interview 降级会 `KeyError`；系统兜底 `messages` 为空会 `IndexError`；两者都会被 `handle` 捕获成 `success=False` 的通用失败，降级文案丢失。QA 降级因为带 `messages`，能正常工作。

**展开推导。**

1. `_run_single_agent`：`result_state = await _invoke()`，然后 `last_message = result_state["messages"][-1]`。
2. QA fallback：`{"messages": messages + [AIMessage(...)], ...}` → 有 `messages`，取最后一条 AI 消息，成功。
3. Resume fallback：`{"fallback_used": True, "content": ..., "structured_output": None}` → 没有 `messages` → `KeyError`。
4. Interview fallback：同上 → `KeyError`。
5. Exam fallback：`{**state, ...}` → `messages` 可能只有用户消息，取到的是用户问题，不是降级说明。
6. System fallback：`{"messages": [], ...}` → `IndexError`。

| 降级 | 返回 | `_run_single_agent` |
|---|---|---|
| QA | `messages + AI` | 正常 |
| Resume | `content` | `KeyError` |
| Interview | `content` | `KeyError` |
| Exam | `**state` | 可能取到用户消息 |
| System | `messages=[]` | `IndexError` |

**递进追问。**

**追问 1 · 怎么修？** 统一降级返回结构，至少包含 `messages`（可为 `[]`）和 `content`；`_run_single_agent` 先看 `result_state.get("content")`，没有再回退到 `messages[-1]`；系统兜底也带一条 `AIMessage`。这样所有 Agent 的降级都能被 Orchestrator 正确读出。

**追问 2 · 为什么这个 bug 不容易被发现？** 因为降级只在多次失败后触发，正常测试路径不会走到；而且 `handle` 会把异常吞成通用失败，看起来只是“服务暂时不可用”，不会暴露“降级文案被丢了”。

**常见误答。** “降级返回 dict 就一定能被 Orchestrator 读取。” 读取方有字段契约；返回结构不统一时，降级会二次失败。
