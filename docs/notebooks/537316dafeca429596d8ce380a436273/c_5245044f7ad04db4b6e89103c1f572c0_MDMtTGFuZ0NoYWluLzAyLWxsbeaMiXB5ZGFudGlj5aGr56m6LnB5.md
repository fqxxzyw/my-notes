# 02-llm按pydantic填空.py 源码精讲

## 文件定位与前置知识

结构化输出让自然语言进入模型字段。工具调用、Pydantic 解析和事实验证各有边界。

对应原文件 `03-LangChain/02-llm按pydantic填空.py`。以下代码块从第一行到最后一行依次给出原文。

## 搭建远端请求配置（L1–29）

```python
import asyncio

from pydantic import BaseModel, Field  # Field 用于给每个字段加描述，描述就是给大模型的填空指令
from langchain.chat_models import init_chat_model  # 统一入口：按 provider 初始化聊天模型
from langchain_core.messages import SystemMessage, HumanMessage  # 系统消息 + 用户消息
from pydantic_settings import BaseSettings  # 从环境变量 / .env 读取配置


class APIKEY(BaseSettings):
    """配置类：自动从环境变量中读取 DEEPSEEK_API_KEY，避免把密钥写死在代码里"""

    # 默认值只是占位说明，实际会优先读取同名环境变量
    DEEPSEEK_API_KEY: str = '环境变量中就是deepseek这个名字'


# 创建大模型客户端（这里通过 OpenAI 兼容协议调用 DeepSeek）
llm = init_chat_model(
    model="deepseek-v4.1-flash",  # 模型名称
    model_provider="openai",  # 走 OpenAI 兼容协议（关键）
    api_key=APIKEY().DEEPSEEK_API_KEY,  # DeepSeek 的 API Key
    base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",  # DeepSeek 接口地址（关键）
    temperature=0,  # 输出的随机性，0 = 最稳定
    # TODO 1. 关闭思考：deepseek-v4-flash默认开启思考
    #  一旦思考就不能结构化输出
    extra_body={"thinking": {"type": "disabled"}}  # 通过额外参数关闭「思考」模式
)


# todo 2. 定义期望的输出结构 description就是给大模型的填空指令
```

配置从 DEEPSEEK_API_KEY 读入，客户端访问兼容端点。extra_body 给远端传 thinking 选项，能否支持以服务为准。

**分步推演**

1. 无环境变量时取占位
2. 有效凭据时进入候选远端请求
3. 不支持工具模式则请求或返回解析可能失败

## 定义三列的输出契约（L30–46）

```python
class PersonInfo(BaseModel):
    """目标数据结构：大模型需要按这个「表格」填写内容"""

    name: str = Field(description="姓名")  # 字符串字段：姓名
    age: int = Field(description="年龄（整数）")  # 整数字段：年龄
    city: str = Field(description="所在城市")  # 字符串字段：城市


# todo 3. 把模型绑定上去，得到一个「结构化输出版」的 llm
structured_llm = llm.with_structured_output(
    PersonInfo,  # 绑定结构化输出结构
    # 对输出进行结构化的方式：使用函数调用方式
    # （另一种可选方式是 json_schema，取决于模型支持情况）
    method="function_calling"
)


```

name、age、city 没有默认值。Field 描述意图，解析器按注解验证。with_structured_output 用 function_calling 让适配器从工具参数造对象。

**分步推演**

1. 假设参数为 name=小明、age=25、city=上海
2. 三个字段校验通过
3. PersonInfo 对象可按属性读取

## 将原句映射到结果（L47–62）

```python
async def main():
    """主协程：组装对话消息 → 调用模型 → 直接拿到 Pydantic 对象"""
    messages = [
        SystemMessage(content="从文本中抽取人物信息"),  # 系统提示：约束模型的任务
        HumanMessage(content="我叫小明，今年 25 岁，住在上海"),  # 用户输入：待抽取的文本
    ]
    # todo 4. 调用后直接返回 PersonInfo 对象，不是文本！
    result: PersonInfo = await structured_llm.ainvoke(messages)  # 异步调用，结果已按结构解析
    print(type(result))  # <class '__main__.PersonInfo'>
    print(result.name)  # 小明
    print(result.age)  # 25
    print(result.city)  # 上海


# 启动事件循环，执行入口协程
asyncio.run(main())
```

系统消息指定抽取任务。用户句提供姓名、年龄、城市，result 注解表达调用方预期，实际解析由包装器完成。

**分步推演**

1. 发送“我叫小明，今年 25 岁，住在上海”
2. 假设返回合法结构
3. 依次输出类信息、小明、25、上海

## 面试题

### 题 1 · 用户没说城市，`PersonInfo` 会得到什么？

**面试官问法。** 保持 L54–59 的 `PersonInfo`（`name`、`age`、`city` 都必填）和 L63–68 的 `with_structured_output(PersonInfo, method="function_calling")` 不变，把 L88 的用户句改成“我叫小明，今年 25 岁”，不再提供城市。调用 `ainvoke` 后，`result` 会是一个 `city` 缺失或为 `None` 的 `PersonInfo` 吗？如果模型把年龄填成“二十五”，或者多填一个 `email` 字段，分别会怎样？如果服务不支持 function calling 呢？

**口述答案。** 不会得到“缺 city 的半成品”。`PersonInfo` 的三个字段都必填，结构化输出要么拿到满足三个字段的对象，要么在解析/校验阶段失败；具体是抛异常还是返回 `None`，取决于 LangChain 版本和包装器配置，但不能假设它会自动补空字符串。年龄“二十五”不是合法整数，同样过不了校验；多出来的 `email` 默认被忽略，除非 schema 明确禁止额外字段。服务不支持 function calling 时，请求或解析会失败，这与“模型答得不好”是两回事。

**展开推导。**

1. L63–68 的 `with_structured_output(PersonInfo, method="function_calling")` 会把 `PersonInfo` 转成工具参数 schema，要求模型通过工具调用填写 `name`、`age`、`city`。
2. 模型返回工具调用后，包装器把参数交给 Pydantic 校验。缺 `city` 会触发 `missing`；`age="二十五"` 会触发整数解析错误。Pydantic 不会给必填字段补 `None`。
3. 多出的 `email` 默认被忽略（`extra='ignore'`）；如果 schema 设成 `extra='forbid'`，它会变成校验错误。工具 schema 是否把额外字段传给 Pydantic，取决于包装器和模型输出。
4. 如果提供商不支持 function calling，可能直接拒绝请求，或返回普通文本而没有 `tool_calls`；包装器找不到结构化结果，请求失败。这不是 Pydantic 的字段错误，而是能力/协议不匹配。

| 情况 | 结果 | 原因 |
|---|---|---|
| 缺 city | 解析/校验失败 | `city` 必填，`missing` |
| age=“二十五” | 校验失败 | `int` 无法解析 |
| 多 email | 默认忽略 | `extra='ignore'` |
| 不支持 function calling | 请求/解析失败 | 适配器能力不匹配 |

**递进追问。**

**追问 1 · 如果业务允许城市缺失，代码应该怎么改？** 把字段改成 `city: str | None = None`，或在 `Field` 里给默认值；这样模型不填时对象仍然合法。改完后下游必须处理 `None`，不能假设 `result.city` 一定有值。另一种做法是让模型先追问缺失信息，但那是多轮 Agent 逻辑，不是单次结构化抽取。

**追问 2 · 捕获到解析失败后，能不能直接把原始文本当结果返回？** 不建议。原始文本没有结构约束，调用方仍要自己解析；更稳妥的是记录失败原因，重试一次（加强提示或降低温度），或返回明确的业务错误。不要把“解析失败”静默变成空对象。

**常见误答。** “`with_structured_output` 会把缺失字段自动补成空字符串或 `None`。” 不会，必填字段缺失就是校验失败；只有字段声明了默认值或 `Optional` 才会容忍缺失。这个误答在模型恰好把字段填全时看起来成立。

### 题 2 · 为什么文件要求先关闭 deepseek 的思考模式？

**面试官问法。** L34–36 的注释说 deepseek-v4-flash 默认开启思考，一旦思考就不能结构化输出，所以 `extra_body={"thinking": {"type": "disabled"}}`。如果把这段 `extra_body` 删掉，`with_structured_output` 一定会失败吗？如果模型既输出思考内容又给出工具调用，解析器会怎样？这个限制是 LangChain 的通用规则，还是当前模型/服务的约束？

**口述答案。** 删掉后不一定会“必然失败”，但在这套模型和服务上，思考模式可能让模型不按工具 schema 输出，导致包装器找不到可解析的结构化结果，所以文件选择关闭。是否失败取决于模型是否仍发出合法的 `tool_calls`：如果思考内容之后仍有完整工具调用，解析器可能成功；如果只有思考文本，就会失败。这个限制是当前模型/服务的能力约束，不是 LangChain 对所有 OpenAI 兼容接口的通用规则。

**展开推导。**

1. L28–37 的 `init_chat_model` 把 `extra_body` 原样传给兼容端点；`thinking` 是厂商扩展参数，不是 OpenAI 标准字段。
2. L63–68 的 `with_structured_output(method="function_calling")` 期望模型返回工具调用，包装器从 `tool_calls` 的参数里构造 `PersonInfo`。
3. 如果思考模式让模型只输出推理文本，没有 `tool_calls`，包装器就没有结构化输入，解析失败；如果模型在思考后仍发出合法工具调用，解析可能仍然成功。因此文件注释是“这套模型上的经验约束”，不是绝对定理。
4. 判断失败原因时，要看原始响应：是认证/协议错误，还是“没有 tool_calls”，还是“tool_calls 参数不符合 schema”。三者处理方式不同。

| 响应形态 | 解析结果 | 原因 |
|---|---|---|
| 合法 tool_calls，参数完整 | 成功 | 结构化输出正常 |
| 只有思考/普通文本 | 失败 | 没有可解析的工具调用 |
| tool_calls 缺字段/类型错 | 失败 | Pydantic 校验不通过 |
| 服务不支持 tools | 请求失败 | 能力不匹配 |

**递进追问。**

**追问 1 · 换成别的模型，还需要这段 `extra_body` 吗？** 不一定。`extra_body` 是厂商/模型特定的开关；换模型后要先确认它是否支持、参数名是否相同。把某个模型的 `thinking` 参数硬编码到通用代码里，可能导致另一个端点报“未知参数”。更稳妥的是把这类扩展参数放进配置，按 provider 区分。

**追问 2 · 如果希望结构化输出更稳，除了关思考还能做什么？** 降低温度、在系统提示里明确“只输出工具参数”、给字段写清 `description`、对解析失败做有限重试，并在服务支持时比较 `function_calling` 与 `json_schema` 两种方式。不要只靠一次请求赌模型一定按 schema 输出。

**常见误答。** “所有 OpenAI 兼容接口都支持 function calling，所以这段代码可以原样换服务。” 不对，兼容通常只覆盖基础聊天接口，工具调用、结构化输出和厂商扩展参数的支持程度不同。这个误答在同一个服务上换模型名时看起来成立，换提供商就会暴露。
