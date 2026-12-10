# 03-BaseModel嵌套.py 源码精讲

## 文件定位与前置知识

前半段是 Pydantic 嵌套解析，后半段用 PyTorch 普通对象属性演示另一种组合。

对应原文件 `02-pydantic数据类型/03-BaseModel嵌套.py`。以下代码块从第一行到最后一行依次给出原文。

## 父模型与子模型怎样分工（L1–28）

```python
from pydantic import BaseModel, Field
from typing import Optional


# ----------------------------
# 子模型：单条教育经历
# ----------------------------
class EducationItem(BaseModel):
    """教育经历模型：描述一所学校及对应专业"""
    school: str = Field(description="学校名称")  # 学校名称，必填
    major: str = Field(description="专业名称")  # 专业名称，必填


# ----------------------------
# 父模型：简历（包含嵌套子模型列表）
# ----------------------------
class Resume(BaseModel):
    """简历模型：演示 BaseModel 的嵌套用法"""
    # 姓名 必填
    name: str = Field(description="姓名")
    # 教育经历列表 必填；default_factory=list 保证每个实例都有独立的空列表（避免可变默认值陷阱）
    education: list[EducationItem] = Field(default_factory=list)
    # 昵称 可选
    nickname: Optional[str] = None  # 可以是字符串，也可以是 None
    # 如果某个字段「可能有、也可能没有（可以是 None）」，用 Optional


# 创建时，嵌套部分可以直接用字典，Pydantic 会自动转成对应的子模型
```

EducationItem 约束每项的学校与专业。Resume 对列表逐项解析，缺项列表由工厂生成，昵称可省略并默认为 None。

**分步推演**

1. 只传 name='小明' 的反事实
2. education=[]，nickname=None
3. 若某项缺 major，错误定位到该项的字段

## 从字典到可访问属性（L29–46）

```python
resume = Resume(
    name="小明",
    education=[
        {"school": "清华大学", "major": "计算机"},
        {"school": "北京大学", "major": "软件工程"},
    ],
)

print(resume.name)  # 小明
print(resume.education)
print(resume.education[0])
print(resume.education[0].school)  # 清华大学 ← EducationItem对象
print(type(resume.education[0]))  # <class '__main__.EducationItem'>
print(resume.nickname)  # None

print('=' * 80)


```

两份教育记录来自源码字面量。每个字典变成 EducationItem，列表顺序保留。

**分步推演**

1. 录入清华大学与北京大学
2. education[0] 是子模型
3. school 为清华大学，nickname 为 None

## 普通对象与线性层（L47–69）

```python
class A():
    def __init__(self):
        self.name = '小明'
        self.age = 18

    def get(self):
        return B()


import torch.nn as nn


class B():
    def __init__(self):
        self.l1 = nn.Linear(3, 10)


a = A()
b = a.get()
print(b.l1)
print(b.l1.weight)
print(b.l1.weight.shape)
print(b.l1.bias.shape)
```

A.get 调用 B。B 持有 Linear(3,10)，三维输入对应十个输出单元，每个单元一行权重与一个偏置。

**分步推演**

1. a.get() 构造 b
2. 打印线性层、随机矩阵
3. 固定形状 [10,3] 与 [10]

## 面试题

### 题 1 · 第二条教育经历缺 `major`，错误路径长什么样？

**面试官问法。** 保持 L28–36 的 `Resume` 不变，把 L57 的第二条字典改成 `{"school": "北京大学"}`，只缺 `major`。构造 `Resume(...)` 时会发生什么？`ValidationError` 的 `loc` 指向哪里？第一条教育经历会不会先变成一个 `EducationItem`？`resume` 对象还会存在吗？如果把 `education` 整个省略，或者显式传 `None`，结果又是什么？

**口述答案。** 构造失败，报 `ValidationError`，`loc` 是 `('education', 1, 'major')`，类型是 `missing`；第一条记录可能已经通过校验，但整个 `Resume` 不会创建，`resume` 变量不会赋值。省略 `education` 时用 `default_factory=list` 得到 `[]`；显式传 `None` 时，`list[EducationItem]` 不接受 None，报错。

**展开推导。**

1. L33 的 `education: list[EducationItem]` 表示“列表，每个元素都要能解析成 EducationItem”。pydantic 逐项校验，不是在父模型上一次性看整个字典。
2. 第一项 `{"school": "清华大学", "major": "计算机"}` 通过，得到一个 `EducationItem`；第二项缺 `major`，在子模型的 `major` 字段上报 `missing`。
3. 错误位置由外到内拼接：字段名 `education`、列表下标 `1`、子字段 `major`，所以 `loc=('education', 1, 'major')`。这个路径是定位问题的关键。
4. 父模型只有在所有字段都通过后才返回实例；任何一项失败，`Resume(...)` 都抛异常，不会返回“只包含第一条”的半成品。
5. 省略 `education` 时，L33 的 `default_factory=list` 生成空列表；显式 `None` 不是列表，`list[...]` 校验失败。

| 输入 | 结果 | 关键位置 |
|---|---|---|
| 第二项缺 major | `ValidationError` | `('education', 1, 'major')`，`missing` |
| 省略 education | 成功，`education=[]` | 默认工厂 |
| `education=None` | 失败 | `education` 的 `list_type` |

**递进追问。**

**追问 1 · 如果 `education` 传的是 `EducationItem` 对象列表，而不是字典呢？** 可以通过。pydantic 接受已经是目标模型类型的元素，不会重复转换；`resume.education[0]` 仍是 `EducationItem`。如果混用字典和模型对象，字典会被转换，模型对象直接通过。要注意模型对象在构造后仍可被修改，父模型不会冻结它。

**追问 2 · 第二条缺 `school` 而不是 `major`，`loc` 怎么变？** 变成 `('education', 1, 'school')`，其余结构不变。错误路径始终是“父字段 → 列表下标 → 子字段”，所以可以用 `e.errors()[i]['loc']` 精确定位到具体哪一条、哪个字段。

**常见误答。** “嵌套字典会原样保留成 dict，访问 `resume.education[0].school` 会报错。” 不对，pydantic 会把每个字典转换成 `EducationItem`，L64–65 的访问和 `type` 打印都能证明。另一个误答是“`education` 省略和传 None 一样”，省略走默认工厂，传 None 要走类型校验，二者不同。

### 题 2 · 后半段的 `A`/`B` 是普通类，Pydantic 在这里还生效吗？

**面试官问法。** L84–106 定义了普通类 `A` 和 `B`，`B` 里有一个 `nn.Linear(3, 10)`。请说出 `b.l1.weight.shape` 和 `b.l1.bias.shape`；如果把 `nn.Linear(3, 10)` 改成 `nn.Linear(10, 3)`，形状怎么变？如果给 `b.l1` 传入一个 4 维特征，会发生什么？`a.age = '18'` 会被转成整数吗？

**口述答案。** `weight.shape` 是 `[10, 3]`，`bias.shape` 是 `[10]`；`nn.Linear(in_features=3, out_features=10)` 的权重按“输出单元 × 输入特征”存储，每个输出单元有 3 个权重和 1 个偏置。改成 `nn.Linear(10, 3)` 后是 `[3, 10]` 和 `[3]`。传入 4 维特征时，矩阵乘法维度不匹配，运行时报形状错误。`a.age = '18'` 仍然是字符串，因为 `A` 没有继承 `BaseModel`，普通类的注解和赋值不会触发 pydantic 校验。

**展开推导。**

1. L84–91 的 `A` 是普通类，`__init__` 里直接 `self.name = '小明'`、`self.age = 18`，没有类型校验，也没有转换。
2. L96–99 的 `B` 也是普通类，`self.l1 = nn.Linear(3, 10)`。PyTorch 的 `Linear` 内部权重形状是 `(out_features, in_features)`，所以是 `[10, 3]`；偏置是 `(out_features,)`，即 `[10]`。
3. 前向计算时，输入最后一维必须等于 `in_features=3`；传 4 维会在矩阵乘法处报错，这不是 pydantic 的 `ValidationError`，而是 PyTorch 的运行时错误。
4. 如果把 `nn.Linear(10, 3)`，权重变成 `[3, 10]`，偏置 `[3]`，输入最后一维要等于 10。

| 对象 | 形状/值 | 原因 |
|---|---|---|
| `b.l1.weight` | `[10, 3]` | `out_features=10, in_features=3` |
| `b.l1.bias` | `[10]` | 每个输出单元一个偏置 |
| `nn.Linear(10, 3)` 的 weight | `[3, 10]` | 参数顺序反过来 |
| `a.age = '18'` | 仍是 `'18'` | 普通类，无 pydantic 校验 |

**递进追问。**

**追问 1 · 如果想让 `A` 也校验 `age`，要改什么？** 让 `A` 继承 `BaseModel`，声明 `age: int`，再用关键字参数构造。这样 `'18'` 会被解析成 18，非法值会抛 `ValidationError`。但 `B` 里的 `nn.Linear` 不是 pydantic 能直接校验的类型；如果要把模型对象放进 BaseModel 字段，需要 `arbitrary_types_allowed` 或换成普通类。

**追问 2 · 为什么不能把 `b.l1.weight.shape` 当成“输入维度”？** `weight.shape[0]` 是输出维度，`weight.shape[1]` 才是输入维度。`nn.Linear(3, 10)` 的名字容易让人误以为第一个参数是输出；记住构造签名是 `(in_features, out_features)`，而权重存储顺序是 `(out_features, in_features)`。

**常见误答。** “只要写了类型注解，Python 就会在运行时校验。” 不对，普通类的注解不会自动校验；`A` 和 `B` 都没有继承 `BaseModel`，所以 `a.age='18'` 不会被转换。这个误答在把 pydantic 模型和普通类混在一起时最容易出现。
