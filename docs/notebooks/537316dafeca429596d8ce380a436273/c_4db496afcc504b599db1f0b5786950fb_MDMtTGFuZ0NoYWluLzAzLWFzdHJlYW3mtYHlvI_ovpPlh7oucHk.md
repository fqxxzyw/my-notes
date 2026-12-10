# 03-astream流式输出.py 源码精讲

## 文件定位与前置知识

流式响应按片段交付。片段边界可以不同于字、词或模型 token。

对应原文件 `03-LangChain/03-astream流式输出.py`。以下代码块从第一行到最后一行依次给出原文。

## 准备同一个模型客户端（L1–24）

```python
import asyncio
import time

from langchain.chat_models import init_chat_model
from langchain_core.messages import SystemMessage, HumanMessage

from pydantic_settings import BaseSettings


class APIKEY(BaseSettings):
    # 通过 pydantic-settings 自动从环境变量读取 DEEPSEEK_API_KEY
    DEEPSEEK_API_KEY: str = '环境变量中就是deepseek这个名字'


# 初始化聊天模型，走 OpenAI 兼容协议对接 DeepSeek
llm = init_chat_model(
    model="deepseek-v4.1-flash",  # 模型名称
    model_provider="openai",  # 走 OpenAI 兼容协议（关键）
    api_key=APIKEY().DEEPSEEK_API_KEY,  # DeepSeek 的 API Key
    base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",  # DeepSeek 接口地址（关键）
    temperature=0,  # 输出的随机性，0 = 最稳定
)


```

从 DEEPSEEK_API_KEY 获取凭据。模型、地址和 temperature 都是源码设定。time 与 SystemMessage 在本段未使用。

**分步推演**

1. 载入设置
2. 构造适配器
3. 等 main 发出请求

## 从响应流累计字符（L25–35）

```python
async def main():
    # 构造对话消息列表，仅包含一条用户消息
    messages = [HumanMessage(content="用三个短句介绍Python。")]
    # 以异步流式方式调用模型，逐块接收返回内容
    async for chunk in llm.astream(messages):
        # 拼接打印每块文本，end="" 不换行、flush=True 立即输出，形成打字机效果
        print(chunk.text, end="", flush=True)


# 启动异步事件循环，执行 main 协程
asyncio.run(main())
```

用户消息是“用三个短句介绍Python。”。async for 等下一片，print 的 end 为空让显示连续，flush 让这一片立即可见。

**分步推演**

1. 假设流给出 Python、易读、。
2. 终端先见 Python，再见 Python易读
3. 结束时显示 Python易读。，没有额外换行

## 面试题

### 题 1 · `chunk.text` 是累计文本还是本次增量？

**面试官问法。** L51–55 用 `async for chunk in llm.astream(messages)` 逐块打印 `chunk.text`。假设流依次给出 `"Python"`、`"易读"`、`"。"` 三个文本块。每次循环时 `chunk.text` 分别是什么？终端为什么看起来像累计输出？如果某个 chunk 的 `text` 是空字符串（例如只带元数据），`print` 会做什么？`astream` 最后会返回一个完整的 `AIMessage` 吗？

**口述答案。** 每个 `chunk.text` 是本次增量，不是累计值：三次分别是 `"Python"`、`"易读"`、`"。"`。终端看起来累计，是因为前面的字符没有被清掉，`end=""` 让新片段紧接着旧内容输出。空文本的 chunk 打印后不增加可见字符；它可能携带元数据/用量。`astream` 是异步迭代器，不会在结束后“返回”一个完整消息；要完整文本，需要自己把 chunk 累加。

**展开推导。**

1. L53 的 `llm.astream(messages)` 返回异步迭代器，每次产出一个 `AIMessageChunk`。
2. L55 的 `chunk.text` 取当前片段的文本；`print(..., end="", flush=True)` 只追加本次片段，不换行、立即刷新。
3. 终端显示 `Python易读。` 是三次追加的结果，不是单个 chunk 的内容。如果把每个 chunk 单独存起来，会看到三个独立片段。
4. 某些 chunk 可能只有 `response_metadata` 或 `usage_metadata`，`text` 为空；打印它不会改变屏幕。`async for` 正常结束后，循环变量仍是最后一个 chunk，不是聚合消息。

| 片段 | `chunk.text` | 终端累计显示 |
|---|---|---|
| 第 1 个 | `Python` | `Python` |
| 第 2 个 | `易读` | `Python易读` |
| 第 3 个 | `。` | `Python易读。` |
| 元数据 chunk | `''` | 不变 |

**递进追问。**

**追问 1 · 怎样在流结束后拿到完整文本？** 在循环里累加：`full = chunk if full is None else full + chunk`，结束后用 `full.text`；`AIMessageChunk` 支持相加，会合并内容。也可以把每个 `chunk.text` 拼进一个字符串。不要指望 `astream` 自己返回聚合结果。

**追问 2 · 如何同时拿到 token 用量？** 看最后一个或若干 chunk 的 `usage_metadata`（是否提供取决于提供商和调用参数），不要只累加 `text`。如果只需要最终消息和用量，`ainvoke` 可能更直接；流式的价值在于首段可见，不是自动帮你聚合所有字段。

**常见误答。** “`astream` 每个 chunk 都是累计文本，直接打印会重复。” 不对，它是增量；看起来累计是因为终端保留了之前的输出。另一个误答是“`astream` 结束后会返回完整 `AIMessage`”，它是异步生成器，不会额外返回聚合对象。

### 题 2 · 流式一定缩短总耗时吗？中途断流怎么判断？

**面试官问法。** 假设完整回答需要 5 秒，第一个片段在 1 秒时到达。使用 L53–55 的 `astream` 时，用户看到第一个字的延迟是多少？整个请求的总耗时大约是多少？如果客户端在 3 秒时断开，已经打印的文本还在吗？怎样判断这次流是正常结束还是中途失败？

**口述答案。** 首字延迟约 1 秒，总耗时仍约 5 秒；流式主要改善“多久能看到第一段”，不一定缩短模型生成完整答案的总时间。客户端断开时，已经打印的文本仍留在终端/缓冲区，但它不是完整回答；`async for` 会因取消或异常退出。判断正常结束要看循环是否无异常走完，以及最后一个 chunk 是否带正常的结束原因；不能因为“打印了一些字”就当成完整。

**展开推导。**

1. 非流式 `ainvoke` 要等完整响应，用户在第 5 秒才看到文字；流式在第 1 秒就能看到第一段，首字延迟从 5 秒降到约 1 秒。
2. 模型仍要逐段生成，全部片段到第 5 秒才结束；`astream` 不会让推理本身变快，反而可能因为分块/网络有少量开销。
3. 客户端断开或任务取消时，`async for` 会收到取消/连接错误；已经 `print` 的内容不会自动撤回，但后续片段不会到达。此时保存的文本应标记为“部分”，不能当完整答案。
4. 正常结束是迭代器自然结束；如果提供商给出 `finish_reason`，还要检查它是正常停止、长度截断还是内容过滤。长度截断虽然“流完了”，但答案并不完整。

| 指标 | 非流式 | 流式 |
|---|---|---|
| 首字可见 | 约 5 秒 | 约 1 秒 |
| 完整结束 | 约 5 秒 | 约 5 秒 |
| 断开后的文本 | 没有 | 已有片段，但不完整 |

**递进追问。**

**追问 1 · 如果要把流式结果写入数据库，怎样避免把半截回答当完整？** 在循环外维护状态：正常结束才标记 `completed`；捕获取消/异常时标记 `partial` 或 `failed`，并保存已收到的片段和错误原因。不要只用“文本非空”判断成功。

**追问 2 · `finish_reason='length'` 算正常结束吗？** 迭代器可能正常结束，但答案被长度限制截断。业务上应把它当成“不完整”，提示用户或继续请求；这要看响应元数据，不能只看循环是否抛异常。

**常见误答。** “流式一定让总耗时变短。” 不对，它主要降低首段可见延迟；完整生成时间可能相同，甚至略高。另一个误答是“循环结束就代表回答完整”，长度截断、内容过滤和客户端取消都可能让结果不完整。
