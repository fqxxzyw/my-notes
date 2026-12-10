# 02-加分支（条件边）.py 源码精讲

## 文件定位与前置知识

条件边将分类标记映射到节点名。返回状态补丁的动作和选择下一个节点的动作分开。

对应原文件 `04-LangGraph/02-加分支（条件边）.py`。以下代码块从第一行到最后一行依次给出原文。

## 约定状态契约（L1–18）

```python
"""
LangGraph 条件分支（条件边）示例
流程：START → classify（分类） → 条件边路由 → concept / code / chat → END
"""

# todo 1. 定义State：Graph中流动的数据的字段
from typing import TypedDict


class HelperState(TypedDict):
    """图的状态（State）：所有节点共享、逐节点更新的一份数据"""
    question: str  # 用户的问题（输入）
    category: str  # 分类结果（路标）：to_concept to_code to_chat
    answer: str  # 最终回应（输出）


# todo 2. 创建节点
# 节点本质就是一个函数：接收当前 State，返回「要更新的字段」字典
```

question 为输入，category 作为路标，answer 保存模板输出。初始两个后者可以是空字符串。

**分步推演**

1. 输入“什么是装饰器”
2. category 与 answer 暂为空
3. 等待 classify

## 从问题写出路标（L19–33）

```python
def classify_node(state: HelperState) -> dict:
    """分类节点：根据关键词判断问题类型
    返回{"category": 分类结果（路标）}"""
    q = state["question"]  # 读取用户问题
    # 用简单关键词规则做意图分类，结果作为「路标」写进 State
    if "代码" in q or "报错" in q or "bug" in q:
        category = "to_code"  # 👈路标：指向代码助手分支
    elif "什么是" in q or "概念" in q or "原理" in q:
        category = "to_concept"  # 👈路标：指向概念解答分支
    else:
        category = "to_chat"  # 👈路标：指向闲聊分支
    return {"category": category}  # 只返回要更新的字段（局部更新，其余字段保持不变）


# 节点: 回答问题node
```

关键词按 if、elif 的先后判定，首先匹配代码组。只写 category，原 question 会继续给回答节点使用。

**分步推演**

1. “什么是装饰器”得到 to_concept
2. “这段代码报错怎么办”得到 to_code
3. “今天天气不错”得到 to_chat

## 三种后继各自产生回答（L34–55）

```python
def answer_concept_node(state: HelperState) -> dict:
    """概念解答分支：解释名词、原理类问题"""
    return {"answer": f"【概念解答】关于「{state['question']}」，它的核心思想是……"}


# 节点: 代码助手node
def answer_code_node(state: HelperState) -> dict:
    """代码助手分支：处理报错、bug、代码实现类问题"""
    return {"answer": f"【代码助手】针对「{state['question']}」，我们一步步排查……"}


# 节点: 聊天助手node
def answer_chat_node(state: HelperState) -> dict:
    """闲聊分支：兜底处理其它问题"""
    return {"answer": "【闲聊】哈哈，没问题，我们继续聊～"}


# todo 3. 创建图(构图)
from langgraph.graph import StateGraph, START, END

# todo 3.1 创建 StateGraph构建器，传入State
# 传入 State 类型，图才知道数据结构；后续节点返回的字典会合并进 State
```

两个技术分支把原问题保留在模板中，闲聊直接给固定回复。只有实际命中的分支才写 answer。

**分步推演**

1. concept 写核心思想模板
2. code 写排查模板
3. chat 写“【闲聊】哈哈，没问题，我们继续聊～”

## 登记路由与执行三次（L56–145）

```python
builder = StateGraph(HelperState)

# todo 3.2 注册节点（名字, 函数）
# 节点名是图内部的唯一标识，条件边的映射里用的就是这些名字
builder.add_node("classify", classify_node)  # 分类节点（入口节点）
builder.add_node("concept", answer_concept_node)  # 回答问题节点
builder.add_node("code", answer_code_node)  # 代码助手节点
builder.add_node("chat", answer_chat_node)  # 聊天助手节点

# todo 3.3 连边：START 开始的节点是分类节点
# 普通边（固定边）：执行完 A 之后一定执行 B
builder.add_edge(START, "classify")


# todo 3.4 定义 路由函数
def route_by_category(state: HelperState) -> str:
    """路由函数：从state中拿出category路标
    返回 to_concept to_code to_chat
    注意：路由函数本身不修改状态，只负责「读路标、返回路标」"""
    return state["category"]


# todo 3.5 连边(条件边):分类节点→路由节点，指定{路标:目标节点}映射字典
# 条件边（动态边）：执行完 source 后，先调用 path 路由函数拿到返回值，
# 再用返回值去 path_map 里查，决定下一步去哪个节点
builder.add_conditional_edges(
    source="classify",  # 起点节点：负责判断、并把路标写进 State
    path=route_by_category,  # 路由函数：从 State 中取出路标（返回字符串）
    path_map={
        # {路标:目标节点} 构成的映射字典，未命中的返回值需要额外处理
        # to_concept路标 → concept回答问题节点名
        "to_concept": "concept",
        # to_code路标 → code代码助手节点名
        "to_code": "code",
        # to_chat路标 → chat聊天助手节点名
        "to_chat": "chat",
    },
)

# todo 3.6 连边：节点 → 结束
# 每条分支执行完后都直接走到 END，图执行结束
builder.add_edge("concept", END)  # 回答问题节点 结束后就结束
builder.add_edge("code", END)  # 代码助手节点 结束后结束
builder.add_edge("chat", END)  # 聊天助手节点 结束后结束

# todo 4. 编译成可执行的图
# compile() 会校验图结构（如是否有孤立节点、路标是否都有映射），返回可调用的对象
graph = builder.compile()

# todo 5. 运行：传入初始 State，拿回最终 State
# 试三种不同的问题，观察走了不同分支
# 注意：初始 State 要把所有字段都给全，避免节点读取时出现 KeyError
for q in ["什么是装饰器", "这段代码报错怎么办", "今天天气不错"]:
    result = graph.invoke(
        {"question": q, "category": "", "answer": ""}  # 初始状态（输入）
    )
    print(f"➡️ 问题：{q}\n  "
          f"→ 分类：{result['category']}\n　"  # 分类结果（实际走的路标）
          f"→ 回应：{result['answer']}\n")  # 最终答案（输出）

'''
完整流程
1. 用户输入：question = "什么是装饰器"
   ↓
2. 进入 START → "classify" 节点
   ↓
3. classify_node 执行：
   发现含"什么是" → category = "to_concept" （👈 路标）
   返回 {"category": "to_concept"}，State 更新
   ↓
4. 添加条件边 add_conditional_edges 触发：
   调用 route_by_category(state) 路由函数
   读取 state["category"] → 返回 "to_concept"（👈 路标）
   ↓
5. 查 path_map 路标和节点名的映射字典：
   path_map["to_concept"] → "concept"
   所以下一步去 "concept" 节点
   ↓
6. answer_concept_node 执行：
   返回 {"answer": "【概念解答】关于「什么是装饰器」，它的核心思想是……"}
   ↓
7. add_edge("concept", END) → 结束
   ↓
8. 最终 State：
   {
     "question": "什么是装饰器",
     "category": "to_concept",
     "answer": "【概念解答】关于「什么是装饰器」，它的核心思想是……"
   }
'''
```

先登记节点。route_by_category 读取分类刚写入的值，path_map 将标记映射为后继，再由各后继连 END。循环每次从独立状态开始。

**分步推演**

1. to_concept 命中 concept 并打印概念回应
2. to_code 命中 code 并打印排查回应
3. to_chat 命中 chat 并打印闲聊回应

## 面试题

### 题 1 · 一个问题同时含“什么是”和“代码”，走哪条分支？

**面试官问法。** 保持 L43–54 的 `classify_node` 不变，把 L158 的第一个问题改成“什么是代码报错”。`category` 会写成什么？条件边最终进入哪个节点？`result['answer']` 是概念模板还是代码模板？如果把 `if/elif` 的顺序改成先判断“什么是/概念/原理”，结果会怎样？

**口述答案。** 会走代码分支。`classify_node` 先检查 `"代码" in q or "报错" in q or "bug" in q`，这个问题同时命中“代码”和“报错”，第一个 `if` 成立，`category='to_code'`；`route_by_category` 返回这个路标，`path_map` 把它映射到 `code` 节点，所以答案是代码模板。如果把概念判断放到前面，同一个问题会先命中“什么是”，变成 `to_concept`，走概念模板。分类结果取决于 `if/elif` 的先后，不是“匹配得更多”或“语义更强”。

**展开推导。**

1. L48 的第一个条件用 `or` 连接“代码”“报错”“bug”；只要任意一个子串出现就成立。“什么是代码报错”同时包含“代码”和“报错”，所以命中。
2. 因为这是 `if/elif` 链，后面的“什么是/概念/原理”分支不会再检查；`category` 被写成 `to_code`，函数返回 `{"category": "to_code"}`。
3. L131–143 的条件边调用 `route_by_category`，它只返回 `state["category"]`，即 `to_code`；`path_map["to_code"]` 是 `"code"`，所以下一步执行 `answer_code_node`。
4. `answer_code_node` 在 L79 读取原问题，拼出代码模板；最终 answer 是代码排查话术，不是概念解释。

| if/elif 顺序 | 输入“什么是代码报错” | category | 走到的节点 |
|---|---|---|---|
| 代码组在前（原码） | 先命中代码组 | `to_code` | `code` |
| 概念组在前 | 先命中概念组 | `to_concept` | `concept` |

**递进追问。**

**追问 1 · 输入“什么是 bug？”会走哪边？** 仍然走代码组，因为第一个条件里有 `"bug" in q`，它在概念组的“什么是”之前命中。这说明关键词分类对顺序非常敏感：同一个问题只要多一个关键词，就可能改变路由。

**追问 2 · 怎样让分类更符合语义，而不是被关键词顺序左右？** 可以把规则改成显式的优先级/打分（例如“报错/bug”优先于“什么是”），或把分类交给 LLM/分类器，并给低置信度结果设计兜底。无论用哪种，都要把“分类结果”和“路由映射”放在一起测试，避免出现未映射的路标。

**常见误答。** “同时命中多个关键词时，会选匹配数量最多的分支。” 不会，代码是第一个命中的 `if` 直接返回；匹配数量不参与比较。这个误答在只有一个关键词命中时看起来成立。

### 题 2 · 路由函数返回 `path_map` 里没有的值，会怎样？

**面试官问法。** L121–125 的 `route_by_category` 直接返回 `state["category"]`，L131–143 的 `path_map` 只有 `to_concept`、`to_code`、`to_chat` 三个键。如果分类节点因为改代码返回了 `"to_other"`，或者路由函数直接返回节点名 `"code"` 而不是路标 `"to_code"`，条件边会怎么处理？如果路由函数在返回前顺手改了 `state["category"]`，这个修改会写回 State 吗？

**口述答案。** `path_map` 里没有的返回值无法解析成目标节点，条件边会报错（具体异常类型取决于 LangGraph 版本），不会静默走到某个默认分支。返回 `"code"` 也不行，因为 `path_map` 的键是路标 `to_*`，节点名是值；键值不能混用。路由函数应该只读 State、返回一个已映射的路标，不应该在函数里修改 State；即使修改了，也不应该依赖它被持久化。

**展开推导。**

1. L131–143 的 `add_conditional_edges` 在 `classify` 之后调用 `path` 函数，拿到一个字符串，再用这个字符串去 `path_map` 查目标节点。
2. 如果返回值不在 `path_map` 的键里，LangGraph 找不到下一个节点，只能报错；它不会自动把返回值当节点名，也不会自动走 `END`。所以分类结果和映射必须保持同一套词汇。
3. `route_by_category` 的职责是“读路标、返回路标”。它返回 `state["category"]`，不写 State；如果它改成 `state["category"]="to_chat"; return "to_chat"`，这个赋值可能只影响当前 Python 对象，不经过图的状态更新通道，不能当成正式写入。
4. 设计上应保证 `classify_node` 的所有可能返回值都在 `path_map` 里；如果未来会新增分类，先把映射补齐，或显式处理未知值。

| 路由返回值 | `path_map` 是否有 | 结果 |
|---|---|---|
| `to_concept` | 有 | 进入 `concept` |
| `to_code` | 有 | 进入 `code` |
| `to_chat` | 有 | 进入 `chat` |
| `to_other` | 无 | 找不到目标，报错 |
| `code`（节点名） | 无（键是 `to_code`） | 找不到目标，报错 |

**递进追问。**

**追问 1 · 怎样给未知分类做兜底？** 在 `classify_node` 里把所有未知情况归到 `to_chat`，或在路由函数里把未知值映射到 `to_chat`；同时保留日志，方便发现规则漏了哪些输入。不要依赖 `path_map` 自动兜底，因为它没有“默认键”。

**追问 2 · 如果 `path_map` 省略，只写 `add_conditional_edges("classify", route_by_category)`，会怎样？** 这时路由函数的返回值通常会被当作目标节点名；如果返回的是 `to_code`，而图里没有名为 `to_code` 的节点，仍然会失败。要么让路由函数直接返回已注册的节点名，要么保留 `path_map` 做显式映射，二者不要混用。

**常见误答。** “路由函数返回什么，图就跳到同名节点，不需要映射。” 在本文件的写法里，`path_map` 明确把路标映射为节点名；返回 `to_code` 不会自动变成 `code`。这个误答在路标和节点名恰好相同（例如都叫 `code`）时看起来成立。

## 验证记录

项目虚拟环境实跑，分类、条件分支及历史输出符合文中的推演。
