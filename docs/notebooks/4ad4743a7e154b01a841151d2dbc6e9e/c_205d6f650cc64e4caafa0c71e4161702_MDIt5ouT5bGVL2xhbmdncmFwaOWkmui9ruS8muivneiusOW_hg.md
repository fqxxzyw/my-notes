这个问题分三层：**记忆存在哪里、多轮怎么接上、上下文太长怎么裁**。很多人只答“用 MemorySaver”，面试官会继续追问裁剪，所以要一起准备。

------

# 一、先分清三种“记忆”

LangGraph 里说的记忆，其实是三类不同的东西：

| 类型         | 存什么                   | 用什么                                     | 生命周期            |
| ------------ | ------------------------ | ------------------------------------------ | ------------------- |
| 短期会话记忆 | 当前对话的消息、中间状态 | Checkpointer                               | 一个 `thread_id` 内 |
| 长期用户记忆 | 用户偏好、画像、历史结论 | Store（`InMemoryStore` / `PostgresStore`） | 跨会话              |
| 业务事实     | 试卷、简历、面试记录     | 自己的业务表                               | 永久                |

关键区别：

- **Checkpointer 存的是“图执行到哪了 + 当前 State”**，不是给你做用户画像的。
- **Store 存的是“跨 thread 的键值记忆”**，按 namespace 隔离。
- **业务表存的是“事实”**，比如面试报告，不能只存在 checkpoint 里。

------

# 二、多轮对话的最小实现

## 1. State 里用 `add_messages`

```
from typing import Annotated, TypedDict
from langgraph.graph.message import add_messages
from langchain_core.messages import AnyMessage

class InterviewState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    stage: str
    student_id: str
```

`add_messages` 是 reducer，作用有两个：

- 新消息**追加**，不是覆盖；
- 按消息 `id` **去重和更新**，同 id 的消息会被替换。

## 2. 编译时挂 checkpointer

```
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

async with AsyncPostgresSaver.from_conn_string(DB_URL) as saver:
    await saver.setup()
    graph = builder.compile(checkpointer=saver)

    config = {"configurable": {"thread_id": f"interview:{student_id}:{session_id}"}}
    result = await graph.ainvoke(
        {"messages": [{"role": "user", "content": "开始面试"}]},
        config,
    )
```

## 3. 下一轮只要复用同一个 `thread_id`

```
await graph.ainvoke(
    {"messages": [{"role": "user", "content": "我的项目用了 RAG"}]},
    config,
)
```

框架会：

1. 按 `thread_id` 加载上次 checkpoint；
2. 把新消息按 reducer 合并进 `messages`；
3. 从上次中断或结束的位置继续执行；
4. 每个 super-step 再写一次 checkpoint。

## 4. 读取和修改历史

```
state = await graph.aget_state(config)
history = [c async for c in graph.aget_state_history(config)]

# 手工修正状态（比如教师改了评分）
await graph.aupdate_state(config, {"stage": "technical"})
```

------

# 三、记忆到底存在哪

## 本地 vs 生产

```
# 本地：进程重启就丢
from langgraph.checkpoint.memory import MemorySaver
saver = MemorySaver()

# 生产：PostgreSQL
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
saver = AsyncPostgresSaver.from_conn_string(DB_URL)
```

生产要注意：

- **不同 State schema 不要共用一个 saver**，msgpack 序列化会冲突；
- checkpointer 表会持续增长，要有清理或归档策略；
- checkpoint 存的是状态快照，**不要往里塞大文件、图片二进制**，存路径；
- `thread_id` 要带租户和用户信息，恢复前做归属校验。

## 长期记忆用 Store

```
from langgraph.store.memory import InMemoryStore

store = InMemoryStore()

# 写入：按 namespace 隔离
await store.aput(
    ("users", student_id),
    "profile",
    {"weak_topics": ["Spring IOC"], "level": "中级"},
)

# 读取
item = await store.aget(("users", student_id), "profile")
```

生产可以换 `PostgresStore`，用法相同。适合存“这个学生上次面试暴露的薄弱点”这类跨会话信息。

------

# 四、多轮对话裁剪策略

上下文不可能无限增长，常见有六种策略：

| 策略         | 做法                      | 优点               | 缺点                        | 适用               |
| ------------ | ------------------------- | ------------------ | --------------------------- | ------------------ |
| 固定条数     | 只保留最近 N 条           | 简单、可预测       | 可能丢掉关键早期信息        | 短对话、客服       |
| Token 预算   | 按 token 数从后往前保留   | 控制成本准确       | 仍可能丢信息                | 大多数生产场景     |
| 摘要压缩     | 旧消息总结成一段          | 保留语义、省 token | 有信息损失、多一次 LLM 调用 | 长对话、面试       |
| 删除指定消息 | 用 `RemoveMessage` 精确删 | 可控               | 要自己判断删哪些            | 工具结果、冗余消息 |
| 结构化抽取   | 把事实写进 State 字段     | 最省 token、可查询 | 只保留要点                  | 面试、批改         |
| 语义筛选     | 按相关性挑历史消息        | 保留相关内容       | 实现复杂、不稳定            | 长文档问答         |

## 1. 固定条数 / Token 预算

LangChain 提供现成的 `trim_messages`：

```
from langchain_core.messages import trim_messages
from langchain_core.messages.utils import count_tokens_approximately

trimmed = trim_messages(
    messages,
    max_tokens=2000,
    strategy="last",                 # 从最新往回保留
    token_counter=count_tokens_approximately,
    include_system=True,             # 系统提示永远保留
    start_on="human",                # 从人类消息开始，避免截断半轮
    allow_partial=False,
)
```

要点：

- `include_system=True`，否则系统提示可能被裁掉；
- `start_on="human"`，避免保留一条孤立的 AI 消息；
- **不要拆散 tool_call 和 tool_result**，否则模型接口会报错；
- 裁剪后仍要保证最后一条是用户消息或完整轮次。

## 2. 摘要压缩

思路是“滚动摘要 + 最近窗口”：

```
class State(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    summary: str

async def summarize_node(state: State):
    old = state["messages"][:-6]          # 只总结较早的消息
    recent = state["messages"][-6:]       # 最近 3 轮原样保留

    new_summary = await llm.ainvoke(
        f"已有摘要：{state['summary']}\n"
        f"请合并以下对话，保留事实、结论和待办：\n{old}"
    )

    # 清空旧消息，只留摘要 + 最近窗口
    return {
        "summary": new_summary.content,
        "messages": [RemoveMessage(id=REMOVE_ALL_MESSAGES), *recent],
    }
```

要点：

- 摘要要**保留事实**（分数、结论、承诺），不要保留寒暄；
- 原始全文仍要落业务表，摘要只用于喂模型；
- 摘要本身也会变长，需要二次压缩。

## 3. 精确删除

```
from langchain_core.messages import RemoveMessage
from langgraph.graph.message import REMOVE_ALL_MESSAGES

# 删一条
return {"messages": [RemoveMessage(id=msg_id)]}

# 全清（通常配合摘要）
return {"messages": [RemoveMessage(id=REMOVE_ALL_MESSAGES), summary_msg]}
```

适合删掉大段工具返回、重复的系统提示、无效重试消息。

## 4. 结构化抽取（面试场景最推荐）

不要把所有对话都塞进 `messages`，而是把关键事实写进 State：

```
class InterviewState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    stage: str
    qa_pairs: list[dict]          # 已问问题和回答要点
    weak_points: list[str]
    summary: str
```

模型调用时只带：

- 系统提示；
- 当前阶段；
- 最近 2~3 轮原文；
- 已抽取的问答要点。

这样即使对话很长，上下文也可控。

## 5. 语义筛选

对历史消息做 embedding，按与当前问题的相似度保留 Top K。适合“用户突然问很早之前提过的东西”，但实现复杂、成本高，一般作为补充，不作为主策略。

------

# 五、项目里的落地建议

## 模拟面试 Agent

- `messages` 保留最近 3 轮原文；
- 把“已问问题、回答要点、薄弱点、当前阶段”放进结构化字段；
- 完整对话另存业务表，用于生成最终报告；
- 报告生成时再读全文，不依赖 checkpoint。

## 智能问答 Agent

- 保留最近 6 条消息 + 一段摘要；
- RAG 检索到的 chunk 不要写进 `messages`，只在当前轮使用；
- 多轮指代（“它”“上面那个”）靠最近窗口解决。

## 试卷批改 Agent

- 批改本身不是多轮对话，不需要长期 `messages`；
- 教师审核意见用结构化字段存，不用对话历史；
- `interrupt` 前后避免重复调用 LLM。

## Token 预算示例

```
系统提示        500
对话摘要        500
最近 3 轮      1500
检索资料       2000
预留输出       1000
─────────────────
合计约         5500 tokens
```

先定预算，再决定裁多少，而不是“超了就随便删”。

------

# 六、常见坑

1. **只配了 checkpointer，没传 thread_id**，等于没记忆。
2. **messages 没有 add_messages reducer**，每轮都被覆盖。
3. **裁剪把 tool_call 和 tool_result 拆开**，调用直接报错。
4. **把大文件、base64 图片塞进 State**，checkpoint 迅速膨胀。
5. **以为 checkpoint 就是长期记忆**，换一个 `thread_id` 就什么都没有。
6. **摘要丢了关键事实**，后面追问时模型答非所问。
7. **checkpoint 表不清理**，半年后数据库几个 GB。

------

**一句话总结：**

> **多轮对话靠 thread_id + checkpointer 把 messages 接起来；长期记忆靠 Store 或业务表；上下文控制靠“最近窗口 + 摘要 + 结构化抽取”组合，而不是无限往 State 里堆。**

