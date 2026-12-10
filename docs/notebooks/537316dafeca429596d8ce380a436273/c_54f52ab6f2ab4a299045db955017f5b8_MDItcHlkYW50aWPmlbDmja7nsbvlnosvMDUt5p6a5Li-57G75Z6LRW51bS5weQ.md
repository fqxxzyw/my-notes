# 05-枚举类型Enum.py 源码精讲

## 文件定位与前置知识

枚举用有限集合表示面试阶段。成员名称和传递的值分开。

对应原文件 `02-pydantic数据类型/05-枚举类型Enum.py`。以下代码块从第一行到最后一行依次给出原文。

## 为阶段定义稳定标识（L1–16）

```python
from enum import Enum


# 继承 str 和 Enum 的“双继承”写法：
# 1. Enum：提供枚举能力（成员唯一、可迭代、可用名字访问）
# 2. str：让成员本身具备字符串特性，序列化/比较时可直接当字符串用
#    （在 pydantic 模型中，字段值会输出为 "warmup" 这样的字符串，而不是枚举对象）
class InterviewStage(str, Enum):
    WARMUP = "warmup"  # 寒暄开场
    TECH_BASE = "tech_base"  # 技术基础考察
    PROJECT = "project"  # 项目经历深挖
    CLOSING = "closing"  # 反问与收尾
    FINISHED = "finished"  # 面试结束


# 打印枚举成员本身：默认显示为 “类名.成员名”
```

五个类属性定义成员。str 混入让值与字符串交互方便，代码仍可用明确的成员名做状态判断。

**分步推演**

1. 访问 WARMUP
2. 成员名为 WARMUP
3. 业务值为 warmup

## 观察成员与原始字符串（L17–20）

```python
print(InterviewStage.WARMUP)  # InterviewStage.WARMUP

# 打印成员的 value：得到定义时写的字符串值
print(InterviewStage.WARMUP.value)  # warmup
```

第一次 print 显示枚举成员，下一行 .value 显式取协议中常用的字符串。

**分步推演**

1. 打印 InterviewStage.WARMUP
2. 再打印 warmup

## 面试题

### 题 1 · `InterviewStage('warmup')`、`('WARMUP')`、`['WARMUP']` 分别得到什么？

**面试官问法。** 对 L19–24 的 `InterviewStage`，分别执行 `InterviewStage('warmup')`、`InterviewStage('WARMUP')`、`InterviewStage['WARMUP']`、`InterviewStage.WARMUP == 'warmup'`、`str(InterviewStage.WARMUP)`、`InterviewStage.WARMUP.value`。哪些成功？哪些抛异常？成员名和成员值分别在哪一步被使用？

**口述答案。** `InterviewStage('warmup')` 成功，返回 `WARMUP` 成员；`InterviewStage('WARMUP')` 失败，报 `ValueError`，因为按值查找只认小写 `warmup`；`InterviewStage['WARMUP']` 成功，按成员名查找；`InterviewStage.WARMUP == 'warmup'` 为 `True`，因为继承了 `str`；`str(InterviewStage.WARMUP)` 按本文件的输出是 `InterviewStage.WARMUP`；`.value` 是 `'warmup'`。调用语法用的是值，方括号用的是名字。

**展开推导。**

1. L19 的 `class InterviewStage(str, Enum)` 同时获得枚举能力和字符串混入。五个类属性的名字是成员名，等号右边是成员值。
2. `InterviewStage('warmup')` 走 `Enum` 的按值查找：遍历成员，找到 `value == 'warmup'` 的 `WARMUP`。`InterviewStage('WARMUP')` 找不到这个值，抛 `ValueError`。
3. `InterviewStage['WARMUP']` 走 `EnumMeta.__getitem__`，按成员名查找，大小写必须匹配。
4. `str` 混入让成员可以直接和字符串比较，`WARMUP == 'warmup'` 为真；但 `str(member)` 仍显示枚举的“类名.成员名”，要拿业务值用 `.value`。

| 表达式 | 结果 | 使用的键 |
|---|---|---|
| `InterviewStage('warmup')` | `WARMUP` | 成员值 |
| `InterviewStage('WARMUP')` | `ValueError` | 成员值（不匹配） |
| `InterviewStage['WARMUP']` | `WARMUP` | 成员名 |
| `InterviewStage.WARMUP == 'warmup'` | `True` | 字符串比较 |
| `str(InterviewStage.WARMUP)` | `InterviewStage.WARMUP` | 枚举显示 |
| `InterviewStage.WARMUP.value` | `'warmup'` | 成员值 |

**递进追问。**

**追问 1 · 收到未知字符串 `'unknown'` 时，怎样安全处理？** 用 `try: stage = InterviewStage(value) except ValueError: ...`，在边界处把未知值转成 400/422 或默认阶段。不要用 `InterviewStage[value]`，因为那是按成员名查找，输入 `'unknown'` 会报 `KeyError`，语义也不同。

**追问 2 · 为什么不用普通字符串常量？** 枚举把合法值收在一个类型里，IDE 和类型检查能发现拼写错误，遍历/比较也有固定集合；普通字符串 `'warmup'`、`'warmup '`、`'WARMUP'` 都可能混进来。枚举的代价是序列化时要取 `.value`，或者在 pydantic/JSON 层做转换。

**常见误答。** “`InterviewStage('WARMUP')` 会按成员名返回 WARMUP。” 不对，圆括号是按值查找；按名字要用方括号。这个误答在成员名和值恰好相同（例如 `A = 'A'`）时看起来成立，本文件的成员名大写、值小写，一测就暴露。

### 题 2 · 在 pydantic 模型里，`stage: InterviewStage` 接受哪些输入？

**面试官问法。** 假设有一个 `BaseModel` 字段 `stage: InterviewStage`，分别传入 `'warmup'`、`'WARMUP'`、`InterviewStage.WARMUP`、`'unknown'`。哪些能通过？如果通过，本文件注释所说的“输出为 warmup 字符串”是在什么模式下成立？`model_dump()` 和 `model_dump(mode='json')` 对枚举的处理可能有什么不同？未知值应该在哪一层拦截？

**口述答案。** `'warmup'` 和 `InterviewStage.WARMUP` 能通过；`'WARMUP'` 和 `'unknown'` 不能，pydantic 按枚举值校验，未知值会包成 `ValidationError`。本文件注释说的“输出为 `'warmup'` 字符串”对应的是 JSON 序列化；`model_dump(mode='json')` 会把枚举成员转成值 `'warmup'`，而 Python 模式的 `model_dump()` 可能保留枚举成员，具体以当前 pydantic 版本为准。未知值应在模型边界拦截，把 `ValidationError` 转成 422/400，而不是让非法字符串进入业务层。

**展开推导。**

1. `stage: InterviewStage` 的字段校验会调用枚举的按值查找；`'warmup'` 对应 `WARMUP`，直接通过；`InterviewStage.WARMUP` 已经是目标类型，也通过。
2. `'WARMUP'` 不是合法值，`'unknown'` 也不在五个值里；pydantic 捕获 `ValueError`，包装成 `ValidationError`，`loc=('stage',)`，类型通常是 `enum`。
3. 序列化时，JSON 模式输出成员值 `'warmup'`；Python 模式可能保留 `InterviewStage.WARMUP`。如果业务代码要字符串，显式取 `.value` 或用 JSON 模式，不要把两种模式的输出混用。
4. 未知值在模型构造时就失败，不会进入后续业务逻辑；这正是把枚举放进模型的价值。

| 输入 | 是否通过 | 失败类型 |
|---|---|---|
| `'warmup'` | 是 | — |
| `InterviewStage.WARMUP` | 是 | — |
| `'WARMUP'` | 否 | `ValidationError`（枚举值不匹配） |
| `'unknown'` | 否 | `ValidationError`（枚举值不匹配） |

**递进追问。**

**追问 1 · 如果希望同时接受成员名 `'WARMUP'`，要怎么做？** 默认的枚举校验只按值；要接受名字，需要自定义 `field_validator(mode='before')`，先尝试 `InterviewStage[value]`，再回退到按值查找。不要直接放宽成 `str`，否则会失去枚举的合法集合约束。

**追问 2 · 为什么不在数据库/接口层直接存字符串？** 字符串能存，但合法集合没有类型约束；枚举在模型层把集合固定下来，拼写错误在入口就失败。数据库仍可存 `.value` 字符串，读取时再由模型转回枚举，这样存储稳定、代码可读。

**常见误答。** “pydantic 会按成员名解析枚举，所以 `'WARMUP'` 也能过。” 不对，默认按值解析；成员名查找是 Python 的 `Enum[...]` 语法，不是 pydantic 的默认行为。另一个误答是“`model_dump()` 一定输出字符串”，Python 模式可能保留枚举成员，需要看模式和版本。
