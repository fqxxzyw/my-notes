# 01-BaseModel.py 源码精讲

## 文件定位与前置知识

BaseModel 用注解在构造时解析和验证数据。普通 Python 类型注解本身不负责转换。

对应原文件 `02-pydantic数据类型/01-BaseModel.py`。以下代码块从第一行到最后一行依次给出原文。

## 接受可以解析的年龄（L1–18）

```python
from pydantic import BaseModel


# 自定义数据类型（数据模型）
# 继承 BaseModel 后，类中的字段注解会被 pydantic 解析为数据模型
class Student(BaseModel):
    name: str  # 字符串
    age: int  # 整数


# 用关键字参数创建实例
s = Student(name="小明", age='18')
print(s.name)  # 小明：读取字段值
# 自动转换数据类型：字符串 '18' 被转换成整数 18
print(s.age, type(s.age))  # 18 <class 'int'>
print(s)  # name='小明' age=18：重写了 __str__，输出字段内容

# 导入 ValidationError，用于捕获数据校验失败时抛出的异常
```

Student 的 name 和 age 无默认值。构造时 age 来自字符串 '18'，默认非严格整数解析把它变为18，读取属性时已经是 int。

**分步推演**

1. 构造小明对象
2. 输出“小明”和 18 <class 'int'>
3. 模型表示 name='小明' age=18

## 捕获不能解析的年龄（L19–32）

```python
from pydantic import BaseModel, ValidationError


class Student(BaseModel):
    name: str
    age: int


try:
    # 传入无法转换为整数的字符串 "十八"，pydantic 会校验失败并抛出 ValidationError
    Student(name="小刚", age="十八")  # "十八" 无法转成整数
except ValidationError as e:
    # 打印详细的校验错误信息
    print(e)
```

第二个 Student 是新类，同名绑定被替换。给它传“十八”会在 age 处失败，except 捕获模型校验异常，前一个实例不受影响。

**分步推演**

1. 校验 name='小刚'
2. 年龄解析失败
3. 打印 age 的错误信息

## 面试题

### 题 1 · `age='18'` 能过，`age='十八'` 为什么过不了？

**面试官问法。** 保持 L17–19 的 `Student` 不变，分别用下面四组输入构造对象：`age=18`、`age='18'`、`age='十八'`、`age=None`。哪些能构造成功？成功时 `s.age` 的值和类型是什么？失败时异常在哪一行抛出，`Student` 对象还会存在吗？

**口述答案。** `age=18` 和 `age='18'` 成功，`s.age` 都是整数 `18`；`'18'` 在默认的非严格模式下被解析成 `int`。`age='十八'` 和 `age=None` 失败，构造 `Student(...)` 时抛 `ValidationError`，对象不会创建。`name` 仍然按 `str` 校验，但本例四个输入都给了合法姓名。

**展开推导。**

1. L17–19 的类继承 `BaseModel`，字段注解 `age: int` 会被 pydantic 转成校验规则。普通 Python 类的 `age: int` 注解本身不会在运行时转换，差别就在 `BaseModel`。
2. 构造 L23 的 `Student(name="小明", age='18')` 时，pydantic 先看 `age` 的目标类型是 `int`，再尝试把字符串 `'18'` 解析成整数，得到 `18`。L26 的 `type(s.age)` 因此是 `int`，不是 `str`。
3. 传 `'十八'` 时，字符串无法解析为整数，pydantic 收集到 `age` 字段的 `int_parsing` 错误，抛出 `ValidationError`。构造表达式没有返回对象，L54 的 `except` 才能接住它。
4. 传 `None` 时，`int` 不接受 `None`，同样在 `age` 处报错；如果字段声明为 `Optional[int]`，`None` 才会被接受。

| 输入 | 是否成功 | `s.age` | 失败位置 |
|---|---|---|---|
| `18` | 是 | `18`（int） | — |
| `'18'` | 是 | `18`（int） | — |
| `'十八'` | 否 | 无对象 | `age` 的 `int_parsing` |
| `None` | 否 | 无对象 | `age` 的 `int_type` |

**递进追问。**

**追问 1 · 如何拒绝字符串 `'18'`，只接受真正的整数？** 用 `StrictInt`，或在字段上写 `age: int = Field(strict=True)`。严格模式下 `'18'` 不再被解析，直接报错；`18` 仍然通过。要注意这会同时改变 JSON 输入的行为：很多客户端把数字发成字符串，严格模式会让它们失败。

**追问 2 · 如何拒绝负数？** `int` 本身允许负数，需要额外约束，例如 `age: int = Field(ge=0)`，或 `Annotated[int, Field(ge=0)]`。`ge=0` 只限制取值范围，不会阻止 `'18'` 的字符串解析；两个需求要分别配置。

**常见误答。** “Python 写了 `age: int` 就会自动把 `'18'` 转成 `18`。” 不对，普通类的注解只是元数据，运行时不校验也不转换；是 `BaseModel` 在构造时做了这件事。另一个误答是“`'十八'` 会被转成 0 或 None”，实际上它会直接让构造失败。

### 题 2 · `ValidationError` 里到底有几个错误？

**面试官问法。** 构造 `Student(name=None, age='十八')`，同时让 `name` 和 `age` 都不合法。pydantic 会只报第一个错误，还是两个都报？`e.errors()` 里的 `loc`、`type`、`input` 分别是什么？如果只想快速失败，能不能配置成遇到第一个错误就停？

**口述答案。** 默认会收集两个字段的错误，`e.errors()` 是一个列表，通常先出现 `name` 的 `string_type`，再出现 `age` 的 `int_parsing`；每项都有 `loc` 指向字段名，`type` 是错误类别，`input` 是原始输入。对象不会被创建。pydantic 默认按字段收集错误，不是只报第一个；如果业务要求快速失败，可以在模型层寻找当前版本支持的快速失败配置，或自己逐字段校验，不能把“只报第一个”当成默认行为。

**展开推导。**

1. `BaseModel.__init__` 在构造时对每个字段执行校验，把错误累积到一个列表，而不是遇到第一个就返回。
2. `name=None` 对 `str` 字段是 `string_type`；`age='十八'` 是 `int_parsing`。`loc` 分别是 `('name',)` 和 `('age',)`。
3. 所有字段校验结束后，如果错误列表非空，pydantic 抛出 `ValidationError`；因此 `Student(...)` 没有返回值，调用方拿不到半成品对象。
4. `e.errors()` 的每项是字典，包含 `type`、`loc`、`msg`、`input` 等键；`str(e)` 则是给人看的汇总文本。

| 字段 | 输入 | `loc` | `type` |
|---|---|---|---|
| name | `None` | `('name',)` | `string_type` |
| age | `'十八'` | `('age',)` | `int_parsing` |

**递进追问。**

**追问 1 · 如果只想报第一个错误，能直接改 `ValidationError` 吗？** 不能，异常对象是结果，不是配置入口。要在模型层寻找当前 pydantic 版本支持的快速失败配置，或在边界处先校验一个字段。无论哪种方式，都不要依赖“错误列表里一定只有一项”。

**追问 2 · 捕获 `ValidationError` 后，能拿到原始输入吗？** 能，`e.errors()` 每项的 `input` 保存了该字段收到的原始值；但不要把整个 `errors()` 原样返回给外部，里面可能包含敏感输入。对外通常只返回字段路径和错误类别。

**常见误答。** “`ValidationError` 只包含第一个失败字段。” 默认不是；pydantic 会尽量收集所有字段的错误，方便一次性告知调用方。这个误答在只有单个字段出错时看起来成立。
