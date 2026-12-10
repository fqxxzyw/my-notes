# backend/config.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/config.py`，共 131 行。它是全项目唯一的配置中心：用 `pydantic-settings` 的 `BaseSettings` 从 `.env.local` 读取数据库、Milvus、LLM、本地模型路径、JWT、MCP、日志等配置；`get_settings()` 用 `lru_cache` 做全局单例。

## 工程根目录与绝对路径（L1–22）

```python
import os

def get_project_root() -> str:
    current_file = os.path.abspath(__file__)
    current_dir = os.path.dirname(current_file)
    project_root = os.path.dirname(current_dir)
    return project_root

def get_abs_path(relative_path: str) -> str:
    project_root = get_project_root()
    return os.path.join(project_root, relative_path)
```

**作用。** `get_project_root()` 从 `backend/config.py` 的绝对路径往上退两级，得到 `EduAgentCode/`；`get_abs_path("logs")` 得到 `EduAgentCode/logs`。这样无论从哪个工作目录启动，路径都稳定。

**边界。** 如果文件被移动到别的层级，退两级的假设就失效；这是“按文件位置推导根目录”的常见做法，也可以用 `pathlib.Path(__file__).resolve().parents[1]` 写得更清晰。

## Settings 配置模型（L31–112）

```python
from pydantic_settings import BaseSettings
from functools import lru_cache


class Settings(BaseSettings):
    db_host: str = "localhost"
    db_port: int = 5432
    db_name: str = "eduagent"
    db_user: str
    db_password: str

    langgraph_checkpoint_url: str = ""

    @property
    def database_url(self) -> str:
        return (
            f"postgresql+asyncpg://"
            f"{self.db_user}:{self.db_password}"
            f"@{self.db_host}:{self.db_port}/{self.db_name}"
        )

    milvus_host: str = "localhost"
    milvus_port: int = 19530
    milvus_db_name: str = "itcast"
    milvus_collection_name: str = "knowledge_base"

    deepseek_api_key: str = os.getenv('AliApiKey')
    deepseek_base_url: str = "https://llm-ec1tf88kxjol7la9.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
    deepseek_model_chat: str = "qwen3.8-max-0902"
    deepseek_model_coder: str = "qwen3.8-max-0902"

    bge_m3_model_path: str = "../models/embedding/bge-m3"
    reranker_model_path: str = "../models/reranker/bge-reranker-v2-m3"
    classifier_model_path: str = "../models/classifier/all-MiniLM-L6-v2"
    classifier_finetuned_model_path: str = "../models/classifier/query-classifier-finetuned-back"

    jwt_secret_key: str
    jwt_algorithm: str = "HS256"
    jwt_access_token_expire_minutes: int = 10080

    kb_mcp_server_url: str = "http://localhost:8000/mcp/kb"
    web_search_mcp_url: str = "http://localhost:8000/mcp/search"
    tavily_api_key: str = ""

    app_env: str = "local"
    app_debug: bool = False
    app_host: str = "0.0.0.0"
    app_port: int = 8000
    log_level: str = "INFO"
    log_path: str = get_abs_path("logs")
    default_tenant_id: str = "tenant_default"

    class Config:
        env_file = get_abs_path(".env.local")
        env_file_encoding = "utf-8"
        case_sensitive = False
        extra = "ignore"
```

**必填与可选。** `db_user`、`db_password`、`jwt_secret_key` 没有默认值，是必填；`db_host`、`db_port`、`db_name`、Milvus、LLM、路径都有默认值。缺必填项时，第一次 `Settings()` 就抛 `ValidationError`，不是等到用的时候。

**类型转换。** `db_port: int`、`milvus_port: int`、`jwt_access_token_expire_minutes: int` 会把环境变量里的字符串转成整数；`DB_PORT=abc` 会在构造时失败。

**`database_url`。** 用 `@property` 拼出 `postgresql+asyncpg://user:password@host:port/db`；密码里如果有 `@`、`:` 等特殊字符，直接拼串会出错，生产应使用 URL 编码或让驱动接受单独参数。

**`deepseek_api_key` 的隐蔽点。** 默认值是 `os.getenv('AliApiKey')`；如果环境变量不存在，默认值是 `None`。Pydantic 默认不校验默认值（`validate_default=False`），所以字段可能是 `None`，尽管注解是 `str`。要到 `init_chat_model(api_key=None)` 时才暴露。

**`Config` 元配置。** `env_file` 指向工程根目录 `.env.local`，`case_sensitive=False` 让 `DB_PORT`/`db_port` 都能匹配，`extra="ignore"` 忽略未定义键。注意：pydantic-settings 读取的是 `Settings` 对象，不会把 `.env.local` 注入 `os.environ`；需要 `os.environ` 的库（如 Langfuse）要自己 `load_dotenv`。

## 单例 get_settings（L114–130）

```python
@lru_cache()
def get_settings() -> Settings:
    return Settings()


if __name__ == '__main__':
    s = get_settings()
    print("db_host:", s.db_host)
    print("db_port:", s.db_port)
    print("database_url:", s.database_url)
    print("default_tenant_id:", s.default_tenant_id)
    print("两次 get_settings 是同一对象(lru_cache):",
          get_settings() is get_settings())
    print("环境变量获取deepseek api key:", s.deepseek_api_key)
```

**单例行为。** 第一次调用构造 `Settings()`，之后返回缓存对象；所有模块共享同一份配置。运行中改环境变量/`.env.local` 不会更新，除非 `get_settings.cache_clear()` 后重新调用。

**测试注意。** 测试里如果要换配置，先 `get_settings.cache_clear()`，再改环境变量或构造 `Settings(_env_file=...)`；不要直接改返回对象的字段，因为它是全局单例。

## 面试题

### 题 1 · 少一个必填项，什么时候报错？

**面试官问法。** `.env.local` 里删掉 `DB_USER`，运行 `uvicorn backend.main:app`。会在启动时报错，还是等第一个数据库请求才报？`get_settings()` 被 `lru_cache` 装饰，两次调用是同一个对象吗？第一次调用后改环境变量，会生效吗？

**口述答案。** 启动时就报 `ValidationError`。`backend/main.py` 在模块顶层调用 `get_settings()`，第一次构造 `Settings()` 时就会校验必填项；`db_user` 没有默认值，直接失败。`get_settings()` 是 `lru_cache` 单例，两次调用返回同一对象；第一次之后改环境变量/`.env.local` 不会更新，除非 `cache_clear()`。

**展开推导。**

1. `Settings` 继承 `BaseSettings`；`db_user: str` 没有默认值 → required。
2. `backend/main.py` 的 L27 `settings = get_settings()` 在 import 阶段执行；`backend/dependencies.py` 也在 import 阶段调用。
3. `Settings()` 读取 init 参数、环境变量、`.env.local`、默认值；缺 required → `ValidationError`，应用起不来。
4. `@lru_cache()` 缓存返回值；之后调用直接返回同一对象，不会重新读文件。

| 条件 | 时机 | 结果 |
|---|---|---|
| 缺 `DB_USER` | 启动 import | `ValidationError` |
| `DB_PORT=abc` | 启动 import | `ValidationError`（int 解析） |
| 启动后改环境变量 | 运行中 | 不生效 |
| `cache_clear()` 后 | 手动 | 重新构造 |

**递进追问。**

**追问 1 · 进程环境变量和 `.env.local` 谁优先？** 默认优先级是 init 参数 > 环境变量 > dotenv 文件 > 默认值。部署时用环境变量覆盖 `.env.local` 可行；但 `.env.local` 如果打进镜像，仍可能泄露密钥。

**追问 2 · 测试时怎么换配置？** `get_settings.cache_clear()` 后改环境变量，或 `Settings(_env_file=".env.test")`；不要直接改单例字段，避免污染其他测试。

**常见误答。** “`lru_cache` 每次调用都会重新读配置。” 不会，它缓存返回值；配置热更新需要显式清缓存或换对象。

### 题 2 · `deepseek_api_key` 注解是 `str`，缺环境变量时为什么可能是 `None`？

**面试官问法。** `deepseek_api_key: str = os.getenv('AliApiKey')`，如果进程里没有 `AliApiKey`，`Settings().deepseek_api_key` 是什么？会在启动时报错吗？到哪一步才会暴露？怎么提前发现？

**口述答案。** 默认值是 `None`；Pydantic 默认不校验默认值，所以字段可能是 `None`，尽管注解是 `str`。启动不会因为这个报错；到 `init_chat_model(api_key=None)` 发请求时才失败。要提前发现，可以给字段加 `Field(..., min_length=1)`、开启 `validate_default=True`，或在启动时显式检查必填密钥。

**展开推导。**

1. `os.getenv('AliApiKey')` 在类定义时求值一次；没有环境变量 → `None`。
2. `BaseSettings` 把这个 `None` 当作默认值；`validate_default` 默认 False，不会用 `str` 校验它。
3. `LLMFactory._build_model_kwargs` 把 `settings.deepseek_api_key` 传给 `init_chat_model`；客户端可能在请求时才拒绝 `None`。
4. 这类“注解是 str、实际是 None”的问题，在配置层最难发现，因为启动日志一切正常。

| 配置 | 启动 | 首次 LLM 调用 |
|---|---|---|
| 有 `AliApiKey` | 正常 | 正常 |
| 无 `AliApiKey` | 正常（字段 None） | 认证/参数错误 |

**递进追问。**

**追问 1 · 怎么让 Pydantic 校验默认值？** 在 `model_config` 里设 `validate_default=True`，或把字段写成 `Field(..., min_length=1)` 并确保传入；这样 `None`/空串会在启动时失败。

**追问 2 · 为什么不直接给一个占位默认值？** 占位值会让应用“看起来能启动”，但请求时才认证失败，排查更晚；密钥类配置更适合必填 + 启动失败。

**常见误答。** “注解写了 `str`，默认值就一定是字符串。” 默认值默认不校验；这是 Pydantic 的常见坑。
