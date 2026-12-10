# backend/core/orchestrator.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/orchestrator.py`，共 408 行。它是 Agent 编排服务：接收统一请求 → 选择单 Agent 直达或 Pipeline 串联 → 调用 LangGraph 图 → 把结果聚合成统一 `AgentResponse`；异常不向上抛，而是转成失败响应。

## 执行模式与请求/响应模型（L25–86）

```python
class ExecutionMode(str, Enum):
    SINGLE   = "single"
    PIPELINE = "pipeline"
    CLARIFY  = "clarify"

class AgentType(str, Enum):
    QA = "qa"
    EXAM = "exam"
    RESUME = "resume"
    INTERVIEW = "interview"

class AgentRequest(BaseModel):
    student_id: str
    tenant_id: str = "tenant_default"
    session_id: str
    agent_type: AgentType
    user_message: str
    context: dict[str, Any] = Field(default_factory=dict)
    pipeline_mode: bool = False

    @property
    def thread_id(self) -> str:
        return f"student_{self.student_id}_session_{self.session_id}"

class AgentResponse(BaseModel):
    success: bool
    agent_type: AgentType
    content: str = ""
    structured: Optional[dict] = None
    fallback_used: bool = False
    error_msg: Optional[str] = None
    metadata: dict = Field(default_factory=dict)
```

**统一入参。** `student_id`/`session_id`/`agent_type`/`user_message` 必填；`context` 放文件路径、前序结果等；`pipeline_mode` 决定单 Agent 还是 Pipeline。`thread_id` 格式和 `core/memory.build_thread_id` 一致，保证 checkpoint 能对上。

**统一出参。** 无论成功失败都返回 `AgentResponse`；`structured` 放评分/报告等结构化结果，`fallback_used` 标记降级。

## 懒加载 Agent 图（L97–142）

```python
class Orchestrator:
    def __init__(self):
        self._agent_graphs: dict[AgentType, Any] = {}
        self._pipelines: dict[str, list[AgentType]] = {
            "job_preparation": [AgentType.RESUME, AgentType.INTERVIEW],
        }

    def _get_agent_graph(self, agent_type):
        if agent_type not in self._agent_graphs:
            if agent_type == AgentType.QA:
                from backend.agents.qa.graph import build_qa_graph
                self._agent_graphs[agent_type] = build_qa_graph()
            elif agent_type == AgentType.EXAM:
                from backend.agents.exam.graph import build_exam_graph
                self._agent_graphs[agent_type] = build_exam_graph()
            elif agent_type == AgentType.RESUME:
                from backend.agents.resume.graph import build_resume_graph
                self._agent_graphs[agent_type] = build_resume_graph()
            elif agent_type == AgentType.INTERVIEW:
                from backend.agents.interview.graph import build_interview_graph
                self._agent_graphs[agent_type] = build_interview_graph()
            else:
                raise ValueError(...)
        return self._agent_graphs[agent_type]
```

**懒加载。** 首次用到某 Agent 才 import/build 图，之后缓存；避免启动时加载全部图。每个图内部通过 `get_memory_saver(agent_type)` 绑定自己的 checkpointer。

**Pipeline 定义。** 当前只有 `job_preparation = [RESUME, INTERVIEW]`；求职全链路先审简历再面试。

## 统一入口 handle（L145–185）

```python
async def handle(self, request: AgentRequest) -> AgentResponse:
    try:
        if request.pipeline_mode:
            result = await self._run_pipeline(request)
            return self._aggregate_pipeline(result, request)
        else:
            return await self._run_single_agent(request)
    except Exception as e:
        logger.error("orchestrator.handle_failed", ...)
        return AgentResponse(
            success=False,
            agent_type=request.agent_type,
            content="系统处理请求时遇到问题，请稍后再试。",
            error_msg=str(e),
        )
```

**不抛异常。** 任何异常（包括 PipelineError、图执行异常、KeyError）都被捕获，转成 `success=False` 的统一响应。调用方要看 `success`/`error_msg`，不能靠 HTTP 异常判断。

## 单 Agent 执行（L188–253）

```python
async def _run_single_agent(self, request):
    graph = self._get_agent_graph(request.agent_type)
    initial_state = {
        "messages": [HumanMessage(content=request.user_message)],
        "student_id": request.student_id,
        "tenant_id": request.tenant_id,
        "session_id": request.session_id,
        **request.context,
    }
    config = {
        "configurable": {"thread_id": request.thread_id},
        "callbacks": [langfuse_handler],
        "metadata": {
            "langfuse_user_id": request.student_id,
            "langfuse_session_id": request.session_id,
        },
    }

    @with_retry(agent_type=request.agent_type.value)
    async def _invoke():
        return await graph.ainvoke(initial_state, config=config)

    result_state = await _invoke()
    last_message = result_state["messages"][-1]
    content = last_message.text if hasattr(last_message, "text") \
        else str(last_message.content)

    return AgentResponse(
        success=True,
        agent_type=request.agent_type,
        content=content,
        structured=result_state.get("structured_output"),
        fallback_used=result_state.get("fallback_used", False),
    )
```

**状态拼装。** 统一三件套 + `context` 展开；如果 `context` 里有同名键，会覆盖前面的值（Python dict 展开顺序）。**重试。** 只有 `graph.ainvoke` 被 `with_retry` 包住；状态拼装、结果提取不在重试范围内。**结果提取。** 取最后一条消息的 `.text`/`.content`；这要求图最终 state 一定有 `messages` 且非空。

**降级契约问题。** `with_retry` 的 `qa` 降级返回 `messages + [AIMessage]`，能匹配；`resume`/`interview` 降级只返回 `content`，没有 `messages`；`exam_*` 降级返回 `**state`，`messages` 里可能只有用户消息。按代码推导，`result_state["messages"][-1]` 在 resume/interview 降级时会 `KeyError`，被 `handle` 捕获成通用失败，降级文案丢失。

## Pipeline 执行（L259–348）

```python
async def _run_pipeline(self, request):
    pipeline_key = request.context.get("pipeline_key", "job_preparation")
    if pipeline_key not in self._pipelines:
        raise PipelineError(...)
    agent_sequence = self._pipelines[pipeline_key]
    result = PipelineResult()
    current_context = dict(request.context)

    for idx, agent_type in enumerate(agent_sequence):
        step_request = AgentRequest(
            student_id=request.student_id,
            tenant_id=request.tenant_id,
            session_id=f"{request.session_id}_step{idx}",
            agent_type=agent_type,
            user_message=request.user_message,
            context=current_context,
            pipeline_mode=False,
        )
        step_response = await self._run_single_agent(step_request)
        result.steps.append(step_response)
        if not step_response.success:
            break

        if step_response.structured:
            current_context[f"{agent_type.value}_result"] = step_response.structured
            if agent_type == AgentType.RESUME:
                review_id = step_response.structured.get("review_id")
                if review_id:
                    current_context["resume_review_id"] = review_id
                score = step_response.structured.get("weighted_score", 0)
                if score < 60:
                    break
    return result
```

**session_id 后缀。** 每一步 `_step{idx}`，避免 resume 和 interview 共用同一个 checkpoint thread；否则后一步会读到前一步的状态。**上下文传递。** 前一步的 `structured` 以 `{agent_type}_result` 注入下一步；简历额外注入 `review_id` 和 60 分门槛。**失败即停。** 某一步 `success=False` → break，保留已完成步骤；简历 <60 → break，不进入面试。

## 聚合（L353–393）

```python
def _aggregate_pipeline(self, pipeline_result, request):
    combined = {}
    all_contents = []
    any_success = False
    for idx, step in enumerate(pipeline_result.steps):
        step_key = f"step_{idx + 1}"
        combined[step_key] = {
            "agent_type": step.agent_type.value,
            "success": step.success,
            "structured": step.structured,
        }
        if step.success:
            any_success = True
            if step.content:
                all_contents.append(step.content)

    return AgentResponse(
        success=any_success,
        agent_type=request.agent_type,
        content="\n\n---\n\n".join(all_contents),
        structured=combined,
        fallback_used=any(s.fallback_used for s in pipeline_result.steps),
    )
```

**`any_success`。** 只要任一步成功，顶层 `success=True`；简历 50 分时面试被跳过，但简历成功，所以顶层仍是 True。调用方必须看 `structured` 的每步 `success`，不能只看顶层。

## 面试题

### 题 1 · 简历 50 分，Pipeline 的 `success` 为什么可能是 True？

**面试官问法。** `pipeline_mode=True`，`pipeline_key="job_preparation"`，简历步骤返回 `weighted_score=50`。面试步骤会执行吗？`PipelineResult.steps` 里有几步？`_aggregate_pipeline` 返回的 `success` 是什么？调用方只看 `success` 会得出什么错误结论？

**口述答案。** 面试不执行；简历步骤成功后检查 `score < 60`，直接 break。`steps` 只有简历一步。`_aggregate_pipeline` 看到简历 `success=True`，把顶层 `success` 置 True，`content` 是简历文本，`structured` 只有 `step_1`。调用方只看 `success` 会以为“求职全链路完成”，其实面试被跳过了。

**展开推导。**

1. `_run_pipeline` 先跑 RESUME；`step_response.success` 为 True。
2. `step_response.structured` 存在 → 注入 `resume_result`；取 `weighted_score=50`，`<60` → `break`。
3. 循环结束，`PipelineResult.steps` 只有 RESUME。
4. `_aggregate_pipeline` 遍历 steps，`any_success=True`；没有 INTERVIEW 的 step。
5. 顶层 `success=True` 只表示“至少一步成功”，不表示“整条 Pipeline 完成”。

| 场景 | steps | 顶层 success | 说明 |
|---|---|---|---|
| 简历 80 + 面试成功 | 2 | True | 全链路完成 |
| 简历 50 | 1 | True | 面试跳过 |
| 简历失败 | 1 | False | 没有成功步骤 |
| 简历成功 + 面试失败 | 2 | True | 部分成功 |

**递进追问。**

**追问 1 · 怎么让调用方知道“面试被跳过”？** 在 `PipelineResult`/`AgentResponse.structured` 里加 `completed`/`skipped`/`reason` 字段，或在 `_aggregate_pipeline` 里检查 step 数是否等于 pipeline 定义长度。只靠 `success` 不够。

**追问 2 · 简历 50 分时，`content` 是什么？** 是简历步骤的 `content`（报告摘要/文本）；面试没有内容。调用方要结合 `structured.step_1` 判断。

**常见误答。** “顶层 `success=True` 就代表所有步骤都成功。” 不是，它是 `any_success`；部分成功也是 True。

### 题 2 · 为什么每步的 `session_id` 要加 `_step{idx}`？

**面试官问法。** `_run_pipeline` 里 `session_id=f"{request.session_id}_step{idx}"`。如果两步用同一个 `session_id`，会发生什么？`thread_id` 会怎样？checkpoint 会不会串台？`pipeline_mode=False` 又是为什么？

**口述答案。** 每步用独立 `session_id`，`thread_id` 就不同，checkpoint 不会串台；否则简历和面试会共用同一个 thread，后一步可能读到前一步的 state/schema，甚至序列化冲突。`pipeline_mode=False` 防止单步里再次触发 Pipeline，造成递归。

**展开推导。**

1. `AgentRequest.thread_id = student_{student_id}_session_{session_id}`。
2. 若两步同 session_id → 同 thread_id；但 resume/interview 的 State schema 不同，共用 checkpointer 可能冲突/串状态。
3. 加 `_step0`/`_step1` 后，每步独立 thread；前序结果通过 `context` 显式传入，不靠 checkpoint 隐式传递。
4. `pipeline_mode=False` 让 `_run_single_agent` 只跑单步，不会再次进入 `_run_pipeline`。

| 配置 | thread_id | 结果 |
|---|---|---|
| 同 session_id | 相同 | 可能串台/冲突 |
| `_step{idx}` | 不同 | 每步独立 |
| `pipeline_mode=True` 单步内 | — | 递归风险 |

**递进追问。**

**追问 1 · 前序结果怎么传给后一步？** 通过 `current_context[f"{agent_type.value}_result"]` 和 `resume_review_id` 注入 `step_request.context`；`_run_single_agent` 再把 `context` 展开进 initial_state。不是靠 checkpoint。

**追问 2 · 如果 Pipeline 重试某一步，session_id 会变吗？** 不会，同一个 idx 还是同一个 session_id；重试会复用同一个 thread。要幂等，节点里的写操作要能承受重复执行。

**常见误答。** “同一个 session_id 更方便共享历史。” Pipeline 里共享历史会串 schema；需要共享的是显式 context，不是 checkpoint。
