下面我按真实面试节奏来：**从项目介绍切入，逐层深挖到状态设计、持久化、人在环和生产化**。每题给你三块——面试官想听什么、参考回答、可能的追问。

> 说明：回答按你项目（EduAgent：四个 Agent + 编排器 + PostgreSQL/Milvus）来写；具体 API 名称以你本地 LangGraph 版本为准，面试时说“我们用的是 xx 版本”会更加分。

---

# 第一轮：项目与选型

## Q1. 用一分钟介绍这个多 Agent 系统，LangGraph 在其中承担什么角色？

**考察点**：能否用业务语言讲清架构，而不是背框架名词。

**参考回答**：

> 这是一个面向 IT 教培的 AI 教学辅助系统，包含四个 Agent：智能问答、试卷批改、简历审查、模拟面试。上层有一个编排器根据用户意图路由到对应 Agent，统一入口通过 FastAPI + SSE 把结果流式返回。
>
> LangGraph 在我这里不是“调模型的库”，而是**流程运行时**：它负责三件事——第一，用图描述每个 Agent 的状态流转；第二，用共享 State 在节点之间传递中间结果；第三，用 checkpointer 把执行状态持久化，支持失败恢复和教师审核暂停。
>
> 模型调用、Prompt、Retriever、工具这些能力仍然来自 LangChain 和 Milvus，LangGraph 负责“什么时候调、按什么顺序调、出问题怎么继续”。

**可能追问**：那不用 LangGraph，用 if/else 加函数调用不行吗？
→ 行，但状态保存、断点恢复、审核暂停、并发分支汇合都要自己实现，而且很难可视化追踪。

---

## Q2. 为什么选 LangGraph，而不是纯 LCEL？举一个 LCEL 做起来别扭的具体点。

**考察点**：是否真的理解两者边界，而不是“新框架一定好”。

**参考回答**：

> LCEL 适合固定 DAG，也支持 `RunnableBranch` 和 `RunnableParallel`，所以“分支和并行”不是选 LangGraph 的理由。
>
> 我选它是因为试卷批改这条链路有三个 LCEL 不擅长的点：
>
> 1. **循环**：批改 → 校验 → 不合格重试或联网回退 → 再校验，这是带条件的环；
> 2. **人在环**：AI 批改完要停在 `pending_review`，等教师确认后继续，普通 Chain 没有原生的暂停/恢复语义；
> 3. **持久化**：一次批改调用多次 LLM，失败后不能从头重跑，需要按步骤恢复。
>
> 这三点用 LCEL 都能硬写，但等于自己实现一个简易 LangGraph。反过来说，如果只是“检索 → 拼 Prompt → 调模型 → 输出”，我会直接用 LCEL，不引入图。

**可能追问**：那你怎么判断一个需求该用哪个？
→ 看有没有“环、暂停、跨请求恢复、多 Agent 路由”；没有就 LCEL，有就 LangGraph。

---

## Q3. 四个 Agent 是四个独立图，还是一个图里的子图？编排器怎么路由？

**考察点**：多 Agent 架构的取舍。

**参考回答**：

> 我们是**四个独立图**，由编排器根据意图路由。原因是四个 Agent 的 State schema 完全不同：问答要 `ranked_chunks`，批改要逐题得分，面试要阶段和对话历史，简历要结构化字段。独立图能让每个 Agent 单独测试、单独演进。
>
> 还有一个实际坑：不同 State schema 共用一个 `MemorySaver` 会出问题，msgpack 序列化时字段会冲突，所以每个 Agent 用独立的 saver 实例。
>
> 代价是跨 Agent 的数据要通过数据库或显式参数传递，不能直接共享内存状态。如果以后要做“简历审查完直接接着模拟面试”，我会考虑改成父图 + 子图，让子图共享父图的部分状态。

**可能追问**：子图和独立图的区别？
→ 子图能共享父图的 checkpointer 和部分状态，调用链在同一个 thread 里；独立图更像两个服务，通过 thread_id 或数据库关联。

---

# 第二轮：状态与图设计

## Q4. 设计一下试卷批改的 State。三题型并行批改，结果怎么汇入同一个 State？

**考察点**：是否真写过 LangGraph，而不是只画过图。

**参考回答**：

> State 我会定义成 `TypedDict`，核心字段包括：`submission_id`、`answers`、`objective_scores`、`subjective_scores`、`weak_points`、`retry_count`、`review_status`。
>
> 并行批改时，从入口节点扇出到三个节点，它们属于同一个 super-step。关键点是：**并行节点写同一个字段必须配 reducer**，否则会报状态更新冲突。比如逐题结果用列表累加：
>
> ```python
> class ExamState(TypedDict):
>  submission_id: str
>  answers: list[dict]
>  question_results: Annotated[list[dict], operator.add]
>  retry_count: int
>  review_status: str
> ```
>
> 三个节点各自返回 `{"question_results": [...]}`，框架按 reducer 合并；然后再进一个汇总节点算总分和薄弱点。节点函数不要原地修改 state，而是返回增量。

**可能追问**：如果两路都要写 `scores` 字典呢？
→ 要么拆成不同 key，要么写自定义 reducer 做深合并；直接让两个节点写同一个 key 会冲突。

---

## Q5. 条件边怎么设计？重试和回退怎么避免死循环？

**考察点**：图的控制流是否可控。

**参考回答**：

> 用 `add_conditional_edges` 挂一个路由函数，读 State 里的 `retry_count`、校验结果、置信度，返回下一个节点名。路由函数只做判断，不写业务。
>
> 防死循环有三层：
>
> 1. State 里显式记 `retry_count`，超过上限直接走失败或人工队列；
> 2. 回退路径有明确终点，比如联网检索只允许一次；
> 3. 配置 `recursion_limit` 兜底，捕获 `GraphRecursionError` 后把任务标记失败并告警，而不是让请求一直转。

**可能追问**：`recursion_limit` 触发后 State 还在吗？
→ 在，checkpoint 里能拿到最后一次状态；但这次执行算失败，需要决定是重试还是转人工。

---

## Q6. 节点函数应该是纯函数吗？能不能在节点里直接写数据库？

**考察点**：对副作用和可重放性的理解，这是区分“会用”和“用对”的关键。

**参考回答**：

> 节点很难完全纯，但**副作用必须幂等**。因为 LangGraph 在恢复、重放、`interrupt` 恢复时可能重新执行节点。
>
> 特别容易踩的坑是 `interrupt()`：恢复时不是从 `interrupt` 那一行继续，而是**重新进入节点从头执行**，`interrupt()` 之前的代码会再跑一遍。所以：
>
> - 写库、发消息、扣费这类副作用要放在 `interrupt()` 之后，或者用幂等键；
> - 数据库用 `ON CONFLICT` / upsert，而不是盲目 insert；
> - 入库单独做成 `save_results` 节点，和模型调用解耦，方便重试。

**可能追问**：那 LLM 调用重复执行不就重复计费了？
→ 所以要在 interrupt 之前避免调用 LLM，或者把结果先落库，恢复时读缓存。

---

# 第三轮：持久化与人在环

## Q7. checkpointer 怎么配置？从 MemorySaver 换到 AsyncPostgresSaver 要改什么？

**考察点**：是否真的做过生产化替换。

**参考回答**：

> 本地用 `MemorySaver`，进程重启历史就没了；生产换成 `AsyncPostgresSaver`，连接串来自 `psycopg` 连接池。
>
> 改动主要是三处：
>
> 1. 初始化 saver 时执行一次 `setup()` 建检查点表；
> 2. `compile(checkpointer=saver)`；
> 3. 调用时传 `config={"configurable": {"thread_id": ...}}`，否则不会持久化。
>
> 业务节点代码不用改，这也是当初把 saver 做成 `get_memory_saver(agent_type)` 工厂的原因——替换实现时只动工厂。
>
> 另外要注意：不同 State schema 不要共用一个 saver；检查点表要定期清理，不然会一直增长。

**可能追问**：checkpoint 里到底存了什么？
→ 每个 super-step 的状态快照、待写入、元数据，用 msgpack 序列化；不存模型对象和数据库连接。

---

## Q8. 教师审核暂停怎么实现？恢复时怎么保证不重复批改、不重复入库？

**考察点**：HITL 的真实落地细节。

**参考回答**：

> 批改完成后进入 `pending_review`，在审核节点里调 `interrupt(payload)`，payload 带上 AI 预批改结果和 `submission_id`。接口把 `__interrupt__` 返回给前端，教师修改后提交，后端用 `Command(resume={...})` 恢复同一个 `thread_id`。
>
> 防重复靠四件事：
>
> 1. 数据库唯一约束 `UNIQUE(exam_id, student_id)`；
> 2. 写库用 upsert，不用 insert；
> 3. State 里记 `review_status`，恢复前校验状态是否合法；
> 4. 恢复时只接受审核相关字段，不信任前端传完整 State。

**可能追问**：服务重启后还能恢复吗？
→ 能，checkpoint 在 PostgreSQL，只要 `thread_id` 和权限校验通过就能继续；前提是 `setup()` 过且连接池正常。

---

## Q9. thread_id 怎么设计？多租户下怎么防止越权恢复别人的会话？

**考察点**：安全与隔离意识。

**参考回答**：

> 用 `build_thread_id(agent_type, student_id, session_id)` 组合，保证同一学生的同一会话稳定，不同 Agent 不串。
>
> 安全上不能直接信任前端传来的 `thread_id`：恢复前先查这条会话属于哪个 `tenant_id` 和 `student_id`，和当前登录用户比对，不匹配就 403。数据库查询本身也永远带 `tenant_id` 过滤。
>
> 另外同一 `thread_id` 并发提交会有覆盖风险，需要在入口做幂等或会话级锁。

**可能追问**：同一学生开两个标签页同时提交呢？
→ 要么前端限制，要么后端按 session 加锁/幂等键，不能让两个请求同时推进同一个 thread。

---

# 第四轮：生产化

## Q10. 流式输出怎么做？LangGraph 用哪个 stream mode？

**考察点**：有没有处理过真实的前端流式体验。

**参考回答**：

> 用 `astream`，同时订阅节点更新和模型 token：`stream_mode=["updates", "messages"]`。`updates` 用来推进度，比如“正在检索知识库”“正在批改主观题”；`messages` 用来吐模型 token。
>
> 后端用 SSE 推给前端，每个事件带 `event` 类型，前端区分进度和正文。客户端断开时要能取消底层任务，不然图还在跑、token 还在烧。

**可能追问**：断线重连怎么处理？
→ 靠 `thread_id` + checkpoint 恢复或重新订阅；不能假设连接一直存在。

---

## Q11. 超时、重试、限流怎么做？节点重试会不会导致重复计费？

**考察点**：生产稳定性。

**参考回答**：

> 分三层：
>
> 1. **节点级**：对不稳定的节点配 `RetryPolicy`，只重试超时、429、5xx 这类瞬时错误；
> 2. **HTTP 级**：LLM 和外部工具用 tenacity 做指数退避；
> 3. **业务级**：格式错误、校验失败不重试网络，而是走修复 Prompt 或转人工。
>
> 重复计费要靠幂等和缓存控制：同一请求同一节点，先查是否已有结果；LLM 客户端设超时；对高成本调用记录 token 和费用。

**可能追问**：模型返回的 JSON 不合法怎么办？
→ 结构化输出 + Pydantic 校验，失败后带错误信息做一次修复重试，超过次数转人工，不要无限重试。

---

## Q12. 怎么测试和观测一个 LangGraph 图？

**考察点**：工程化能力，很多候选人这里会空。

**参考回答**：

> 测试分三层：
>
> 1. **节点单测**：构造 State，断言返回的增量，不调真实模型；
> 2. **图级测试**：用假模型或 mock 工具跑完整图，验证路由和终止条件；
> 3. **集成测试**：真实 PostgreSQL 验证 checkpointer、interrupt/resume、重启恢复。
>
> 观测上，每次执行记录 `thread_id`、`node`、`step`、耗时、token、异常；接 LangSmith 看完整链路。线上出问题，先拿 `thread_id` 查状态历史，定位是哪个节点、哪次模型调用出的错。

**可能追问**：怎么复现一次线上错误？
→ 用 `get_state_history` 找到出错前的检查点，从那里重放；同时固定 Prompt 版本和模型版本。

---

# 第五轮：压力题

## Q13. 如果让你把四个 Agent 合成一张大图，你会怎么做？有什么利弊？

**参考回答**：

> 用父图 + 子图：父图负责意图识别和路由，四个 Agent 作为子图挂在父图节点上，共享 `tenant_id`、`student_id`、`session_id` 这些公共字段，各自扩展私有 State。
>
> 好处是跨 Agent 流程更顺，比如简历审查完直接进入模拟面试，状态不用落库再读。代价是耦合变高、单测变难、一个子图改 State 可能影响父图，而且大图的 checkpointer 数据量和排障复杂度都会上升。
>
> 我的判断是：**跨 Agent 有强流程才合并，否则保持独立。**

## Q14. 你觉得 LangGraph 有哪些坑或局限？

**参考回答**：

> 四个真实的坑：
>
> 1. `interrupt()` 恢复会重跑节点前半段，副作用必须幂等；
> 2. 并行节点写同一字段没有 reducer 会直接报错；
> 3. checkpointer 表会持续增长，需要清理策略；
> 4. 图变复杂后，调试成本比线性代码高，State 设计不好会变成“什么都往里塞”。
>
> 所以它不是银弹：简单流程用 LCEL 更划算，LangGraph 的价值在状态、循环、恢复和人工介入。

---

# 面试官会重点看什么

1. **能不能讲清“为什么”**：为什么用图、为什么独立 Agent、为什么需要 checkpointer。
2. **有没有踩过坑**：interrupt 重跑、reducer 冲突、thread_id 越权，这些编不出来。
3. **有没有生产意识**：幂等、超时、重试、清理、可观测性。
4. **知不知边界**：能说出 LangGraph 不适合什么，比一味夸它更加分。

# 你容易翻车的 5 个点

- 说“LangChain 不能并行/分支”——不准确，会被追问。
- 说“用了 LangGraph 就自动有记忆”——记忆来自 checkpointer + thread_id，要配置。
- 说“中断后从下一行继续”——实际会重新进入节点。
- 说“并行节点随便写 state”——没有 reducer 会冲突。
- 说“thread_id 前端传什么就用什么”——有越权风险。

# 建议你反问面试官的问题

- 你们现在 Agent 的失败恢复是靠重跑还是靠检查点？
- 人工审核环节是产品需求，还是为了控制模型风险？
- 你们更关注首 token 延迟，还是整条链路成功率？

需要的话，我可以把这套题整理成一份“自测清单”，或者按初级/高级两档重新分配难度。