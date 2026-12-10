# 03-异步调用同步.py 源码精讲

## 文件定位与前置知识

线程池把阻塞调用移出事件循环线程。长计算是否加速取决于工作类型。

对应原文件 `01-异步编程/03-异步调用同步.py`。以下代码块从第一行到最后一行依次给出原文。

## 阻塞函数与参数（L1–11）

```python
import asyncio
import time


def heavy_sync_work(n):  # 一个阻塞的同步函数（模拟本地模型推理）
    print("同步重活开始……")
    time.sleep(2)  # 故意阻塞 2 秒
    print("同步重活结束")
    return n * n


```

heavy_sync_work 是普通函数。调用线程会在 time.sleep 阻塞两秒，恢复后再做平方。

**分步推演**

1. 输入 n=10
2. 当前工作线程等待约两秒
3. 返回整数100

## 提交函数给线程池（L12–26）

```python
async def main():
    # 方式一:
    # 获取当前正在运行的事件循环对象，后续用它把同步任务交给线程池执行
    # loop = asyncio.get_running_loop()
    # 第一个参数 None 表示使用默认线程池；后面依次是「要执行的函数」和「它的参数」
    # await 挂起当前协程，等待同步函数在线程池中执行完毕，期间事件循环可继续处理其他任务
    # result = await loop.run_in_executor(None, heavy_sync_work, 10)
    # 方式二:
    # 使用 asyncio.to_thread 把同步函数交给线程池执行
    result = await asyncio.to_thread(heavy_sync_work, 10)
    print("结果：", result)


# 启动事件循环并运行主协程
asyncio.run(main())
```

to_thread 接收函数对象和参数。它不会在调用方求平方。注释中的 executor 写法以 None 代表默认池，运行版本用更短的 to_thread。

**分步推演**

1. 主协程提交 heavy_sync_work 与10
2. 线程输出开始、结束日志
3. 主协程恢复并输出“结果： 100”

## 面试题

### 题 1 · 为什么不能写 `asyncio.to_thread(heavy_sync_work(10))`？

**面试官问法。** L45 现在写的是 `await asyncio.to_thread(heavy_sync_work, 10)`。如果改成 `await asyncio.to_thread(heavy_sync_work(10))`，运行 L50 的 `asyncio.run(main())`，会发生什么？事件循环在这两秒里能不能处理别的任务？如果 `heavy_sync_work` 是 CPU 密集的循环而不是 `time.sleep`，`to_thread` 还能不能加速？

**口述答案。** 改成 `to_thread(heavy_sync_work(10))` 会先在当前线程执行 `heavy_sync_work(10)`，也就是先阻塞两秒，再把返回值 `100` 传给 `to_thread`。`to_thread` 期望一个可调用对象，收到 `int` 后报 `TypeError`，所以这条语句既没有并发，也会失败。正确写法是把函数对象和参数分开传。CPU 密集时，`to_thread` 只能把工作移出事件循环，避免卡住其他协程，不能让这段计算本身变快；多个 Python 线程还受 GIL 限制。

**展开推导。**

1. Python 先求值函数调用的参数，再调用函数。`asyncio.to_thread(heavy_sync_work(10))` 里，`heavy_sync_work(10)` 是参数表达式，必须先执行。
2. 执行 `heavy_sync_work(10)` 时，L18 的 `time.sleep(2)` 阻塞的是当前事件循环线程，所以这两秒内 `main` 里的其他协程都无法推进。
3. 两秒后函数返回 `100`，`to_thread` 收到的是 `100`，不是函数。它会在内部尝试调用这个对象，抛出 `TypeError`（`'int' object is not callable` 一类）。
4. 原来的 `to_thread(heavy_sync_work, 10)` 传的是函数对象和参数，`to_thread` 把调用动作放进工作线程，事件循环只等待 Future，因而可以在等待期间调度别的协程。

| 写法 | 当前线程是否先阻塞 | `to_thread` 收到什么 | 结果 |
|---|---|---|---|
| `to_thread(heavy_sync_work, 10)` | 否 | 函数 + 参数 | 工作线程执行，返回 100 |
| `to_thread(heavy_sync_work(10))` | 是，先阻塞 2 秒 | 整数 100 | `TypeError` |

**递进追问。**

**追问 1 · 如果 `heavy_sync_work` 改成纯 CPU 的 `sum(i*i for i in range(10**8))`，`to_thread` 有什么用？** 它仍然能把这段计算从事件循环线程挪到工作线程，让循环继续响应其他协程；但总计算时间不会因为多了一个线程而缩短，CPython 的 GIL 还会让多个 CPU 密集线程互相争抢。要真正并行 CPU 计算，应使用多进程（`ProcessPoolExecutor`）或把计算放到独立服务。

**追问 2 · 如果 `to_thread` 返回的协程不 await，会怎样？** `to_thread` 返回的是一个 coroutine 对象；不 await 就不会提交到线程池，`heavy_sync_work` 也不会执行，通常会看到“coroutine was never awaited”的警告。只有 await 才会把调用交给线程池并等待结果。

**常见误答。** “`to_thread` 会把同步函数变成异步函数，所以函数本身会变快。” 不对，它只是把同一个同步函数放到另一个线程执行；函数内部的 `time.sleep(2)` 仍然是两秒，网络请求仍然是原来的耗时。它解决的是“不要卡住事件循环”，不是“让单个任务更快”。

### 题 2 · 取消 `await` 能停掉正在跑的线程吗？

**面试官问法。** L45 的 `await asyncio.to_thread(heavy_sync_work, 10)` 外面套一层 `asyncio.wait_for(..., timeout=1)`。1 秒后 `wait_for` 超时，`await` 被取消。此时 `heavy_sync_work` 还在运行吗？它会打印“同步重活结束”吗？如果线程里持有数据库连接，连接会立刻释放吗？

**口述答案。** 会继续运行。`wait_for` 取消的是等待 Future 的协程，不是工作线程；`time.sleep(2)` 不会被打断，所以大约两秒时仍会打印“同步重活结束”，返回值 100 被丢弃。线程里的资源清理仍由函数自己负责；如果它没有 `finally` 或超时机制，连接不会因为外层取消而立刻释放。

**展开推导。**

1. `asyncio.to_thread` 内部通过 `loop.run_in_executor` 把函数提交给线程池，返回一个代表结果的 Future。
2. `wait_for` 超时后，取消的是外层等待这个 Future 的协程；线程池里的线程没有“取消”接口，Python 也不能安全地强杀线程。
3. 线程继续执行 `time.sleep(2)`，到点后打印结束并返回 100；此时 Future 已经被标记为取消，结果没有接收者。
4. 如果函数里有 `try/finally`，`finally` 会在函数正常返回或抛异常时执行；外层的取消不会触发它，因为线程根本不知道外层已经放弃等待。

| 时点 | 外层协程 | 工作线程 |
|---|---|---|
| 0 秒 | 提交任务并等待 | 开始 `time.sleep(2)` |
| 1 秒 | `wait_for` 超时，取消等待 | 仍在 sleep |
| 2 秒 | 已经结束等待 | 打印结束，返回 100（结果被丢弃） |

**递进追问。**

**追问 1 · 怎样让这类调用有真正的上限？** 在同步函数内部设置超时（例如 `requests.get(..., timeout=...)`、数据库连接的 `connect_timeout`），或把任务放到可终止的进程里。`asyncio.wait_for` 只能限制“等多久”，不能限制“线程还要跑多久”。

**追问 2 · 为什么线程池可能被拖垮？** 默认线程池的工作线程数量有限。如果多个 `to_thread` 调用都卡在没有超时的网络请求上，线程会被逐个占满，后续任务排队；事件循环本身仍然能跑，但所有依赖线程池的调用都会变慢。因此“把阻塞调用丢进线程池”并不等于“可以无限并发”。

**常见误答。** “取消 `await` 就会终止线程，所以资源会立刻释放。” 不对，取消只影响等待方；线程会继续到函数返回。这个误答在短任务上不容易发现，一旦函数卡在无超时的网络请求上，就会留下长期占用的线程和连接。
