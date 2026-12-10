# 02-Field.py 源码精讲

## 文件定位与前置知识

Field 可提供字段说明、默认值和约束。工厂在每次需要默认值时调用。

对应原文件 `02-pydantic数据类型/02-Field.py`。以下代码块从第一行到最后一行依次给出原文。

## 必填和缺省（L1–18）

```python
from pydantic import BaseModel, Field


# 用户资料模型：演示必填字段与可选字段的写法
class UserProfile(BaseModel):
    # Field 的 description 用于描述字段含义（会体现在 JSON Schema 中）
    name: str = Field(description="用户姓名")  # 必填：没有默认值
    phone: str = Field(default="", description="手机号")  # 可选：有默认值，未传时为空字符串
    age: int = Field(default=18, description="年龄")  # 可选：未传时默认为 18


# 只传 name，其余字段使用默认值
print(UserProfile(name='刘海柱'))

from pydantic import BaseModel, Field


# 文章模型：演示可变默认值应使用 default_factory
```

UserProfile 的 name 只有描述，没有默认值。phone 与 age 给出了明确缺省值。

**分步推演**

1. 只传刘海柱
2. 补空手机号、18岁
3. 输出 name='刘海柱' phone='' age=18

## 给每个实例独立列表（L19–30）

```python
class Article(BaseModel):
    title: str = Field(description="标题")
    tags: list[str] = Field(
        default_factory=list,  # 正确写法：每次实例化时调用工厂函数，生成新的空列表
        # default_factory=[],   # 错误写法：默认值应为可调用对象，而不是列表实例
        description="标签列表"
    )


# 不传 tags，默认得到一个空列表
a = Article(title="Python 入门")
print(a.tags)  # [] 默认是一个空列表
```

title 来自调用参数。tags 缺省时调用 list 工厂，而非将 list() 的结果当作工厂复用。

**分步推演**

1. 创建 Python 入门
2. tags=[]
3. 若再创建另一实例，改第一篇标签不会改第二篇

## 面试题

### 题 1 · 省略、显式 None、传字符串，三种写法分别走哪条路？

**面试官问法。** L16–20 的 `UserProfile` 中，`name` 必填，`phone` 默认空字符串，`age` 默认 18。分别构造 `UserProfile(name='刘海柱')`、`UserProfile(name='刘海柱', phone=None)`、`UserProfile(name='刘海柱', age='18')`、`UserProfile(phone='123')`。哪些成功？成功时各字段是什么？`Field(description=...)` 会不会检查手机号格式？

**口述答案。** 只传 name 成功，phone 取默认 `''`，age 取默认 `18`；显式 `phone=None` 失败，因为 `phone` 是 `str`，不是 `Optional[str]`；`age='18'` 成功并转成整数 18；只传 phone 失败，因为 `name` 没有默认值。`description` 只是字段说明，会进入 JSON Schema，不参与格式校验；手机号格式要额外写 `pattern` 或校验器。

**展开推导。**

1. L18 的 `name: str = Field(description=...)` 没有 `default`，所以是必填；省略 `name` 时，pydantic 报 `missing`。
2. L19 的 `phone: str = Field(default="", ...)` 有默认值，省略时用 `''`；显式传 `None` 时，字段类型仍是 `str`，`None` 不通过，报 `string_type`。默认值只在“没有提供”时生效，不会把显式 `None` 当成省略。
3. L20 的 `age: int = Field(default=18, ...)` 省略时用 18；传 `'18'` 时按非严格模式解析成 18，和 `BaseModel` 的规则一致。
4. `description` 被写进模型元数据和 JSON Schema，供文档/前端使用；它不改变校验逻辑。要检查手机号，应该用 `Field(pattern=r'^1\d{10}$')`，或写 `field_validator`。

| 调用 | 结果 | 关键原因 |
|---|---|---|
| `UserProfile(name='刘海柱')` | 成功，phone=''，age=18 | 缺省字段取默认值 |
| `UserProfile(name='刘海柱', phone=None)` | 失败 | `str` 不接受 None |
| `UserProfile(name='刘海柱', age='18')` | 成功，age=18 | 非严格 int 解析 |
| `UserProfile(phone='123')` | 失败 | name 必填，报 missing |

**递进追问。**

**追问 1 · 怎样让 `phone=None` 也合法？** 把类型改成 `Optional[str]` 或 `str | None`，并给默认值 `None`：`phone: str | None = Field(default=None, ...)`。这样省略和显式 None 都会得到 None；如果业务要求“空字符串表示没填”，则保持 `str` 并在校验器里把 None 转成 `''`，不要混用两种语义。

**追问 2 · 怎样让手机号必须是 11 位数字？** 用 `Field(pattern=r'^1\d{10}$')`，或在 `field_validator('phone')` 里做更复杂的检查。`description` 仍然只是说明文字，不能替代约束。注意 `pattern` 对空字符串也会生效；如果 `phone` 允许为空，要先决定空值是否跳过校验。

**常见误答。** “`Field(description='手机号')` 会顺便校验手机号格式。” 不会，`description` 只写文档；真正的规则要靠类型、`pattern`、`min_length`/`max_length` 或校验器。另一个误答是“显式传 None 和省略字段一样，都会用默认值”，只有字段类型允许 None 时才成立。

### 题 2 · `default_factory=list` 和 `default_factory=[]` 差在哪？

**面试官问法。** L43–49 的 `Article` 用 `default_factory=list` 给 `tags` 生成空列表。把这一行改成注释里的 `default_factory=[]`，类定义或实例化时会发生什么？如果改成普通的 `tags: list[str] = []`，两个 `Article` 实例的 `tags` 会是同一个列表吗？请用 `id()` 或修改其中一个来验证。

**口述答案。** `default_factory=list` 正确：每次实例化都调用一次 `list`，得到新的空列表，两个实例的 `tags` 不是同一个对象。`default_factory=[]` 错误：工厂必须是可调用对象，列表实例不可调用，pydantic 在类定义/模型构建时就报错。普通的 `tags: list[str] = []` 在 pydantic 中会被当作默认值处理，pydantic 会为每个实例复制默认值，通常不会共享；但 `default_factory` 更明确、更适合可变容器，也避免依赖复制行为的细节。

**展开推导。**

1. L45–49 的 `Field(default_factory=list)` 把 `list` 这个可调用对象存进字段定义，不在类定义时调用它。
2. 构造 `Article(title='Python 入门')` 时，pydantic 发现 `tags` 没有传入，调用 `list()`，得到一个新的 `[]`，赋给当前实例。
3. 再构造第二个实例时，再调用一次 `list()`，得到另一个列表；修改第一个实例的 `tags` 不会影响第二个。
4. 如果把工厂写成 `[]`，pydantic 需要调用它来生成默认值，但 `[]` 不是 callable，会在模型构建/实例化阶段报 `TypeError`（或 pydantic 的包装错误）。这不是“默认值写错了内容”，而是“工厂类型不对”。

| 写法 | 是否可调用 | 每个实例的 tags | 结果 |
|---|---|---|---|
| `default_factory=list` | 是 | 新列表 | 正确 |
| `default_factory=[]` | 否 | — | 构建/实例化报错 |
| `tags: list[str] = []` | — | pydantic 复制默认值 | 通常不共享，但不推荐依赖 |

**递进追问。**

**追问 1 · 为什么可变默认值在普通 Python 函数/类里容易共享？** 默认参数在函数定义时求值一次，所有调用共享同一个列表；普通类的类属性也可能被所有实例共享。`default_factory` 把“生成默认值”推迟到每次实例化，避免了这种共享。pydantic 对普通默认值做了复制，但这属于框架行为，不是所有 Python 场景都成立。

**追问 2 · 如果显式传入 `tags=['a']`，工厂还会调用吗？** 不会。只有字段缺失时才调用工厂；显式传入的值走正常的列表校验。也就是说，工厂负责“没给值时生成什么”，不负责覆盖用户传入的值。

**常见误答。** “`default_factory=[]` 和 `default_factory=list` 只是写法不同，结果一样。” 不一样，前者不是可调用对象，会直接报错；后者才是工厂。这个误答在只读代码、没有实际实例化时容易漏掉。
