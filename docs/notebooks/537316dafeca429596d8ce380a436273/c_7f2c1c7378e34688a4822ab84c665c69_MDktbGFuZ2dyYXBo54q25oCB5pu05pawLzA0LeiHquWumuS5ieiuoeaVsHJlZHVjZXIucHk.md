# 04-自定义计数reducer.py 源码精讲

## 文件定位与前置知识

自定义 reducer 是字段合并函数，节点可以提交增量而不用计算最终总值。

对应原文件 `09-langgraph状态更新/04-自定义计数reducer.py`。以下代码块从第一行到最后一行依次给出原文。

## 声明计数规则及节点增量（L1–16）

```python
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END



class CounterState(TypedDict):
    def add(old: int, new: int) -> int:
        # 自定义 Reducer：把新旧值相加
        return old + new
    # count 字段的合并方式 = 相加
    count: Annotated[int, add]

def step(state: CounterState) -> dict:
    return {"count": 1} # 每个节点只「贡献」+1

# 构图器
```

add(old,new) 把当前计数与写入量相加。Annotated 将 add 挂到 count，step 每次只贡献1。

**分步推演**

1. 假设旧值2
2. 节点返回 {'count':1}
3. 合并后值3

## 把三个增量串起来（L17–30）

```python
builder = StateGraph(CounterState)
# 画点
builder.add_node("a", step)
builder.add_node("b", step)
builder.add_node("c", step)
# 画线连点
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("b", "c")
builder.add_edge("c", END)
# 交付图
graph = builder.compile()

print(graph.invoke({"count": 0}))
```

a、b、c 按固定边执行，共用 step。初始 count 来自 invoke 的0。每次更新后才进入下一个节点。

**分步推演**

1. 0 加1得到1
2. 1 加1得到2
3. 2 加1得到3
4. 打印 {'count': 3}

## 面试题

### 题 1 · 为什么初始 0 经过三个节点最后是 3？

**面试官问法。** L17–30 的图按 `a → b → c` 串行执行，三个节点都绑定 `step`，`step` 返回 `{"count": 1}`，`count` 的 reducer 是 `add(old, new) = old + new`。用 `{"count": 0}` 调用 `graph.invoke(...)`，最终 `count` 是多少？如果去掉 `Annotated`，只写 `count: int`，最终是多少？如果保留 reducer，但 `step` 改成返回 `{"count": state["count"] + 1}`，最终是多少？

**口述答案。** 原码最终是 3：0+1=1，1+1=2，2+1=3。去掉 reducer 后，三个节点都把 `count` 覆盖成 1，最终是 1。保留 reducer 且 `step` 返回当前值加 1 时，最终是 7：第一轮 0+1=1，第二轮旧值 1 加新值 2 得 3，第三轮旧值 3 加新值 4 得 7；每轮把旧值又加了一次。

**展开推导。**

1. L22 的 `count: Annotated[int, add]` 把自定义 `add` 挂到字段上；每次节点提交 `{"count": 1}`，LangGraph 调用 `add(old, 1)`，而不是覆盖。
2. 初始 0：a 提交 1，reducer 得 0+1=1；b 看到 1，提交 1，得 1+1=2；c 看到 2，提交 1，得 2+1=3。
3. 去掉 reducer 后，默认规则是覆盖：a 写 1，b 写 1，c 写 1，最终 1；每个节点的“贡献”互相覆盖。
4. 如果 `step` 返回 `state["count"] + 1`，节点提交的不再是增量 1，而是“旧值+1”；reducer 又把它和旧值相加，等于把旧值计算了两次，所以增长为 1、3、7。

| 配置 | 每步提交 | 合并结果 |
|---|---|---|
| reducer + 返回 1 | 1, 1, 1 | 0→1→2→3 |
| 无 reducer + 返回 1 | 1, 1, 1 | 1（覆盖） |
| reducer + 返回 old+1 | 1, 2, 4 | 0→1→3→7 |

**递进追问。**

**追问 1 · 如果初始 `count=10`，原码最终是多少？** 13：10+1=11，11+1=12，12+1=13。reducer 只负责把旧值和新值相加，初始值会保留在累计结果里；它不会把计数重置为 0。

**追问 2 · 如果三个节点改成并行 fan-out，结果还是 3 吗？** 有 reducer 时，三个节点都读初始 0、都提交 1，reducer 会把三个增量合并；具体合并顺序/次数由 LangGraph 的超步机制决定，结果通常仍是 3，但不能假设它和串行完全一样。没有 reducer 时，三个写入同一超步会冲突，可能报错或只保留一个。要验证并行行为，必须实际跑图。

**常见误答。** “有 reducer 时，节点返回的值就是最终值。” 不对，reducer 会把返回值当作“新值”与旧值合并；最终值由 reducer 决定，不是节点返回值本身。这个误答在只有单个节点时看起来成立，因为旧值 0 加新值 1 恰好等于返回值。

### 题 2 · `add` 写在 TypedDict 类体里，它算一个字段吗？

**面试官问法。** L17–22 的 `CounterState` 类体里定义了 `def add(old, new): return old + new`，下面才是 `count: Annotated[int, add]`。`add` 会成为 State 的一个字段吗？为什么它能被 `Annotated` 引用？如果把 `add` 改成 `return old - new`，或者让它抛异常，图会怎样？reducer 必须是 LangGraph 内置函数吗？

**口述答案。** `add` 不是字段，它没有类型注解，只是类命名空间里的一个函数对象；`Annotated[int, add]` 把它作为元数据附加到 `count` 上。改成 `old - new` 后，合并语义变成减法，初始 0 经过三个节点会得到 -3（0-1、-1-1、-2-1）。如果 reducer 抛异常，状态更新失败，图不会正常返回。reducer 不必须是内置函数，任何接受 `(old, new)` 并返回合并值的可调用对象都可以。

**展开推导。**

1. `TypedDict` 的字段由带类型注解的类属性决定；`def add(...)` 没有注解，不会被当成字段。
2. 类体执行时，`add` 被绑定在类命名空间里；`Annotated[int, add]` 在定义 `count` 时引用这个函数对象，把它存进字段元数据。
3. LangGraph 读取 `Annotated` 的元数据，把 `add` 当作 reducer 调用；它不关心函数定义在哪里，只关心签名和返回值。
4. 如果把函数体改成减法，合并结果随之改变；如果函数抛异常，reducer 调用失败，当前状态更新无法完成。reducer 应该是纯函数、可重复调用，不要在里做 I/O 或修改外部状态。

| `add` 实现 | 初始 0 经三步 | 说明 |
|---|---|---|
| `old + new` | 3 | 原码 |
| `old - new` | -3 | 减法语义 |
| 抛异常 | 图失败 | 状态更新中断 |

**递进追问。**

**追问 1 · 可以直接用 `operator.add` 替代这个 `add` 吗？** 可以，`operator.add(old, new)` 对两个 int 就是相加，和原码等价。自定义函数的价值在于能表达更复杂的合并逻辑，例如“取最大值”“按 ID 合并”“带边界检查的累加”；简单相加用内置函数更短。

**追问 2 · reducer 需要满足什么条件？** 至少应接受两个参数（旧值、新值）并返回合并值；最好是纯函数、对相同输入稳定，不要依赖执行顺序之外的全局状态。如果 reducer 有副作用，重试/并行/检查点恢复时可能重复执行，导致难以排查的问题。

**常见误答。** “`add` 会成为 `CounterState` 的一个字段，所以最终结果里会有 `add`。” 不会，它没有注解，不是字段；最终 State 只有 `count`。另一个误答是“reducer 只能用 LangGraph 提供的函数”，实际上自定义函数就是本文件的写法。

## 验证记录

项目虚拟环境实跑，覆盖、合并及计数输出符合文中的推演。追加写入示例的末行确实抛出 TypeError。
