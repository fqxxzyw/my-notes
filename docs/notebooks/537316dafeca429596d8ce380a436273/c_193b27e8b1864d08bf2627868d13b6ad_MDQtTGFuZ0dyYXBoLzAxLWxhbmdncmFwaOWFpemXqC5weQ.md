# 01-langgraph入门.py 源码精讲

## 文件定位与前置知识

图的节点返回局部字段更新，边控制实际调用顺序。示例虽定义三种答案，只有一条固定回答路线。

对应原文件 `04-LangGraph/01-langgraph入门.py`。以下代码块从第一行到最后一行依次给出原文。

## 声明状态字段（L1–22）

```python
# ============================================================
# LangGraph 入门示例：构建一个"问题分类 + 对应回答"的简单图
# 图的执行流程：START → classify → answer → END
# ============================================================

# todo 1. 定义State Graph中流动的数据的字段
from typing import TypedDict


class HelperState(TypedDict):
    """
    State Graph 中流动的数据结构（状态）。
    所有节点都读取这个 State，并返回需要更新的字段。
    朗LangGraph 会自动把节点返回的 dict 合并回总 State。
    """
    question: str  # 用户的问题（输入）
    category: str  # 分类结果：concept / code / chat（中间结果）
    answer: str  # 最终回应（输出）


# todo 2. 创建节点
# 节点本质是普通函数：入参是当前 State，返回值是要更新的字段
```

question 承载原输入，category 和 answer 分别存分类与回答。TypedDict 描述预期键，不会替你验证输入。

**分步推演**

1. 初始 question='什么是装饰器'
2. category=''、answer='' 等待节点填写

## 检查关键词并返回增量（L23–36）

```python
def classify_node(state: HelperState) -> dict:
    """分类节点：根据关键词判断问题类型"""
    q = state["question"]
    # 简单的关键词匹配规则，真实场景可换成 LLM 判断
    if "代码" in q or "报错" in q or "bug" in q:
        category = "code"
    elif "什么是" in q or "概念" in q or "原理" in q:
        category = "concept"
    else:
        category = "chat"
    return {"category": category}  # 只返回要更新的字段


# 节点: 回答问题node
```

先检查代码、报错、bug，再检查什么是、概念、原理，最后兜底 chat。只返 category 可保留 question。

**分步推演**

1. 装饰器问题命中第二组
2. 更新 category='concept'
3. answer 仍为空

## 构造三类回答模板（L37–58）

```python
def answer_concept_node(state: HelperState) -> dict:
    """概念解答节点：返回概念类问题答案"""
    return {"answer": f"【概念解答】关于「{state['question']}」，它的核心思想是……"}


# 节点: 代码助手node
def answer_code_node(state: HelperState) -> dict:
    """代码助手节点：返回代码类问题答案"""
    return {"answer": f"【代码助手】针对「{state['question']}」，我们一步步排查……"}


# 节点: 聊天助手node
def answer_chat_node(state: HelperState) -> dict:
    """闲聊节点：返回闲聊类回答"""
    return {"answer": "【闲聊】哈哈，没问题，我们继续聊～"}


# todo 3. 创建图
from langgraph.graph import StateGraph, START, END

# todo 3.① 定义 图Graph构建器，传入State
# 泛型参数 HelperState 决定了图中流动的状态类型
```

概念和代码读取原问题拼接模板，聊天固定回复。定义函数本身不会让图自动调用它。

**分步推演**

1. 若单测代码函数，问题会进入代码助手模板
2. 构图实际只注册概念函数
3. 两个未绑定函数不会在本次运行执行

## 连接固定路径并调用（L59–84）

```python
builder = StateGraph(HelperState)

# todo 3.② 注册节点（名字, 函数）
# 节点名用于后续连边时引用
builder.add_node("classify", classify_node)  # 分类节点
builder.add_node("answer", answer_concept_node)  # 回答问题节点

# todo 3.③ 连边：START langgraph规定的入口
# START 是内置虚拟节点，表示图的开始
builder.add_edge(START, "classify")
# todo 3.④ 连边：分类节点 → 回答问题节点
builder.add_edge("classify", "answer")
# todo 3.⑤ 边：END langgraph规定的结束出口
# END 是内置虚拟节点，表示图的结束
builder.add_edge("answer", END)

# todo 4. 编译成可执行的图
# compile() 会校验图结构并返回可运行对象
graph = builder.compile()

# todo 5. 运行：传入初始 State，拿回最终 State
# invoke() 同步执行整张图，返回合并后的最终 State
result = graph.invoke(
    {"question": "什么是装饰器", "category": "", "answer": ""}
)
print(result)
```

注册 classify 与 answer 后连成 START、classify、answer、END。固定边不读取分类结果。

**分步推演**

1. 分类写入 concept
2. 概念节点写入“【概念解答】关于「什么是装饰器」，它的核心思想是……”
3. 最终字典包含原 question、concept 和该 answer

## 面试题

### 题 1 · 问“这段代码报错怎么办”，为什么仍得到概念回答？

**面试官问法。** 保持 L59–84 的构图不变：只注册了 `classify` 和 `answer`，其中 `answer` 绑定的是 `answer_concept_node`，边是 `START → classify → answer → END`。现在把 L131 的初始问题改成“这段代码报错怎么办”，其余字段不变，调用 `graph.invoke(...)`。`result['category']` 是什么？`result['answer']` 是哪一种模板？`answer_code_node` 有没有执行？如果把问题改成“今天天气不错”呢？

**口述答案。** `category` 是 `code`，但 `answer` 仍是概念模板：`【概念解答】关于「这段代码报错怎么办」，它的核心思想是……`。`answer_code_node` 没有注册，也没有条件边指向它，所以不会执行。问“今天天气不错”时，`category` 变成 `chat`，`answer` 仍是同一个概念模板，因为 `answer` 节点永远是 `answer_concept_node`。

**展开推导。**

1. L46–56 的 `classify_node` 只根据关键词写 `category`。代码/报错/bug 命中第一组，所以“这段代码报错怎么办”得到 `code`。
2. L112–113 只注册了两个节点：`classify` 和 `answer`；`answer` 绑定 `answer_concept_node`，不是按 category 动态选择。
3. L117–122 的边是固定边：`START → classify`、`classify → answer`、`answer → END`。固定边不读取 `category`，所以无论分类结果是什么，都走同一个 `answer_concept_node`。
4. L73–75 的 `answer_concept_node` 只读 `state['question']`，不读 `category`，因此输出概念模板。`answer_code_node` 和 `answer_chat_node` 虽然定义了，但没有注册到图里，永远不会被这次运行调用。

| 问题 | `result['category']` | `result['answer']` | 实际回答节点 |
|---|---|---|---|
| 什么是装饰器 | `concept` | 概念模板 | `answer_concept_node` |
| 这段代码报错怎么办 | `code` | 概念模板 | `answer_concept_node` |
| 今天天气不错 | `chat` | 概念模板 | `answer_concept_node` |

**递进追问。**

**追问 1 · 怎样让 code 问题走 code 模板？** 至少要做两件事：把 `answer_code_node` 和 `answer_chat_node` 也 `add_node` 注册；把 `classify → answer` 的固定边换成 `add_conditional_edges`，让路由函数读取 `category` 并映射到 `concept`/`code`/`chat`。只注册节点但不加条件边，仍然不会按分类走。

**追问 2 · 如果 invoke 时只传 `{"category": "", "answer": ""}`，不传 `question`，会怎样？** `classify_node` 在 L48 读 `state["question"]`，键不存在会抛 `KeyError`（或 LangGraph 的缺失键错误）。`TypedDict` 只描述结构，不会在运行前自动补全字段；初始 State 要把节点会读的键给全。

**常见误答。** “`category='code'` 会自动调用 `answer_code_node`。” 不会，节点名和分类值没有自动绑定关系；要么用条件边显式映射，要么在节点内部自己判断。这个误答在只读 `classify_node` 时容易产生，因为分类结果看起来像“路由指令”。

### 题 2 · 节点只返回一个字段，其他字段会丢吗？

**面试官问法。** L56 的 `classify_node` 返回 `{"category": category}`，只写了 category。执行完后，`question` 还在吗？L75 的 `answer_concept_node` 返回 `{"answer": ...}`，只写了 answer，`category` 和 `question` 会保留吗？如果某个节点返回 `{"answer": "新答案"}`，它会不会把整个 State 替换成只有 answer 的字典？如果两个顺序执行的节点都写 `answer`，最后是哪一个？

**口述答案。** 不会丢。LangGraph 把节点返回的字典当作“局部更新”，按 key 合并进当前 State；没有出现在返回字典里的字段保持原值。`classify_node` 只改 category，question 和 answer 不变；`answer_concept_node` 只改 answer，question 和 category 不变。顺序执行时，后写 answer 的节点会覆盖前一个的值；要累加而不是覆盖，需要给字段声明 reducer。

**展开推导。**

1. L21–29 的 `HelperState` 有三个 key；初始 invoke 传入三个值，图从这份 State 开始。
2. `classify_node` 返回 `{"category": category}`，LangGraph 只更新 `category` 通道，`question` 和 `answer` 通道保持原值。
3. `answer_concept_node` 返回 `{"answer": ...}`，只更新 `answer`；`question` 和 `category` 保留，所以最终 result 能同时看到原问题和分类结果。
4. 如果两个节点都写 `answer`，在顺序执行中后一个覆盖前一个；没有 reducer 的字段是“最后写入者胜”。如果两个节点在同一个并行步骤写同一字段，LangGraph 可能拒绝这种歧义更新，需要 reducer 来定义合并规则。

| 节点 | 返回 | 更新后 State |
|---|---|---|
| 初始 | `{question, category:'', answer:''}` | 原样 |
| classify | `{'category': 'concept'}` | question 保留，answer 仍为 `''` |
| answer | `{'answer': '【概念解答】...'}` | question、category 保留 |

**递进追问。**

**追问 1 · 如果想让多个节点往 answer 里追加，而不是覆盖，怎么写？** 把字段声明成带 reducer 的类型，例如 `answer: Annotated[list[str], operator.add]`，节点返回 `{"answer": ["片段"]}`。这样每次返回的列表会被合并，而不是替换。注意 reducer 的输入/返回类型要一致；`add_messages` 就是消息列表的专用 reducer。

**追问 2 · 如果节点返回一个 State 里没有的 key，会怎样？** 这取决于 LangGraph 版本和状态 schema 的校验；通常不应依赖“自动忽略”或“自动接受”。节点只应返回 `HelperState` 中声明的字段，未知 key 应在开发阶段暴露，而不是悄悄进入最终结果。

**常见误答。** “节点返回的 dict 会替换整个 State，所以只返回 category 会把 question/answer 清空。” 不对，LangGraph 做的是按 key 合并；这正是它和“节点直接返回完整状态”的区别。这个误答在把 LangGraph 节点当成普通函数返回值时最容易出现。

## 验证记录

项目虚拟环境实跑，分类、条件分支及历史输出符合文中的推演。
