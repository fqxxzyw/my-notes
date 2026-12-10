# 05-异步上下文管理器.py 源码精讲

## 文件定位与前置知识

异步上下文管理器管理进入与退出。异步生成器在 yield 处交回控制。

对应原文件 `01-异步编程/05-异步上下文管理器.py`。以下代码块从第一行到最后一行依次给出原文。

## 启动、暂停和收尾（L1–19）

```python
import asyncio
from contextlib import asynccontextmanager


# 用 asynccontextmanager 装饰器把一个「异步生成器」转换成异步上下文管理器
# 生成器函数只需要写一个 yield，就能同时表达「进入」和「退出」两段逻辑
@asynccontextmanager
async def lifespan():
    # ===== yield 之前：相当于 __aenter__，进入 async with 时执行 =====
    # 适合放初始化操作，例如加载模型、建立数据库连接、创建线程池等
    print("【启动】加载模型 / 建立数据库连接")

    yield  # 分界线：yield 之前 = 启动逻辑；之后 = 关闭逻辑

    # ===== yield 之后：相当于 __aexit__，退出 async with 时执行 =====
    # 适合放清理操作，例如关闭连接、释放资源、保存状态等
    print("【关闭】释放资源 / 清理缓存")


```

装饰器把 lifespan 转成 async with 可用对象。进入时执行启动部分，裸 yield 给出 None。正常退出才继续执行关闭部分。

**分步推演**

1. 进入后打印启动
2. 生成器暂停在 yield
3. 正常退出打印关闭

## 运行块与异常出口（L20–28）

```python
async def main():
    # async with 会自动依次调用 lifespan 的「启动」和「关闭」逻辑
    # 即使 with 块内抛出异常，退出时的清理代码也会被执行
    async with lifespan():
        print("应用运行中，处理请求……")


# 启动事件循环，运行入口协程 main()
asyncio.run(main())
```

块内的业务打印发生在启动与关闭之间。当前清理位于 yield 后，块内异常会投回 yield，须用 try/finally 才能保证执行清理。

**分步推演**

1. 输出“【启动】加载模型 / 建立数据库连接”
2. 输出“应用运行中，处理请求……”
3. 输出“【关闭】释放资源 / 清理缓存”

## 面试题

### 题 1 · 块内抛异常时，“【关闭】释放资源”还会打印吗？

**面试官问法。** 保持 L18–28 的 `lifespan` 不变，把 L47–48 的 `async with` 块改成先打印“应用运行中”，然后 `raise ValueError("boom")`。运行后，`【启动】`、`应用运行中`、`【关闭】` 三行分别会不会出现？调用方看到什么异常？要让关闭逻辑在异常时也执行，代码要怎么改？

**口述答案。** `【启动】` 和 `应用运行中` 会出现，`【关闭】` 不会。`ValueError` 会从 `async with` 传出去，调用方看到 `ValueError: boom`。原因是异常被抛回 `yield` 的位置；当前关闭代码写在 `yield` 之后，没有 `try/finally` 包住，生成器直接带着异常结束，后面的 `print` 被跳过。要保证清理，应把 `yield` 放进 `try`，把关闭逻辑放进 `finally`。

**展开推导。**

1. `async with lifespan()` 进入时调用 `__aenter__`，生成器执行到 L24 的 `yield`，打印 `【启动】`，然后暂停。
2. 块内打印 `应用运行中`，随后 `raise ValueError`。`async with` 退出时调用 `__aexit__`，把异常通过 `athrow` 抛回生成器的 `yield` 处。
3. 生成器在 `yield` 处收到异常，但 L26–28 的关闭代码不在 `try/finally` 里，异常继续向上传播，L28 的 `print("【关闭】...")` 不会执行。
4. 调用方在 `asyncio.run(main())` 处看到 `ValueError`，事件循环关闭。

| 时点 | 打印/动作 |
|---|---|
| 进入 `async with` | `【启动】加载模型 / 建立数据库连接` |
| 块内 | `应用运行中，处理请求……` |
| 抛出 `ValueError` | 异常被抛回 `yield` |
| 退出 | `【关闭】` 不打印，异常传给调用方 |

**递进追问。**

**追问 1 · 改成 `try: yield finally: print("【关闭】...")` 后，异常还会传出去吗？** 会。`finally` 只保证清理执行，不会吞掉异常；`__aexit__` 默认也不返回 `True`。所以会先打印 `【关闭】`，再把 `ValueError` 传给调用方。若确实要吞掉异常，需要在生成器里捕获并决定是否 `return`，但这会改变上下文管理器的语义，通常不建议。

**追问 2 · 任务被取消时，`【关闭】` 会打印吗？** 和普通异常一样，取消会以 `CancelledError` 抛回 `yield`；没有 `try/finally` 时关闭代码被跳过，有 `finally` 时执行。这一点对数据库连接、文件句柄等资源很重要：不能假设“退出 async with 就一定清理”。

**常见误答。** “`async with` 会在退出时自动执行 `yield` 之后的所有代码，所以清理一定执行。” 不对，只有正常退出，或异常被 `try/finally` 捕获时才会继续执行；未处理的异常和取消都会让 `yield` 之后的直线代码被跳过。这个误答在块内不抛异常时看起来成立。

### 题 2 · 为什么写 `async with lifespan():` 而不是 `as` 一个变量？

**面试官问法。** 原码 L47 是 `async with lifespan():`，没有 `as`。`lifespan()` 返回的是什么对象？`async with` 对它调用了哪两个方法？如果把裸 `yield` 改成 `yield {"model": "loaded"}`，并写 `async with lifespan() as ctx:`，`ctx` 是什么？

**口述答案。** `lifespan` 被 `@asynccontextmanager` 装饰后，调用它返回一个异步上下文管理器对象，不是协程结果。`async with` 进入时调用 `__aenter__`，退出时调用 `__aexit__`。裸 `yield` 交出的值是 `None`，所以原码不需要 `as`；改成 `yield {"model": "loaded"}` 后，`ctx` 就是这个字典。

**展开推导。**

1. L18 的装饰器把 `lifespan` 这个异步生成器函数包装成工厂：调用 `lifespan()` 得到 `_AsyncGeneratorContextManager`。
2. `async with` 调用它的 `__aenter__`，内部启动生成器并运行到 `yield`；`yield` 后面的值成为 `__aenter__` 的返回值，也就是 `as` 绑定的对象。
3. 原码 L24 是裸 `yield`，等价于 `yield None`，所以 `as ctx` 会得到 `None`；不写 `as` 更直接。
4. 退出时 `__aexit__` 恢复生成器，执行 `yield` 之后的关闭逻辑。

| 写法 | `as` 绑定的值 | 关闭逻辑 |
|---|---|---|
| `yield` | `None` | `yield` 之后的代码 |
| `yield {"model": "loaded"}` | 该字典 | 同上 |

**递进追问。**

**追问 1 · 可以手动调用 `__aenter__` 和 `__aexit__` 吗？** 可以，但必须自己保证配对，通常写成 `ctx = lifespan(); await ctx.__aenter__(); try: ... finally: await ctx.__aexit__(...)`。一旦中间忘记 `__aexit__`，资源就不会释放；`async with` 的价值正是把这对调用交给语法保证。

**追问 2 · `asynccontextmanager` 和普通 `contextmanager` 能混用吗？** 不能。`async with` 需要 `__aenter__`/`__aexit__`；普通 `@contextmanager` 生成的是同步上下文管理器，只能用于 `with`。在异步代码里做纯 CPU 的短临界区可以用 `with`，但只要进入/退出过程需要 `await`，就必须用异步版本。

**常见误答。** “`lifespan()` 调用后就会执行启动代码。” 不对，调用只创建上下文管理器；启动代码在 `__aenter__`（也就是进入 `async with`）时才执行。这个误答和“调用 async def 就执行函数体”是同一类错误。
