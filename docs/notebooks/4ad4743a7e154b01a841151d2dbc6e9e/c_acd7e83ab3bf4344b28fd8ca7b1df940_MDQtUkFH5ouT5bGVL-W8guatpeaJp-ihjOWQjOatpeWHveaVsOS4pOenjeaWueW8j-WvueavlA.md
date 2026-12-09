你给出的两种方式，核心目标一致：都是把会阻塞事件循环的同步函数扔到线程里去跑，避免卡住整个异步程序。但它们在使用便捷性、上下文传递和灵活性上有关键区别。**对于绝大多数场景，`asyncio.to_thread` 是更推荐的选择；只有当你需要精细控制执行器（线程池/进程池）时，才需要用到 `run_in_executor`。**

### 核心区别对比

**使用便捷性与可读性**
`to_thread` 是 Python 3.9 引入的高层封装，一行 `await asyncio.to_thread(func, *args)` 就能完成，无需手动获取事件循环，语义直观。`run_in_executor` 则需要先 `loop = asyncio.get_running_loop()`，再 `await loop.run_in_executor(None, func, *args)`，步骤更繁琐，且第一个参数 `executor` 的含义对新手不够直观。

**上下文变量（ContextVar）的传播**
这是两者一个容易被忽视但很重要的差异。`to_thread` 会**自动复制并传播当前的 `contextvars.Context`**，这意味着你在协程里设置的请求 ID、用户身份等上下文变量，在线程函数里可以直接读到。而 `run_in_executor` **默认不会自动传播上下文**，实验表明直接使用它时，线程里读到的上下文变量可能是 `unset`。如果你的代码依赖上下文变量（在 Web 框架、链路追踪中很常见），`to_thread` 的行为更符合直觉。

**灵活性与控制力**
`run_in_executor` 的强项在于**可指定执行器**。你可以传入自定义的 `ThreadPoolExecutor`（控制并发数、复用线程池），也可以传入 `ProcessPoolExecutor` 来绕过 GIL 执行 CPU 密集型任务。`to_thread` 虽然底层也是用线程池，但不暴露执行器参数，无法直接指定进程池或自定义池。不过，如果只是 IO 密集型任务且线程数够用，这个灵活性通常不是必需品。

**版本兼容性**
`to_thread` 需要 **Python 3.9+**。如果你的运行环境低于 3.9，则只能用 `run_in_executor`。

---

### 怎么选

**优先用 `asyncio.to_thread`**：当你只是想把一个普通的同步 IO 函数（如 `requests.get`、文件读写、同步数据库查询）快速、安全地放进线程执行，不关心底层线程池细节，并且需要上下文变量正常传递时，这是最干净的选择。

**考虑 `run_in_executor` 的情况**：你需要用**进程池**跑 CPU 密集任务；或者你希望**全局复用同一个自定义线程池**来统一控制最大并发数、避免频繁创建销毁线程的开销；又或者你的 Python 版本低于 3.9。

顺带一提，如果 `heavy_sync_work` 是 CPU 密集型而非 IO 密集型，无论用哪种方式，线程池都受 GIL 限制无法真正并行。那种情况下应该用 `run_in_executor` 配合 `ProcessPoolExecutor`，而不是 `to_thread`。

---

### 下面给出 `run_in_executor` 配合 `ProcessPoolExecutor` 执行 CPU 密集任务的完整示例，并说明几个容易踩的坑。

```python
import asyncio
import time
from concurrent.futures import ProcessPoolExecutor


def cpu_bound_task(n: int) -> int:
    """CPU 密集型函数：计算 1 到 n 的累加和（模拟重计算）"""
    total = 0
    for i in range(n):
        total += i * i
    return total


async def main():
    # 1. 创建进程池执行器，指定工作进程数
    #    不指定时默认用 os.cpu_count()
    with ProcessPoolExecutor(max_workers=4) as executor:
        loop = asyncio.get_running_loop()

        # 2. 把 CPU 密集函数提交到进程池，await 结果
        #    期间事件循环可以继续处理其他协程
        tasks = [
            loop.run_in_executor(executor, cpu_bound_task, 10_000_000)
            for _ in range(4)
        ]
        results = await asyncio.gather(*tasks)

    print("结果：", results)


if __name__ == "__main__":
    start = time.perf_counter()
    asyncio.run(main())
    print(f"耗时：{time.perf_counter() - start:.2f}s")
```

**关键点说明:**

**必须放在 if __name__ == "__main__": 下运行。** 这是进程池最常踩的坑。`ProcessPoolExecutor` 在 Linux 上默认用 `fork` 启动子进程，在 macOS（Python 3.8+）和 Windows 上默认用 `spawn`。`spawn` 会重新导入主模块来启动子进程，如果 `asyncio.run(main())` 没有放在 `__main__` 保护下，子进程会再次执行顶层代码，导致无限递归创建进程或直接报错。即使你在 Linux 上开发，写上这个保护也能保证代码跨平台可运行。

**执行器要显式创建并复用。** 示例中用 `with ProcessPoolExecutor(max_workers=4)` 管理生命周期，退出时自动关闭。进程的创建和销毁开销远大于线程，所以**不要每次调用都新建一个进程池**，而应该像这样在应用启动时创建一次、全局复用。`max_workers` 一般设为 CPU 核心数，超过核心数不会带来并行收益。

**传给进程池的函数和参数必须可序列化（pickle）。** 子进程是独立的内存空间，函数和参数需要通过 pickle 序列化后传过去。这意味着：lambda 函数、嵌套函数、不可 pickle 的对象（如打开的文件句柄、数据库连接、某些锁）都不能直接传。函数最好定义在模块顶层。这也是进程池相比线程池最主要的限制。

**run_in_executor 的第一个参数传 executor 对象，不要传 None。** 传 `None` 会使用默认的 `ThreadPoolExecutor`，那就退回线程池了，CPU 密集任务仍然受 GIL 限制无法真正并行。这是区分“跑线程”还是“跑进程”的关键。

**结果收集用 asyncio.gather。** 多个任务并发提交后，用 `gather` 统一等待，事件循环在等待期间可以处理其他协程。如果某个任务抛异常，`gather` 默认会向上抛出第一个异常，其余任务的结果被丢弃；需要全部结果时加 `return_exceptions=True`。

**什么时候值得用进程池:**

只有当函数确实是 **CPU 密集型**（大量计算、图像处理、数据压缩、加密解密等）且耗时足够长（比如单次几百毫秒以上）时，进程池的收益才能覆盖进程间序列化和通信的开销。如果任务本身是 IO 密集型，或者计算量很小、调用极频繁，用 `asyncio.to_thread` 或直接同步调用反而更简单高效。另外，进程池适合“少量大任务”的并行，不适合海量小任务的细粒度调度。