# 01-协程基础.py 源码精讲

## 文件定位与前置知识

用一次返回字符串的协程认识事件循环。调用 async def 先产生协程对象，执行需要等待或调度。

对应原文件 `01-异步编程/01-协程基础.py`。以下代码块从第一行到最后一行依次给出原文。

## 子协程怎样暂停和交回值（L1–14）

```python
# 异步编程入门：协程基础
# 演示 async def 定义协程、await 等待协程、asyncio.run 启动事件循环

import asyncio  # 导入异步编程核心库，提供事件循环、sleep 等能力


async def say_hello():
    """一个简单的协程函数：先打印 Hello，异步等待 1 秒，再打印 Async"""
    print("Hello")
    await asyncio.sleep(1)  # 异步地等 1 秒（不阻塞事件循环，期间可执行其他任务）
    print("Async")
    return "完成"  # 协程可以有返回值，由调用方通过 await 获取


```

say_hello 不接收外部数据。两个打印点夹着一秒异步计时，因此可以观察何时让出执行权。return 把字符串交给等待方。

**分步推演**

1. 进入后输出 Hello
2. sleep(1) 挂起子协程，循环可以推进其他任务
3. 到期输出 Async 并返回“完成”

## 从同步脚本驱动入口（L15–23）

```python
async def main():
    """主协程：调度并等待 say_hello 执行完成"""
    result = await say_hello()  # 用 await 等它跑完并拿到返回值
    print("拿到结果：", result)


# asyncio.run 负责创建事件循环、运行主协程并在结束后关闭循环
# 它是从同步世界进入异步世界的唯一入口
asyncio.run(main())
```

main 等待子协程后才给 result 赋值，print 默认在两个实参间加空格。末尾 run 创建并关闭事件循环。

**分步推演**

1. run 推进 main
2. 等待结束后 result='完成'
3. 输出“拿到结果： 完成”，main 隐式返回 None

## 面试题

### 题 1 · 把 L47 换成 `print(say_hello())`，Hello 会打印吗？

**面试官问法。** 保持 L1–23 的 `say_hello` 不变，把文件末尾的 `asyncio.run(main())` 改成 `print(say_hello())`，然后让脚本自然结束。请判断：屏幕上会不会出现 `Hello`？`print` 打印的是什么？`return "完成"` 的值去了哪里？是否会出现警告？

**口述答案。** 不会出现 `Hello`。`print` 打印的是一个 coroutine 对象，脚本结束时通常还会看到 `RuntimeWarning: coroutine 'say_hello' was never awaited`。`return "完成"` 不会产生，因为 `say_hello` 的函数体一行都没执行。`async def` 的调用只负责创建协程对象，真正执行要有人 `await` 它，或把它交给事件循环。

**展开推导。**

1. L18 的 `async def say_hello` 定义的是协程函数。L47 如果只写 `say_hello()`，Python 会创建一个处于“已创建、未运行”状态的协程对象；L20 的 `print("Hello")` 不在创建阶段执行。
2. 没有 `await` 或 `asyncio.run` 驱动，这个对象一直停在起点。脚本退出时对象被回收，解释器发出 `RuntimeWarning`，提示它从未被 await。
3. `return "完成"` 只有在协程推进到 L23 时才会求值；由于函数体没跑，这个字符串没有产生。
4. 原来的 `asyncio.run(main())` 不同：它创建事件循环，推进 `main`，`main` 里的 `await say_hello()` 再推进子协程，所以才会依次打印 `Hello`、`Async`，最后把 `完成` 交给 `result`。

| 写法 | 函数体是否执行 | 返回值/打印 | 典型现象 |
|---|---|---|---|
| `say_hello()` | 否 | 得到 coroutine 对象 | 未 await 警告 |
| `await say_hello()`（在 async 函数内） | 是 | 得到 `"完成"` | 依次打印 Hello/Async |
| `asyncio.run(say_hello())` | 是 | `asyncio.run` 返回 `"完成"` | 同上，但由 run 驱动 |

**递进追问。**

**追问 1 · 改成 `print(asyncio.run(say_hello()))` 呢？** 会打印 `Hello`，等待约一秒后打印 `Async`，最后 `print` 打印 `完成`。`asyncio.run` 的返回值就是协程的返回值，不是协程对象。这里不会再打印“拿到结果：”，因为 `main` 没有被调用。

**追问 2 · 在已经运行的 `async def` 里调用 `asyncio.run(say_hello())` 会怎样？** 报 `RuntimeError: asyncio.run() cannot be called from a running event loop`。当前线程已经有一个事件循环在跑，`asyncio.run` 又要创建并运行一个新循环，二者冲突。正确写法是在这个 async 函数里 `await say_hello()`，把结果交给当前循环。

**常见误答。** “调用 `async def` 就会执行函数体，只是没写 `await` 拿不到返回值。” 不对：连函数体的第一行都不会执行。这个误答在只观察“程序没报错”时容易成立，一旦看输出或捕获返回值就会发现 `Hello` 根本没出现。

### 题 2 · 把 `asyncio.sleep` 换成 `time.sleep`，单任务和双任务分别怎样？

**面试官问法。** 把 L21 的 `await asyncio.sleep(1)` 改成 `time.sleep(1)`，其他不变，运行 `asyncio.run(main())`。输出的顺序和总耗时是多少？如果再改成 `await asyncio.gather(say_hello(), say_hello())`，两种 sleep 的总耗时和输出顺序分别是什么？

**口述答案。** 单任务时，`time.sleep(1)` 和 `asyncio.sleep(1)` 看起来一样：都是 `Hello`、约一秒、`Async`、`拿到结果： 完成`，总耗时约一秒。差别在并发：两个任务时，`time.sleep` 会占住唯一的事件循环线程，两个任务只能串行，总耗时约两秒；`asyncio.sleep` 会在等待时让出循环，两个任务重叠，总耗时约一秒。判断依据是 `time.sleep` 是同步阻塞，`asyncio.sleep` 返回可等待对象并在计时期间挂起当前协程。

**展开推导。**

1. `asyncio.run` 只有一个事件循环线程。`main` 和 `say_hello` 都跑在这个线程上。
2. 单任务时，`time.sleep(1)` 确实阻塞了循环，但此刻没有别的任务要跑，所以输出顺序和总耗时与 `asyncio.sleep` 相同；这也是它容易被误认为“没问题”的原因。
3. 两个任务用 `gather` 调度时，`asyncio.sleep` 让每个协程在 L21 挂起，循环先打印两个 `Hello`，一秒后打印两个 `Async`，总耗时约一秒。
4. 换成 `time.sleep` 后，第一个协程在 L21 把整个线程睡住，第二个协程连 `Hello` 都来不及打印；第一个结束后第二个才开始，总耗时约两秒。

| sleep 写法 | 单任务输出 | 双任务输出 | 双任务总耗时 |
|---|---|---|---|
| `await asyncio.sleep(1)` | Hello → Async → 结果 | Hello, Hello → Async, Async → 两个结果 | 约 1 秒 |
| `time.sleep(1)` | Hello → Async → 结果 | Hello → Async → Hello → Async | 约 2 秒 |

**递进追问。**

**追问 1 · 为什么单任务时看不出 `time.sleep` 的问题？** 因为事件循环里没有第二个就绪任务。阻塞与否要看“等待期间有没有别人需要这个线程”，单任务没有，所以表象相同。把同一段代码放进并发场景，差别才会暴露。

**追问 2 · `requests.get` 放进 `async def` 里也会这样吗？** 会。`requests.get` 是同步网络调用，等待响应期间同样占住事件循环线程。正确做法是用异步 HTTP 客户端，或把它交给线程池（如 `asyncio.to_thread`），让循环在等待期间继续调度其他协程。这一点与 `01-异步调用同步.py` 的处理相同。

**常见误答。** “`time.sleep` 和 `asyncio.sleep` 只是写法不同，效果一样。” 单任务时输出确实一样，但在并发任务下，`time.sleep` 会让总耗时从约一秒变成约两秒，其他协程也会被拖住。这个结论只在“没有其他任务”的条件下成立。
