# 03-追加写入的本质.py 源码精讲

## 文件定位与前置知识

Annotated 允许在状态类型上附加 reducer。operator.add 针对实际操作数类型决定如何相加。

对应原文件 `09-langgraph状态更新/03-追加写入的本质.py`。以下代码块从第一行到最后一行依次给出原文。

## 选择列表拼接规则（L1–11）

```python
import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class ChatS(TypedDict):
    # 关键：用operator.add作为合并规则 → 列表会「拼接」而不是「覆盖」
    messages: Annotated[list, operator.add]

def add_one(state: ChatS) -> dict:
    return {"messages": ["新消息"]}

```

messages 上的元数据告诉图用 operator.add 合并旧列表与补丁。节点只产生增量，避免重复历史。

**分步推演**

1. 输入两条旧消息
2. add_one 返回 [新消息]
3. 拼接后长度为3

## 执行图并观察类型约束（L12–23）

```python
builder = StateGraph(ChatS)
builder.add_node("n", add_one)
builder.add_edge(START, "n")
builder.add_edge("n", END)
graph = builder.compile()

print(graph.invoke({"messages": ["历史1", "历史2"]}))

import operator

print(operator.add(1, 2))
print(operator.add(1, 'str'))
```

编译后先输出三条消息。下方重复导入 operator，是独立的 Python 运算演示。整数加整数有效，整数加字符串没有兼容语义。

**分步推演**

1. 打印 ['历史1','历史2','新消息'] 所在的状态字典
2. 打印3
3. 末句 TypeError，进程异常退出

## 面试题

### 题 1 · 为什么这次历史没有被覆盖？

**面试官问法。** L16–18 的 `messages: Annotated[list, operator.add]` 给字段挂了 reducer；`add_one` 仍返回 `{"messages": ["新消息"]}`。用 `{"messages": ["历史1", "历史2"]}` 调用 L42 的 `graph.invoke(...)`，最终 `messages` 是什么？如果 `add_one` 返回的是字符串 `"新消息"` 而不是列表，会发生什么？如果同样的增量再提交一次，会去重吗？

**口述答案。** 最终是 `["历史1", "历史2", "新消息"]`，三条。`operator.add` 会把旧列表和新列表相加，所以节点只提交增量也能保留历史。返回字符串时，reducer 会尝试 `list + str`，抛 `TypeError`，状态更新失败。同样的增量再提交一次会再拼一次，产生重复项；`operator.add` 不做 ID 去重。

**展开推导。**

1. L18 的 `Annotated[list, operator.add]` 把 `operator.add` 作为 `messages` 字段的合并函数；LangGraph 不再用默认覆盖，而是调用 `operator.add(old, new)`。
2. 初始 `messages` 是 `["历史1", "历史2"]`；节点返回 `["新消息"]`；reducer 计算 `["历史1", "历史2"] + ["新消息"]`，得到三条。
3. `operator.add` 是通用加法：两个列表相加是拼接，两个整数相加是算术和，列表加字符串没有定义，会抛 `TypeError`。所以 reducer 的操作数类型必须匹配。
4. 它没有消息 ID 的概念，重复提交同一个列表会得到重复元素；需要按 ID 去重/更新时，应该用 `add_messages`，而不是 `operator.add`。

| 节点返回 | reducer 计算 | 结果 |
|---|---|---|
| `["新消息"]` | 旧列表 + 新列表 | 三条 |
| `"新消息"` | `list + str` | `TypeError` |
| 同一个 `["新消息"]` 再提交 | 三条 + 一条 | 四条（重复） |

**递进追问。**

**追问 1 · 单条消息能不能直接传字符串？** 不能，reducer 的旧值是列表，`operator.add` 要求两边都是可拼接的同类；传 `["新消息"]` 这样的单元素列表，才能和旧列表相加。类型不匹配时，错误发生在状态合并阶段，不是节点函数内部。

**追问 2 · 如果初始 `messages` 是元组，会怎样？** `operator.add(tuple, list)` 也不兼容，可能抛 `TypeError`；reducer 不做自动类型转换。状态字段的初始值、节点返回值、reducer 期望的操作数类型要三者一致，否则在运行时才暴露。

**常见误答。** “`operator.add` 会按消息内容或 ID 去重。” 不会，它只是普通的 `+`；重复项会原样保留。这个误答在只提交一次增量时看不出来。

### 题 2 · `operator.add(1, 2)` 和 `operator.add(1, "str")` 说明什么？

**面试官问法。** L46–47 打印 `operator.add(1, 2)` 和 `operator.add(1, 'str')`。两次分别输出什么？为什么第二个会失败？如果把 `operator.add` 用在 `count: Annotated[int, operator.add]` 上，节点每次返回 `{"count": 1}`，它和列表拼接是同一套逻辑吗？

**口述答案。** `operator.add(1, 2)` 输出 `3`；`operator.add(1, "str")` 抛 `TypeError`，因为整数和字符串没有定义加法。`operator.add` 是通用加法，具体行为由操作数类型决定：两个 int 是算术和，两个 list 是拼接，两个 str 是字符串拼接。用在 `count` 上时，旧值和新值都是 int，所以 reducer 做的是数值相加，和列表拼接共用同一个函数，但语义不同。

**展开推导。**

1. `operator.add(a, b)` 等价于 `a + b`，它不关心字段名，也不关心“追加”还是“计数”；行为完全由 `a`、`b` 的类型决定。
2. `1 + 2` 是整数加法，得到 3；`1 + "str"` 没有兼容的 `__add__`/`__radd__`，Python 抛 `TypeError`。
3. 在 `Annotated[list, operator.add]` 中，旧值和新值都是 list，所以是拼接；在 `Annotated[int, operator.add]` 中，两边都是 int，所以是求和。
4. 同一个 reducer 可以服务不同字段，只要该字段的旧值、新值类型与 reducer 的操作匹配；类型不匹配时，错误在合并阶段出现。

| 表达式 | 结果 | 原因 |
|---|---|---|
| `operator.add(1, 2)` | `3` | 整数加法 |
| `operator.add(["a"], ["b"])` | `["a","b"]` | 列表拼接 |
| `operator.add(1, "str")` | `TypeError` | int 与 str 不支持 `+` |

**递进追问。**

**追问 1 · 如果 `count` 字段用 `operator.add`，节点返回 `{"count": 1}` 三次，最终是多少？** 初始 0 时是 3：0+1、1+1、2+1，每次 reducer 把旧值和新值相加。它和 `04-自定义计数reducer.py` 的 `add(old, new) = old + new` 等价，只是用了内置函数。

**追问 2 · 什么时候不该用 `operator.add`？** 需要按消息 ID 去重/更新时，用 `add_messages`；需要“取最大值”“合并字典”等非加法语义时，写自定义 reducer。不要为了复用 `operator.add` 而把不兼容的类型塞进同一个字段。

**常见误答。** “`operator.add` 只用于列表拼接。” 不对，它对 int、str、list 等都按 `+` 的语义工作；本文件用它做列表 reducer，只是其中一种用法。另一个误答是“`1 + 'str'` 会自动转成字符串 `'1str'`”，Python 不会做这种隐式转换。

## 验证记录

项目虚拟环境实跑，覆盖、合并及计数输出符合文中的推演。追加写入示例的末行确实抛出 TypeError。
