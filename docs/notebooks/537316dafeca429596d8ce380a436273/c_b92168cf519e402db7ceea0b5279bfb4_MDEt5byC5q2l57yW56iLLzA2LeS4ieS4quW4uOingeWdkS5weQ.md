# 06-三个常见坑.py 源码精讲

## 文件定位与前置知识

三个故障分别属于协程对象、循环入口、阻塞调用。网络结果随环境变化。

对应原文件 `01-异步编程/06-三个常见坑.py`。以下代码块从第一行到最后一行依次给出原文。

## 未等待协程与嵌套入口（L1–33）

```python
# TODO 坑1： 不写 await
print('➡️ 坑1： 不写 await', '='*8)
async def get_value():
    return 42
# ---------------------------------------------
# todo 错误：result 是一个 <coroutine object>，不是 42
result = get_value()
print(result)
# <coroutine object get_value at 0x0000029669970430>
# sys:1: RuntimeWarning: coroutine 'get_value' was never awaited
# ---------------------------------------------
# todo 正确：必须 await，且await必须在函数里
async def func1():
    result = await get_value()
    print(result) # 42
import asyncio
asyncio.run(func1())

ret = asyncio.run(get_value())
print(ret)

# TODO 坑2： 事件循环里调用 asyncio.run
# print('➡️ 坑2：事件循环里调用asyncio.run', '='*8)
# async def func2():
#     asyncio.run(get_value())
# try:
#     asyncio.run(func2()) # 报错
# except Exception as e:
#     print(e)

# TODO 坑3： 在协程里直接写阻塞调用
print('➡️ 坑3： 在协程里直接写阻塞调用', '='*8)
import time, requests, asyncio
```

裸调用 get_value 仅创建协程。正确例用 await 或在同步层 run 推进。注释掉的嵌套示例若开启，同线程已有循环会拒绝第二个 run。

**分步推演**

1. result 是 coroutine 对象
2. func1 的 await 得42
3. 独立 run 再输出42。未等待对象可触发 RuntimeWarning

## 阻塞循环的两处等待（L34–39）

```python
async def bad():
    time.sleep(3) # 会卡死整个事件循环
    ret = requests.get('https://www.baidu.com') # 同步网络库同样会阻塞
    print(ret.status_code)
asyncio.run(bad())

```

time.sleep(3) 总是阻塞当前线程。requests.get 也是同步操作，地址来自原码，请求异常会提前结束脚本。

**分步推演**

1. 阻塞三秒
2. 同步请求百度
3. 若 HTTP 200，输出200

## 异步等待与同步库隔离（L40–52）

```python
async def good():
    # 正确：异步等待
    await asyncio.sleep(3)

    # 正确：使用当前事件循环，并将同步函数放入子线程执行
    loop = asyncio.get_running_loop()
    ret = await loop.run_in_executor(
        None,
        requests.get,
        'https://www.baidu.com'
    )
    print(ret.status_code)
asyncio.run(good())
```

先异步睡眠，再请默认线程池跑 requests.get。等待 Future 的循环仍可以调度其他工作。

**分步推演**

1. 计时期间循环空出
2. 线程返回响应
3. 若 HTTP 200，输出200

## 面试题

### 题 1 · 坑 1 里 `result = get_value()` 和 `ret = asyncio.run(get_value())` 差在哪？

**面试官问法。** L14–31 同时保留了两种写法：`result = get_value()` 然后 `print(result)`，以及 `ret = asyncio.run(get_value())` 然后 `print(ret)`。请分别说出两次 `print` 的输出、`get_value` 的函数体是否执行、是否会出现警告。再把注释掉的坑 2 打开：在 `func2` 里调用 `asyncio.run(get_value())`，由外层 `asyncio.run(func2())` 驱动，会发生什么？

**口述答案。** 第一次 `print` 输出一个 coroutine 对象，函数体没有执行，脚本结束时会出现 `RuntimeWarning: coroutine 'get_value' was never awaited`。第二次 `asyncio.run` 创建事件循环并把协程跑完，`ret` 是整数 `42`，`print` 输出 `42`，不会警告。坑 2 会报 `RuntimeError: asyncio.run() cannot be called from a running event loop`，因为外层已经有一个事件循环在跑，内层不能再创建一个。

**展开推导。**

1. L14 的 `async def get_value` 定义协程函数；L18 的 `get_value()` 只创建协程对象，L15 的 `return 42` 没有执行。
2. L19 的 `print(result)` 打印协程对象的默认表示，包含函数名和内存地址；对象未被 await，回收时触发 RuntimeWarning。
3. L30 的 `asyncio.run(get_value())` 创建新事件循环，推进协程到 `return 42`，把返回值交给 `ret`；L31 打印 `42`。
4. 坑 2 的 `func2` 本身由外层 `asyncio.run` 驱动；`func2` 内部再调用 `asyncio.run`，相当于在已运行的循环线程里再建一个循环，Python 直接拒绝。

| 写法 | 函数体 | 输出 | 警告/异常 |
|---|---|---|---|
| `get_value()` | 不执行 | coroutine 对象 | 未 await 警告 |
| `asyncio.run(get_value())` | 执行 | `42` | 无 |
| 运行中的循环里再 `asyncio.run` | 内层不执行 | — | `RuntimeError` |

**递进追问。**

**追问 1 · 在 `async def func1` 里写 `result = get_value()`，然后 `print(result)`，会得到 42 吗？** 不会，仍然得到 coroutine 对象。要得到 42，必须写 `result = await get_value()`。`await` 才会把协程推进到完成并取出返回值；仅仅身处 async 函数并不自动执行其他协程。

**追问 2 · 为什么 `asyncio.run` 只能作为最外层入口？** 它负责创建、运行并关闭一个事件循环；一个线程同一时间只能有一个运行中的事件循环。已经在循环里时，应该用 `await` 调度协程，或用 `asyncio.create_task` 把协程变成任务，而不是再调用 `run`。这也是 `01-协程基础.py` 里 `main` 用 `await say_hello()` 的原因。

**常见误答。** “只要在 async 函数里调用另一个 async 函数，它就会自动执行。” 不对，调用只创建协程对象；必须 `await` 或交给任务/事件循环。这个误答在函数内部没有打印、只看返回值时容易漏掉。

### 题 2 · 坑 3 的 `bad()` 和 `good()`，两个并发任务各要多久？

**面试官问法。** L57–62 的 `bad()` 先 `time.sleep(3)`，再同步 `requests.get`；L76–89 的 `good()` 先 `await asyncio.sleep(3)`，再把 `requests.get` 交给 `loop.run_in_executor`。假设网络请求本身要 1 秒。现在用 `asyncio.gather(bad(), bad())` 和 `asyncio.gather(good(), good())` 各跑一次，总耗时分别约多少？输出顺序有什么不同？如果 `requests.get` 没有超时并一直挂住，`good()` 会不会卡住事件循环？

**口述答案。** 两个 `bad()` 会串行：第一个阻塞 3 秒、请求 1 秒，第二个才开始，总耗时约 8 秒。两个 `good()` 的 3 秒等待会重叠，两个请求在线程池里并行，总耗时约 4 秒（3 秒等待 + 1 秒请求）。`bad()` 在等待期间完全占住事件循环，所以第二个任务连开始都排不上；`good()` 在 `asyncio.sleep` 期间让出循环，请求也被移到工作线程，两个任务可以交错推进。如果请求一直挂住，`good()` 的事件循环仍能调度其他协程，但工作线程会被占住；默认线程池被占满后，后续 `run_in_executor` 会排队，所以仍然需要请求级超时。

**展开推导。**

1. `asyncio.gather` 在同一个事件循环线程上调度两个协程。`bad()` 的 L59 `time.sleep(3)` 是同步调用，线程被睡住，第二个 `bad()` 无法推进。
2. 第一个 `bad()` 醒来后执行 L60 的同步 `requests.get`，这 1 秒同样阻塞线程；请求返回后第一个协程结束，第二个才开始，重复 3+1 秒。
3. `good()` 的 L79 `await asyncio.sleep(3)` 把两个协程都挂起，计时器到期后两个协程都恢复；L83 的 `run_in_executor` 把两个 `requests.get` 提交给线程池，默认池至少能同时跑这两个，1 秒后都返回。
4. 因此 `bad` 的总耗时是两个任务串行之和，`good` 的总耗时是“共同等待 + 并行请求”，接近较慢的那个请求。

| 写法 | 两个任务的总耗时 | 事件循环在等待期间 | 并发来源 |
|---|---|---|---|
| `bad()` × 2 | 约 8 秒 | 被占住 | 无 |
| `good()` × 2 | 约 4 秒 | 可调度其他协程 | `asyncio.sleep` + 线程池 |

**递进追问。**

**追问 1 · 把 `good()` 里的 `run_in_executor` 换成直接 `requests.get`，但保留 `await asyncio.sleep(3)`，两个任务总耗时是多少？** 前面的 3 秒仍然重叠，但两个同步请求会串行，各 1 秒，总耗时约 5 秒。也就是说，只把 sleep 改成异步还不够；任何同步阻塞调用都要移出事件循环，否则它后面的部分仍会串行。

**追问 2 · `run_in_executor` 让请求“变快”了吗？** 没有。单个请求仍然是 1 秒；它只是把请求从事件循环线程移到工作线程，让循环在等待期间能跑别的协程。并发收益来自多个请求可以同时在多个线程里等待，而不是单个请求被加速。

**常见误答。** “把 `requests.get` 放进 `run_in_executor` 就变成异步请求，所以不会阻塞。” 不对，线程里的 `requests.get` 仍然是同步阻塞；被解放的是事件循环线程，不是请求本身。另一个误答是“`time.sleep` 在 async 函数里只影响当前协程”，实际上它会阻塞整个事件循环线程。
