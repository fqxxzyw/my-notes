# 04-类型对象字典转换.py 源码精讲

## 文件定位与前置知识

区分经过校验的对象、普通 Python 字典和 JSON 文本。

对应原文件 `02-pydantic数据类型/04-类型对象字典转换.py`。以下代码块从第一行到最后一行依次给出原文。

## 建立模型并导出（L1–18）

```python
from pydantic import BaseModel, Field


# 继承 BaseModel，定义数据模型
class Student(BaseModel):
    name: str = Field(description="姓名")  # 必填字段，附带字段说明
    age: int = Field(default=18, description="年龄")  # 选填字段，未传时默认 18


# 创建模型对象（实例化时可做类型转换/校验）
s = Student(name="小明", age=20)

# 模型 → 字典：model_dump() 转成普通 Python 字典
d = s.model_dump()
print(d)  # {'name': '小明', 'age': 20}
print(type(d))  # <class 'dict'>

# 字典 → 模型：一个字典想变成 BaseModel 类型对象，可以直接解包传入
```

字段规则集中在 Student。传入小明与年龄20后，用 model_dump 导出已有验证结果，得到映射。

**分步推演**

1. 构造 Student
2. 读取导出结果 {'name':'小明','age':20}
3. type 为 dict

## 从映射构造新模型（L19–21）

```python
data = {"name": "小红", "age": 22}
s2 = Student(**data)  # 字典 → 模型（注意键名必须与字段名一致）
print(s2.name)  # 小红
```

双星号把字典条目展开为关键字，新构造会再次应用字段规则。

**分步推演**

1. data 的 name='小红', age=22
2. 展开给 Student
3. 输出小红

## 面试题

### 题 1 · 改了 `model_dump()` 的结果，原模型会变吗？

**面试官问法。** L25 得到 `d = s.model_dump()`，`type(d)` 是 `dict`。现在执行 `d['age'] = 99`、`d['name'] = '小红'`，再打印 `s.age` 和 `s.name`。原模型会跟着变吗？如果把 `s` 换成带嵌套子模型的例子，改 `d` 里嵌套字典的字段，原模型会变吗？`model_dump()` 和 `model_dump_json()` 返回的东西有什么不同？

**口述答案。** 不会。`model_dump()` 返回一个新的普通字典，`d` 和 `s` 是两套数据；改 `d` 的顶层字段不会回写 `s`。嵌套模型也会被递归转换成新的字典，改嵌套字典同样不会回写原模型。`model_dump()` 默认返回 Python 对象（dict/list 等），`model_dump_json()` 返回 JSON 字符串；`model_dump(mode='json')` 返回的是“JSON 兼容的 Python 结构”，但仍是 dict，不是字符串。

**展开推导。**

1. L22 的 `s = Student(name='小明', age=20)` 是一个已经通过校验的模型实例，字段值存在实例内部。
2. L25 的 `model_dump()` 遍历字段，生成一个新的 `dict`；标量值被复制，嵌套模型被递归转换成 dict/list。它不是把 `s.__dict__` 直接暴露出去。
3. 因此 `d['age'] = 99` 只改新字典；`s.age` 仍是 20。要改模型，应该用 `s.age = 99`（默认不校验赋值，除非配置 `validate_assignment=True`），或用 `model_copy(update=...)`。
4. `model_dump_json()` 在 `model_dump()` 的基础上做 JSON 序列化，返回 `str`；它适合直接写入 HTTP 响应或文件。`model_dump(mode='json')` 则把 datetime、UUID、Enum 等转换成 JSON 兼容值，但返回值仍是 Python 容器。

| 表达式 | 返回类型 | 是否原模型 | 典型用途 |
|---|---|---|---|
| `s.model_dump()` | `dict` | 新数据 | 业务层处理 |
| `s.model_dump(mode='json')` | `dict`（JSON 兼容值） | 新数据 | 再交给 `json.dumps` |
| `s.model_dump_json()` | `str` | 新字符串 | 直接响应/落盘 |

**递进追问。**

**追问 1 · `Student(**d)` 之后，改 `d` 会影响新模型吗？** 不会，`**d` 把键值展开成构造参数，新模型在构造时重新校验并保存自己的字段值；之后改 `d` 只是改原字典。反过来，改新模型的字段也不会回写 `d`。

**追问 2 · 为什么不能直接把 `s` 当字典用？** `BaseModel` 支持属性访问，不支持 `s['age']` 这种下标访问（默认）。要按字典用，可以 `model_dump()`；要保留模型能力（校验、嵌套、序列化），就继续用对象。两者不要混着改，否则容易出现“改了副本以为改了原对象”的 bug。

**常见误答。** “`model_dump()` 返回的是 JSON 字符串。” 默认不是，它返回 Python 字典；要字符串用 `model_dump_json()`。另一个误答是“改 `d` 会回写模型”，`model_dump()` 是导出，不是视图。

### 题 2 · 字典里多一个键、少一个键，`Student(**data)` 分别怎样？

**面试官问法。** 保持 L16–18 的 `Student` 不变，分别用三个字典构造：`{"name": "小红", "age": 22, "email": "x@example.com"}`、`{"age": 22}`、`{"name": "小红", "age": "22"}`。哪些成功？多出来的 `email` 会怎样？少 `name` 报什么？字符串年龄会变成什么？如果 `data` 是一个 JSON 字符串而不是字典，`Student(**data)` 还能用吗？

**口述答案。** 第一个成功，`email` 默认被忽略（pydantic v2 默认 `extra='ignore'`），模型里没有这个字段；第二个失败，`name` 必填报 `missing`；第三个成功，`age='22'` 被解析成整数 22。`Student(**data)` 要求 `data` 是映射（dict）；如果 `data` 是 JSON 字符串，`**` 不能展开字符串，应该用 `Student.model_validate_json(data)`。

**展开推导。**

1. `**data` 在调用时把字典的键展开成关键字参数，所以键名必须和字段名匹配；`email` 不是 `Student` 的字段。
2. pydantic v2 的 `BaseModel` 默认 `extra='ignore'`，未知键被忽略，不报错；如果希望拒绝，配置 `model_config = ConfigDict(extra='forbid')`，此时 `email` 会报 `extra_forbidden`。
3. 缺 `name` 时，字段没有默认值，报 `missing`；`age` 有默认 18，但本例传了 `'22'`，按非严格 int 解析成 22。
4. `**data` 只接受映射；JSON 字符串是 `str`，展开会变成字符位置参数（或直接报错），不是键值对。JSON 文本要用 `model_validate_json`，它会先解析再校验。

| 输入 | 结果 | 关键原因 |
|---|---|---|
| 多 `email` | 成功，忽略 email | 默认 `extra='ignore'` |
| 缺 `name` | 失败 | `name` 必填，`missing` |
| `age='22'` | 成功，age=22 | 非严格 int 解析 |
| `data` 是 JSON 字符串 | `Student(**data)` 不适用 | `**` 需要映射 |

**递进追问。**

**追问 1 · 如何让多出来的键直接报错？** 在模型里写 `model_config = ConfigDict(extra='forbid')`，这样 `email` 会出现在 `ValidationError` 里，`loc=('email',)`，类型 `extra_forbidden`。如果希望保留额外键，用 `extra='allow'`，它们会进入 `model_extra`，但这会削弱模型的结构约束。

**追问 2 · `Student.model_validate_json('{"name":"小红","age":22}')` 和 `Student(**json.loads(...))` 有什么区别？** 前者直接在 JSON 解析层面校验，少一次中间 dict，且能处理 JSON 的字节/字符串输入；后者要先 `json.loads` 成 dict，再展开。两者最终都会走字段校验，但错误位置和性能略有差别；处理外部 JSON 时优先用 `model_validate_json`。

**常见误答。** “`Student(**data)` 会把字典原样塞进模型，不做校验。” 不对，构造仍然走完整的字段校验和类型转换；`age='22'` 会变 22，缺 `name` 会失败。另一个误答是“`model_dump()` 的结果可以直接 `json.dumps`”，遇到 datetime、UUID、Enum 等类型时，默认的 Python 模式可能不能直接序列化，需要 `mode='json'`。
