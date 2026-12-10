# 03-langgraph记忆.py 源码精讲

## 文件定位与前置知识

reducer 合并消息字段，checkpointer 保存状态快照。两者分别决定如何累计与下次从哪里恢复。

对应原文件 `04-LangGraph/03-langgraph记忆.py`。以下代码块从第一行到最后一行依次给出原文。

## 用消息 ID 解释累积规则（L1–29）

```python
# ==========================================================
# LangGraph 记忆（Memory）示例
# 目标：让同一个 thread_id 的多轮对话能够「记住」历史消息
# ==========================================================
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages
from langgraph.checkpoint.memory import MemorySaver
from langchain_core.messages import HumanMessage, AIMessage


# todo 1. 定义State：聊天记录
class ChatState(TypedDict):
    '''
    聊天记录
    1. messages: Annotated[list, add_messages]
        messages是个list，其中的元素是「追加」而非「覆盖」
    2. typing.Annotated 给类型贴附加规则
        Annotated[基础类型, 规则函数1, 规则函数2...]
    3. langgraph.graph.message.add_messages：具体的规则函数
        LangGraph内置状态归约函数，作用是原类型中的元素由覆盖改成追加
    4. 普通的定义方式，默认覆盖：
        messages: list
    '''
    messages: Annotated[list, add_messages]  # 消息列表，新消息追加而非覆盖


# todo 2. 创建节点：AI回复节点
# 节点本质是「函数」：入参是当前 State，返回值是「要更新到 State 的字段」
```

Annotated 把 add_messages 附给 messages。不同 ID 的新消息追加，重复 ID 可更新旧消息。

**分步推演**

1. 空历史加入 HumanMessage('你好')
2. 节点读取的列表已有1条

## 读取最新输入和历史长度（L30–41）

```python
def reply_node(state: ChatState) -> dict:
    # 取最后一条用户消息（列表末尾即为最新消息）
    last_user_msg = state["messages"][-1].content
    # 看看记住了几条（借助 checkpointer，这里能拿到历史消息）
    history_count = len(state["messages"])
    # 构造AI回复：最后一条用户消息 + 当前历史消息总数
    reply = f"我收到了「{last_user_msg}」（当前历史共 {history_count} 条消息）"
    # 返回的新消息会被「追加」到 messages（由 add_messages 规则决定）
    return {"messages": [AIMessage(content=reply)]}


# todo 3. 创建图
```

最后一项的 content 是本轮输入。计算历史数在追加 AI 回复之前，因此日志数比本轮结束后的列表长度少一。

**分步推演**

1. 首轮看到1条
2. 返回“我收到了「你好」（当前历史共 1 条消息）”
3. 合并后2条

## 将两次调用接到同一线程（L42–86）

```python
builder = StateGraph(ChatState)  # 以 ChatState 作为状态结构的图构建器
# todo 3.1. 注册节点：AI回复节点（节点名 "reply" -> 函数 reply_node）
builder.add_node("reply", reply_node)
# todo 3.2. 连边：START节点 是 reply AI回复节点
builder.add_edge(START, "reply")
# todo 3.3. 连边：reply AI回复节点 是END节点
builder.add_edge("reply", END)

# todo 4. 创建图，并绑定记忆
# checkpointer 指定记忆存储器
# MemorySaver() 内存记忆存储器（进程重启后记忆丢失，生产环境可换数据库实现）
graph = builder.compile(checkpointer=MemorySaver())

# todo 5. 构造同一对话的标识
# configurable：固定key名，接收配置
# thread_id：固定key名，对话标识（相同 thread_id 视为同一段对话，可共享记忆）
config = {"configurable": {"thread_id": "user-1"}}

# todo 6.1 第一次对话
graph.invoke(
    input={"messages": [HumanMessage(content="你好")]},
    config=config
)

config = {"configurable": {"thread_id": "user-1"}}  # 再次使用同一 thread_id，复用历史
# todo 6.2 第二次对话
result = graph.invoke(
    input={"messages": [HumanMessage(content="还记得我刚说了啥吗")]},
    config=config  # 传入配置
)
# todo 7. 输出结果
# print(result)
# print(result['messages'])
for m in result["messages"]:
    # print(type(m))
    # type(m).__name__ 获取消息类型的名字str
    print(f"{type(m).__name__}: {m.content}")

'''
弄清楚下边4个属性：
__name__：模块的名字，直接运行脚本时值为 "__main__"，被 import 时值为模块文件名。
__file__：当前模块的 .py 文件路径（绝对或相对，取决于启动方式）。
__main__：不是属性，是一个字符串常量——当你直接 python xxx.py 运行时，该模块的 __name__ 就等于 "__main__"，所以 if __name__ == "__main__": 的意思就是"只有直接运行时才执行，被 import 时不执行"。
__dict__：对象身上所有属性组成的字典，obj.x 本质上就是 obj.__dict__["x"]。
'''
```

reply 是唯一节点，MemorySaver 保存图状态。config 的 user-1 给两次 invoke 同一恢复入口，模块顶层直接运行。

**分步推演**

1. 首轮 Human 和 AI 共2条
2. 第二轮加入“还记得我刚说了啥吗”，节点见3条
3. 追加含“当前历史共 3 条消息”的回复，总计4条，循环打印四条内容

## 面试题

### 题 1 · 同一 `thread_id` 调用两次，第二条回复里的历史数是多少？

**面试官问法。** L97–107 用同一个 `thread_id="user-1"` 连续调用两次：第一次输入 `HumanMessage("你好")`，第二次输入 `HumanMessage("还记得我刚说了啥吗")`。每次 `reply_node` 看到的 `len(state["messages"])` 分别是多少？第二次回复的文本是什么？最终 `result["messages"]` 有几条？如果把第二次的 `thread_id` 改成 `"user-2"`，或者把 `compile(checkpointer=...)` 里的 checkpointer 去掉，结果会怎样？

**口述答案。** 第一次节点看到 1 条消息，回复“我收到了「你好」（当前历史共 1 条消息）”，追加后共 2 条。第二次同一线程先把新的 Human 追加到已有的 2 条后面，节点看到 3 条，回复“我收到了「还记得我刚说了啥吗」（当前历史共 3 条消息）”，再追加 AI，最终 4 条。换成 `user-2` 时没有历史，节点只看到新的 1 条，最终 2 条。去掉 checkpointer 时，每次 invoke 都从输入开始，第二次也只看到 1 条，不会记住第一次。

**展开推导。**

1. L89 的 `builder.compile(checkpointer=MemorySaver())` 让图在每次 invoke 后保存状态；L94 的 `thread_id` 是恢复入口。
2. 第一次 invoke 输入 1 条 Human；`add_messages` 把它放进 `messages`；`reply_node` 在追加 AI 之前读取列表，所以 `history_count=1`。
3. 节点返回 `{"messages": [AIMessage(...)]}`，`add_messages` 追加，检查点保存 2 条。
4. 第二次同一 `thread_id`，检查点先恢复 2 条，再把新的 Human 追加成 3 条；节点看到 3，回复里写 3，再追加 AI，最终 4 条。
5. 换 `thread_id` 时检查点里没有这个线程的历史，只从本次输入开始；没有 checkpointer 时，状态不跨 invoke 保存，行为相同。

| 调用 | 线程 | 节点看到的条数 | 回复中的历史数 | 最终条数 |
|---|---|---|---|---|
| 第一次 | user-1 | 1 | 1 | 2 |
| 第二次 | user-1 | 3 | 3 | 4 |
| 第二次 | user-2 | 1 | 1 | 2 |
| 第二次（无 checkpointer） | — | 1 | 1 | 2 |

**递进追问。**

**追问 1 · 为什么回复里写 3，而不是最终的 4？** `reply_node` 在 L57 先算 `history_count`，此时 AI 回复还没追加；L61 返回的新消息是在这之后才由 `add_messages` 合并的。所以计数比最终列表少 1。这是“读取时机”造成的，不是计数错误。

**追问 2 · 第二次 invoke 传 `{"messages": []}` 会怎样？** 检查点恢复的 2 条仍在，空的输入列表不会追加新消息；`reply_node` 会读最后一条（上一轮的 AI 回复）并再回复一次，`history_count=2`，最终变成 3 条。节点假设“最后一条一定是用户消息”，在这个输入下不成立，可能答非所问。

**常见误答。** “同一 `thread_id` 会自动把两次输入拼起来，不需要 checkpointer。” 不对，拼接来自 checkpointer 保存的状态；没有 checkpointer，第二次 invoke 看不到第一次。这个误答在只调用一次时无法验证。

### 题 2 · `add_messages` 遇到重复的消息 ID 会怎样？

**面试官问法。** L36 用 `Annotated[list, add_messages]` 声明 messages。假设第一次传入 `HumanMessage(content="你好", id="m1")`，第二次又传入 `HumanMessage(content="你好 again", id="m1")`，同一个 `thread_id`。第二次是追加成两条，还是更新原来那条？最终 `messages` 有几条？如果第二次的内容相同但 `id` 不同，或者根本不传 `id`，结果又是什么？

**口述答案。** 相同 `id` 会更新/替换原来那条消息，而不是追加，所以列表长度不增加；第二次的 content 会覆盖 `m1` 对应的内容。`id` 不同（或没有 `id`）时，`add_messages` 按新消息追加，列表变长。它按消息 ID 做去重/更新，不是按 content 去重。

**展开推导。**

1. L36 的 `add_messages` 是 LangGraph 的消息 reducer；它在合并新列表时检查每条消息的 `id`。
2. 第一次 `id="m1"` 进入列表，检查点保存。第二次同 `id="m1"`，reducer 找到已有消息，用新内容更新它，而不是在末尾再加一条。
3. 如果第二次 `id="m2"`，没有匹配，直接追加；如果消息没有 `id`，无法匹配已有消息，也按新消息处理（具体行为取决于 LangChain 是否为它生成 ID）。
4. 节点里的 `len(state["messages"])` 因此可能不变，但最后一条的内容已经变了；依赖“长度增长”判断新消息会出错。

| 第二次消息 | 与已有 `m1` 的关系 | 列表长度 | 结果 |
|---|---|---|---|
| `id="m1"` | 相同 ID | 不变 | 更新原消息 |
| `id="m2"` | 不同 ID | +1 | 追加 |
| 无 `id` | 无法匹配 | 通常 +1 | 追加 |

**递进追问。**

**追问 1 · 为什么这个行为对“历史条数”有影响？** `reply_node` 用 `len(messages)` 算历史数；如果第二轮更新了旧消息而不是追加，长度可能仍是 1 或 2，回复里的数字就不会按“轮次”增长。把“消息条数”当成“对话轮数”本来就不稳，尤其是同 ID 更新、删除或空输入时。

**追问 2 · 怎样保证每轮都追加？** 给每条新消息生成唯一 ID（或让框架生成），不要复用上一轮的 ID；如果确实要更新某条历史消息，才复用它的 ID。业务上要区分“追加新消息”和“修订旧消息”两种语义。

**常见误答。** “`add_messages` 会按 content 去重，所以重复说‘你好’不会增加条数。” 不对，它主要按 `id` 判断；相同内容但不同 ID 仍会追加。这个误答在消息恰好没有 ID、又只观察内容时容易产生。

## 验证记录

项目虚拟环境实跑，分类、条件分支及历史输出符合文中的推演。
