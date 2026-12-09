**一句话定位：LangChain 是“把模型能力组装起来”的框架，LangGraph 是“把有状态的流程长期跑起来”的编排运行时。** 两者不是替代关系，LangGraph 的节点内部通常还在用 LangChain 的模型、工具和检索器。

## 一、核心对比

| 维度       | LangChain                                | LangGraph                                              |
| ---------- | ---------------------------------------- | ------------------------------------------------------ |
| 核心抽象   | `Runnable` / Chain / LCEL                | `StateGraph`：节点 + 边 + 共享 State                   |
| 流程形态   | 以 DAG 为主，线性或静态分支              | 图结构，天然支持环、条件路由、扇出扇入                 |
| 并行       | `RunnableParallel` 支持                  | 节点级并行，结果按 reducer 汇入 State                  |
| 循环       | 无原生循环，需要自己写递归或外层控制     | 循环是一等公民，Agent 的“思考→调工具→再思考”很自然     |
| 状态管理   | 数据沿链传递，汇总要自己写               | 显式定义 State schema，支持增量更新与合并              |
| 持久化     | 历史消息通常手动传                       | 内置 checkpointer：`MemorySaver`、`AsyncPostgresSaver` |
| 断点恢复   | 需要自己保存任务状态                     | 按 `thread_id` 保存，可从中断处恢复                    |
| 人在环     | 需要自己设计暂停与恢复入口               | `interrupt()` 暂停，`Command(resume=...)` 继续         |
| 调试可视化 | 主要靠 LangSmith 追踪                    | 图结构可视化 + 每步状态变化                            |
| 上手成本   | 低，几行就能跑通                         | 概念更多：State、reducer、边、检查点                   |
| 适合场景   | RAG、Prompt 链、结构化抽取、单轮工具调用 | 多步 Agent、多 Agent、长流程、人工审核                 |

## 二、几个关键差异展开

### 1. 分支和并行不是分水岭

LangChain 的 LCEL 本来就能做：

```
from langchain_core.runnables import RunnableParallel, RunnableBranch

parallel = RunnableParallel(
    objective=objective_chain,
    subjective=subjective_chain,
    weak_point=weak_point_chain,
)
```

所以“LangChain 只能直线走”是不准确的。真正的区别在**并行之后**：

- LangChain：结果通常汇成一个字典，后续怎么合并、怎么重试、怎么记录进度，要自己设计。
- LangGraph：结果直接写回共享 `State`，下一步节点读取最新状态即可。

### 2. 循环和动态路由

Agent 的典型形态是：

```
判断 → 调工具 → 观察结果 → 再判断 → 直到满足条件
```

这在 LangGraph 里就是一条回边；在 LangChain 里通常要用代码层循环包裹 Chain，循环退出条件、状态累积和异常处理都得自己维护。

### 3. 状态与持久化

LangGraph 的 State 是有类型的：

```
class ExamState(TypedDict):
    submission_id: str
    answers: list[dict]
    scores: dict
    weak_points: list[dict]
    review_status: str
```

配合 checkpointer 后，每个 super-step 都会保存状态。这意味着：

- 中途失败可以从检查点继续；
- 服务重启不必重跑已完成的 LLM 调用；
- 教师审核暂停后，可以凭 `thread_id` 恢复；
- 可以查看历史状态，做“时间旅行”调试。

LangChain 里这些都不是默认能力。

### 4. 人在环

LangGraph 可以在节点内 `interrupt`，把状态冻结，等人工修改后再恢复。对“AI 批改完必须教师复核”的场景，这比自己做任务表和恢复接口省事得多。

## 三、两者的真实关系

- LangGraph 依赖 `langchain-core`，可以直接使用 `ChatOpenAI`、工具、Retriever、Prompt 模板。
- LangChain 新版提供的 `create_agent`，底层实现就是 LangGraph。
- 可以只用 LangGraph 加普通函数写节点，但用 LangChain 的组件会更省事。
- 也可以只用 LangChain 做 RAG，不引入 LangGraph。

所以更准确的说法是：

> **LangChain 提供“能力组件”，LangGraph 提供“运行控制”。**

## 四、怎么选

**优先 LangChain：**

- 流程固定，几步就结束；
- 主要是 RAG、Prompt 组合、结构化抽取；
- 不需要暂停、恢复、长期记忆；
- 想快速验证想法。

**优先 LangGraph：**

- 流程里有循环、重试、回退；
- 多个 Agent 协作或动态路由；
- 需要人工审核、断点续跑；
- 需要持久化执行状态；
- 流程会长期运行、调用成本高，不能轻易重跑。

**本项目的映射：**

- 智能问答：LangChain 的 Retriever + Prompt 组合，外面套 LangGraph 管理多轮会话；
- 试卷批改：LangGraph 的并行批改 + 校验回退 + 教师 `interrupt`；
- 简历审查：LangGraph 串起解析、评估、写库；
- 模拟面试：LangGraph 的五阶段状态机，配合 checkpointer 保存多轮对话；
- 编排器：LangGraph 根据意图路由到四个子图。

## 五、一句话总结

> **简单线性流程用 LangChain 更快；一旦需要“状态 + 循环 + 暂停恢复 + 人工介入”，LangGraph 的抽象更合适。**
>  两者最佳实践不是二选一，而是 **LangChain 提供节点能力，LangGraph 负责流程编排**。

----



这道题不要背概念，**用“一句话定位 + 三层差异 + 项目实例 + 选型判断”来讲**，面试官会觉得你真用过。下面给你三档版本。

---

## 一、30 秒版（先给结论，防止被打断）

> 我不会把两者说成替代关系。**LangChain 解决的是“能力怎么组合”，LangGraph 解决的是“流程怎么长期运行”。**
>
> LCEL 能把模型、Prompt、Retriever、工具串成链，也支持并行和条件分支；但它本质还是 DAG，循环、跨请求的状态持久化、暂停恢复要自己实现。
>
> LangGraph 用“共享 State + 节点 + 边”来描述流程，原生支持循环、条件路由、checkpoint 和人工介入。我们项目里试卷批改要等教师复核、失败要能续跑，所以用了 LangGraph；而里面的模型调用、检索、工具仍然用 LangChain 的组件。

---

## 二、90 秒版（面试主答，建议背这一段）

> 我从三个层面讲。
>
> **第一是抽象层。** LangChain 的核心是 `Runnable` 和 Chain，数据从上一个节点流到下一个节点，更像一条流水线；LangGraph 的核心是 `StateGraph`，所有节点共享一个显式定义的 State，节点返回增量，框架负责合并。
>
> **第二是控制流。** 这里要先澄清一个常见误解：LCEL 并不是不能并行或分支，`RunnableParallel` 和 `RunnableBranch` 都支持。真正的差别在**循环和恢复**。比如我们试卷批改是“批改 → 校验 → 不合格就重试或联网回退 → 再校验”，这是一个带条件的环；LCEL 里要自己写外层循环和退出条件，LangGraph 里就是一条回边加条件路由。
>
> **第三是运行态。** LangGraph 有 checkpointer，可以按 `thread_id` 保存每个步骤的状态。我们本地用 `MemorySaver`，生产换成 `AsyncPostgresSaver`，业务代码不用改。这样服务重启、任务失败、教师审核暂停，都能从检查点继续，而不是从头重跑。LCEL 没有这套运行时，要自己设计任务表和恢复接口。
>
> 所以我的理解是：**LangChain 提供积木，LangGraph 提供运行时。** 简单 RAG 我会用 LCEL；一旦出现状态、循环、人工介入、长流程，就上 LangGraph。而且两者不冲突，LangGraph 的节点里照样调 LangChain 的模型和工具。

---

## 三、结合项目的“加分例子”

面试官如果问“能举个具体例子吗”，用这三个，按需选一个：

**例子 1：三题型并行批改**

> 客观题、主观题、薄弱点分析三个节点并行跑，结果写回同一个 State。这里有个坑：并行节点写同一个字段必须配 reducer，否则会报状态更新冲突。LangChain 的 `RunnableParallel` 也能并行，但结果是一个字典，后面怎么合并、怎么重试，要自己写。

**例子 2：教师审核暂停**

> AI 批改完不能直接给学生看，要停在 `pending_review`。LangGraph 里在审核节点调 `interrupt()`，把预批改结果抛给前端；教师确认后用 `Command(resume=...)` 恢复同一个 `thread_id`。这个“暂停—持久化—恢复”是 LangGraph 最值钱的地方。
>
> 而且要提一句：`interrupt()` 恢复时会重新进入节点，前半段代码会再跑一遍，所以副作用必须幂等——这句话一说，面试官就知道你真踩过。

**例子 3：失败恢复**

> 一次批改要调好几次 LLM，如果第三步失败就全部重跑，成本和体验都受不了。有 checkpointer 后可以从中断的 super-step 继续。这也是我们生产环境从 `MemorySaver` 换 `AsyncPostgresSaver` 的原因。

---

## 四、面试官可能追问，提前准备

**追问 1：那 LangChain 不也能做分支吗？**

> 能，`RunnableBranch` 就是。所以我不认为“分支”是两者的分水岭。差别是 LangChain 的分支是一次性的静态选择，LangGraph 的分支可以回到之前的节点形成循环，并且每次状态都落检查点。

**追问 2：什么时候不该用 LangGraph？**

> 流程固定、几步就结束、不需要暂停恢复的时候。比如一个标准 RAG：检索、拼 Prompt、调模型、输出，用 LCEL 更轻，引入图反而增加概念和调试成本。

**追问 3：两者是什么关系？**

> LangGraph 依赖 `langchain-core`，可以直接用 LangChain 的模型、工具、Retriever；新版 LangChain 的 `create_agent` 底层也是 LangGraph。所以不是二选一，而是分层：LangChain 管能力，LangGraph 管流程。

**追问 4：为什么不自己写状态机？**

> 可以写，但等于自己实现检查点、恢复、并发分支汇合、流式事件和可视化。LangGraph 把这些做成了标准能力，而且有官方 PostgreSQL 检查点实现，和我们的技术栈对得上。

---

## 五、千万别这样说

- ❌ “LangChain 只能线性执行，不能并行/分支。”——不准确，容易被反问。
- ❌ “用了 LangGraph 就自动有记忆。”——记忆来自 checkpointer + thread_id，要配置。
- ❌ “LangGraph 比 LangChain 高级/先进。”——框架没有高低，只有适配。
- ❌ 只背“节点、边、状态”三个词，举不出项目里的例子。

---

## 六、收尾一句话

> **如果一句话总结：LangChain 让模型能力可组合，LangGraph 让有状态的流程可长期、可控地运行；我们项目复杂在“要暂停、要恢复、要人工审核”，所以选 LangGraph，但节点里的能力仍然来自 LangChain。**

这段答完，基本能覆盖“概念理解 + 项目落地 + 边界判断”三个评分点。