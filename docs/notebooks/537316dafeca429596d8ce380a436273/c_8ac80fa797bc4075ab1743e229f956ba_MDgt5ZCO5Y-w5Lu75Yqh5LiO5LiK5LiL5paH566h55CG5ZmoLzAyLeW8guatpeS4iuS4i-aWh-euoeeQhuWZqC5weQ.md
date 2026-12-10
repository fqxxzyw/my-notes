# 02-异步上下文管理器.py 源码精讲

## 文件定位与前置知识

同步和异步上下文管理器都可用生成器表达进入与退出。区别在于异步入口和退出可以等待。

对应原文件 `08-后台任务与上下文管理器/02-异步上下文管理器.py`。以下代码块从第一行到最后一行依次给出原文。

## 先理解文件资源和 yield 暂停（L1–25）

```python
# with open("data.txt", "w") as f:
#     f.write("hello")
# 不用你手动调用 f.close()，离开 with 缩进块时文件会自动关闭

# def my_gen():
#     for i in range(1, 4): # 1~3
#         print(f"{i}：第{i}段")
#         yield '生成器返回值'
#         # 执行到yield会「暂停」
#         # 被next()时:
#         # 1. 返回yield后边的值
#         # 2. 继续往下执行，直到下一个yield再「暂停」
#
# # 注意：此时函数体一行都还没执行！只是创建了生成器
# g = my_gen()
# print("=== 第1次 next ===")
# next(g) # 让它跑到第一个 yield 处暂停 → 打印 1
# print("=== 第2次 next ===")
# next(g) # 让它从 yield 之后「继续」 → 打印 2
# print("=== 第3次 next ===")
# next(g) # 让它从 yield 之后「继续」 → 打印 3
# # 再next(g)就报错：没东西yield了！


from contextlib import contextmanager
```

开头两组例子是注释。with 管文件退出，普通生成器每次 next 推进到下一个 yield，耗尽时报 StopIteration。

**分步推演**

1. 按注释假想执行
2. 第一次 next 推进第1段并给出字符串
3. 第二、三次得到后续片段
4. 第四次耗尽

## 同步资源如何传进 as（L26–37）

```python
@contextmanager
def managed_resource():
    print("【准备】打开资源") # 进入 with 时执行
    yield "aaa", 'bbb' # 把 yield 的值交给 as 后面的变量
    print("【收尾】关闭资源") # 离开 with 时执行

with managed_resource() as res:
    print(f"正在使用：{res}")


import asyncio
from contextlib import asynccontextmanager
```

managed_resource 先打印准备，yield 把两个字符串打包成元组给 res，正常退出后运行收尾。

**分步推演**

1. 打印准备
2. res=('aaa','bbb') 并打印使用
3. 打印收尾

## 等待初始化再进入业务（L38–51）

```python
@asynccontextmanager
async def lifespan():
    # yield 之前 = 启动
    print("【启动】异步加载模型 / 连接数据库")
    await asyncio.sleep(0.5) # 这里可以写异步操作
    yield
    # yield 之后 = 关闭
    print("【关闭】异步释放资源")

async def main():
    async with lifespan():
        print("应用运行中……")

asyncio.run(main())
```

进入 lifespan 后先异步 sleep 半秒，裸 yield 让业务运行，正常退出再打印关闭。当前收尾没有 finally，异常路径可跳过。

**分步推演**

1. 输出异步加载日志
2. 等待约0.5秒
3. 输出应用运行
4. 输出异步释放资源

## 面试题

### 题 1 · `with managed_resource() as res` 里，`res` 是什么？异常时“收尾”还会打印吗？

**面试官问法。** L51–58 用 `@contextmanager` 定义 `managed_resource`，`yield "aaa", 'bbb'`，然后在 `with ... as res` 里打印 `res`。`res` 的值是什么？“【准备】”和“【收尾】”分别在什么时机打印？如果把 with 块改成先打印再 `raise ValueError`，`【收尾】` 还会打印吗？调用方看到什么？

**口述答案。** `res` 是元组 `("aaa", "bbb")`，因为 `yield` 后面的两个值被一起交出，没有解包。`【准备】` 在进入 with 时打印，`【收尾】` 在正常退出时打印。块内抛异常时，异常被抛回 `yield` 处；当前代码没有 `try/finally`，`yield` 之后的 `【收尾】` 会被跳过，`ValueError` 传给调用方。

**展开推导。**

1. `@contextmanager` 把生成器函数包装成上下文管理器；`with` 进入时调用 `__enter__`，执行到 `yield`，把 `yield` 的值交给 `as`。
2. L54 的 `yield "aaa", 'bbb'` 是一个元组表达式，所以 `res == ("aaa", "bbb")`；不是两个变量。
3. 正常退出时，`__exit__` 恢复生成器，执行 L55 的 `print("【收尾】...")`。
4. 块内异常时，`__exit__` 把异常抛回 `yield`；L55 不在 `try/finally` 里，生成器带着异常结束，收尾不执行，异常继续传播。

| 场景 | 准备 | 收尾 | 调用方 |
|---|---|---|---|
| 正常退出 | 打印 | 打印 | 无异常 |
| 块内抛 ValueError | 打印 | 不打印 | 看到 ValueError |
| `try/finally` 包裹 yield | 打印 | 打印 | 仍看到 ValueError |

**递进追问。**

**追问 1 · 怎样让异常时也执行收尾？** 把 `yield` 放进 `try`，把收尾放进 `finally`：`try: yield ... finally: print("【收尾】...")`。`finally` 会执行，但默认不会吞掉异常；需要吞掉时要在生成器里捕获并决定是否 `return`，这会改变上下文管理器语义。

**追问 2 · `yield` 为什么只写一次？** 这个协议用一次 `yield` 作为“进入”和“退出”的分界：yield 之前是 `__enter__`，yield 之后是 `__exit__`。写多个 yield 不符合 `contextmanager` 的预期，第二次 `__exit__` 恢复时可能遇到 StopIteration 或行为不确定。

**常见误答。** “`with` 退出时一定会执行 `yield` 之后的代码。” 只在正常退出或 `try/finally` 捕获时成立；未处理的异常会跳过直线代码。这个误答在块内不抛异常时看起来成立。

### 题 2 · `async with lifespan()` 的 0.5 秒等待发生在什么时候？换成 `time.sleep` 呢？

**面试官问法。** L76–89 的 `lifespan` 在 `yield` 之前打印“启动”，然后 `await asyncio.sleep(0.5)`，之后才是 `yield`。`async with lifespan():` 进入时，什么时候打印“启动”？0.5 秒等待发生在业务打印之前还是之后？“关闭”什么时候打印？如果把 `await asyncio.sleep(0.5)` 换成 `time.sleep(0.5)`，输出顺序会变吗？其他协程会受影响吗？

**口述答案。** “启动”在进入 `async with` 时打印，0.5 秒等待发生在业务打印之前，因为它在 `yield` 之前；“关闭”在正常退出时打印。换成 `time.sleep(0.5)` 后，单任务的输出顺序不变，但这 0.5 秒会阻塞整个事件循环线程，其他协程无法推进；`asyncio.sleep` 会挂起当前协程，让循环调度别的任务。

**展开推导。**

1. `async with lifespan()` 调用 `__aenter__`，启动异步生成器，执行 L79 的打印和 L80 的 `await asyncio.sleep(0.5)`。
2. `await` 让出控制权，0.5 秒后恢复，执行到 L81 的 `yield`，`__aenter__` 完成，进入 with 块打印“应用运行中”。
3. 正常退出时，`__aexit__` 恢复生成器，执行 L83 的“关闭”；如果块内异常，异常抛回 yield，当前没有 try/finally，关闭会被跳过。
4. `time.sleep` 不 await，直接占住事件循环线程；单任务时看起来只是等了 0.5 秒，但如果有并发任务，它们会被一起卡住。

| 写法 | 单任务输出 | 等待期间其他协程 |
|---|---|---|
| `await asyncio.sleep(0.5)` | 启动 → 应用 → 关闭 | 可调度 |
| `time.sleep(0.5)` | 启动 → 应用 → 关闭 | 被阻塞 |

**递进追问。**

**追问 1 · 为什么 `contextmanager` 里不能写 `await`？** 普通生成器的 `__enter__`/`__exit__` 是同步方法，不能 await；`asynccontextmanager` 生成异步生成器，`__aenter__`/`__aexit__` 可以等待。进入/退出需要异步 I/O 时，必须用异步版本。

**追问 2 · 块内异常时“关闭”会打印吗？** 不会，和同步版本一样：异常抛回 `yield`，当前关闭代码不在 `try/finally` 里，会被跳过。要保证清理，把 `yield` 放进 `try`，关闭逻辑放进 `finally`。

**常见误答。** “`async with` 会自动处理异常并执行清理。” 不会，它只负责调用 `__aenter__`/`__aexit__`；清理是否执行取决于生成器里的 `try/finally`。这个误答在正常退出时看起来成立。
