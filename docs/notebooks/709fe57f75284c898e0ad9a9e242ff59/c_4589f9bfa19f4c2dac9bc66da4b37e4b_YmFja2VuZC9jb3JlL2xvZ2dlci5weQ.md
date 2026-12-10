# backend/core/logger.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/logger.py`，共 146 行。它在标准库 `logging` 上包了一层，支持 `logger.info("事件名", key=value)` 的结构化写法和 `logger.info("模板 %s", 值)` 的老写法；`configure_logging()` 在启动时配置控制台 + 轮转文件日志。

## 包装类 _Logger（L13–43）

```python
class _Logger:
    def __init__(self, name: str):
        self._log = logging.getLogger(name)

    def _fmt(self, event: str, **kw) -> str:
        if kw:
            return event+" | "+" ".join(
                f"{k}={v!r}" for k, v in kw.items()
            )
        return event
```

**两种写法。** `_fmt` 把 `event` 和 `**kw` 拼成 `event | k=v k2='字符串'`；`{v!r}` 给字符串加引号，方便区分值和类型。没有 kwargs 时只返回事件名。

**标准库委托。** `_Logger` 不自己管理 handler，只调用 `logging.getLogger(name)`；真正的输出格式、级别、文件轮转由 `configure_logging()` 配置到 root logger。

## 各级别方法（L45–82）

```python
def debug(self, event: str, **kw): ...
def info(self, event: str, *args, **kw):
    if args:
        self._log.info(event, *args)
    else:
        self._log.info(self._fmt(event, **kw))
def warning(self, event: str, *args, **kw): ...
def error(self, event: str, **kw):
    exc_info = kw.pop("exc_info", False)
    self._log.error(self._fmt(event, **kw), exc_info=exc_info)
def critical(self, event: str, **kw): ...
```

**兼容两种调用。** `info`/`warning` 有 `*args`：传位置参数时走标准库的 `%` 占位符格式化，如 `logger.info("user=%s", user_id)`；不传时走结构化 `_fmt`。`debug`/`error`/`critical` 只支持结构化写法（`error` 额外支持 `exc_info`）。

**`error` 的 `exc_info`。** `kw.pop("exc_info", False)` 把 `exc_info` 从 kwargs 里取出来，不拼进消息，再传给 `logging.error(..., exc_info=...)`；这样能打印异常堆栈，又不会把 `exc_info=True` 当成字段。

## 全局配置 configure_logging（L85–129）

```python
def configure_logging() -> None:
    settings = get_settings()
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    logging.basicConfig(
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        stream=sys.stdout,
        level=level,
        force=True,
    )
    logging.getLogger("sqlalchemy.engine").setLevel(logging.WARNING)
    logging.getLogger("sqlalchemy.pool").setLevel(logging.WARNING)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)

    log_dir = settings.log_path
    os.makedirs(log_dir, exist_ok=True)
    file_handler = RotatingFileHandler(
        os.path.join(log_dir, "app.log"),
        maxBytes=10 * 1024 * 1024,
        backupCount=1,
        encoding="utf-8",
    )
    file_handler.setLevel(level)
    file_handler.setFormatter(logging.Formatter(
        "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
    ))
    logging.getLogger().addHandler(file_handler)
```

**`force=True`。** 在配置前移除并关闭 root logger 上已有的 handlers，再装新的控制台 handler；重复调用不会叠加文件 handler。代价是它也会移除 uvicorn/第三方库装在 root 上的 handler，可能改变它们的格式。

**降低第三方噪音。** SQLAlchemy engine/pool、httpx/httpcore 调到 WARNING；否则 SQL 和 HTTP 日志会刷屏。

**文件轮转。** `app.log` 单文件 10MB，保留 1 个备份 `app.log.1`；`encoding="utf-8"` 防中文乱码。`log_path` 来自 `Settings`，默认是工程根 `logs/`。

## 工厂 get_logger（L131–146）

```python
def get_logger(name: str) -> _Logger:
    return _Logger(name)

if __name__ == '__main__':
    configure_logging()
    log = get_logger("demo")
    log.info("user.login", user_id="u1", role="student")
    log.warning("cache.miss", key="abc")
```

**用法。** 每个模块 `logger = get_logger(__name__)`；`name` 进入标准库 logger 名，日志格式里会显示模块名。

## 面试题

### 题 1 · 结构化日志和 `%s` 模板能混用吗？`error(exc_info=True)` 怎么处理？

**面试官问法。** `logger.info("user.login", user_id="u1")` 和 `logger.info("user=%s", user_id)` 分别输出什么？`logger.error("失败", error=str(e), exc_info=True)` 里的 `exc_info` 会被当成字段拼进消息吗？如果混用 `args` 和 `kw` 会怎样？

**口述答案。** 第一种走 `_fmt`，输出 `user.login | user_id='u1'`；第二种因为传了位置参数，直接交给标准库按 `%s` 格式化，输出 `user=u1`。`error` 会 `pop("exc_info")`，把它传给 logging 而不是拼进消息，所以能打印堆栈。混用 `args` 和 `kw` 时，`info`/`warning` 优先走 `args` 分支，`kw` 会被忽略（不会报错，但字段丢了）。

**展开推导。**

1. `_fmt` 只在没有 `args` 时使用；`info`/`warning` 用 `if args` 分流。
2. `debug`/`error`/`critical` 没有 `*args`，只接受结构化 kwargs；传位置参数会 `TypeError`。
3. `error` 的 `exc_info` 从 kwargs 弹出，避免 `exc_info=True` 被格式化成字段。
4. 混用 `logger.info("user=%s", user_id, role="student")`：走 `args` 分支，`role` 被忽略；标准库可能因为占位符/参数数量不匹配报错。

| 调用 | 输出/行为 |
|---|---|
| `info("user.login", user_id="u1")` | `user.login | user_id='u1'` |
| `info("user=%s", "u1")` | `user=u1` |
| `error("失败", error="x", exc_info=True)` | 消息 + 堆栈 |
| `info("x=%s", 1, role="student")` | `role` 被忽略 |

**递进追问。**

**追问 1 · 为什么字符串值要加 `!r`？** 让 `'u1'` 带引号，和数字 `1`、布尔 `True` 区分；排查时能看出类型，也避免空字符串/空格看不清。

**追问 2 · 生产日志应该用 JSON 吗？** 结构化键值对适合人读；接入 ELK/Loki 时，JSON 更利于检索。当前 `_fmt` 是“文本 + 键值”，介于两者之间；要机器解析可以换 `structlog`/JSON formatter。

**常见误答。** “`info` 同时支持 args 和 kwargs，会合并输出。” 不会，`args` 优先，kwargs 被忽略；这是兼容两种写法的副作用。

### 题 2 · `configure_logging()` 调两次会怎样？

**面试官问法。** `configure_logging()` 里有 `logging.basicConfig(force=True)`，然后又 `logging.getLogger().addHandler(file_handler)`。如果 lifespan 重载/测试里调用两次，会发生什么？`force=True` 清掉了什么？会不会重复写 `app.log`？如果不写 `force=True` 呢？

**口述答案。** `force=True` 会先移除并关闭 root logger 上已有的 handlers，再装新的控制台 handler；所以第二次调用不会叠加文件 handler，`app.log` 不会重复写。但它也会移除 uvicorn/第三方库装在 root 上的 handler，可能改变它们的格式。如果不写 `force=True`，`basicConfig` 在已有 handler 时可能不生效，而 `addHandler(file_handler)` 仍会新增，才可能出现重复。

**展开推导。**

1. `basicConfig(force=True)` 移除 root handlers（包括上一次的 file handler），配置 stdout。
2. `addHandler(file_handler)` 在清空后的 root 上新增一个文件 handler。
3. 第二次调用：`force=True` 再把上一次的文件 handler 移除/关闭，然后新增一个；不会叠加。
4. 如果去掉 `force=True`，`basicConfig` 可能因为 root 已有 handler 而跳过；`addHandler` 仍会新增，重复风险来自这里。

| 写法 | 重复调用结果 |
|---|---|
| `force=True` + `addHandler` | 替换 root handlers，不重复 |
| 无 `force` + `addHandler` | 可能重复/旧 handler 残留 |
| 只 `basicConfig` 无 force | 第二次可能不生效 |

**递进追问。**

**追问 1 · 为什么 uvicorn 的日志格式可能被改掉？** uvicorn 也会配置 root/uvicorn logger 的 handler；`force=True` 清空 root handlers，可能让它的访问日志格式变成我们的统一格式。这不是 bug，但要意识到启动顺序会影响日志外观。

**追问 2 · 测试里怎么避免日志互相污染？** 在 fixture 里保存/恢复 handlers，或给测试单独配置 logger；不要在每个测试里反复 `configure_logging()`。也可以把 `force` 做成参数，测试时关闭。

**常见误答。** “`addHandler` 会自动去重。” 不会，它只是追加；去重/清空靠 `force=True` 或手动 remove。
