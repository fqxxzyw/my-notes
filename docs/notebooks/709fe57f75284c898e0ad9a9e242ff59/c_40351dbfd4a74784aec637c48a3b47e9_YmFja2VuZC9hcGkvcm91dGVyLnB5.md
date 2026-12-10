# backend/api/router.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/api/router.py`，共 41 行。它是 API 总路由：把六个子模块的 `router` 聚合到一个 `api_router`，并在 `backend/main.py` 里统一挂到 `/api/v1`。

## 聚合六个子路由（L1–41）

```python
from fastapi import APIRouter
from backend.api.v1 import (
    auth, qa, exam, resume, interview, unified_chat)

api_router = APIRouter()

api_router.include_router(
    auth.router,
    prefix="/auth",
    tags=["认证"]
)
api_router.include_router(
    unified_chat.router,
    prefix="/chat",
    tags=["AI助手"]
)
api_router.include_router(
    qa.router,
    prefix="/qa",
    tags=["智能问答"]
)
api_router.include_router(
    exam.router,
    prefix="/exam",
    tags=["试卷批改"]
)
api_router.include_router(
    resume.router,
    prefix="/resume",
    tags=["简历审查"]
)
api_router.include_router(
    interview.router,
    prefix="/interview",
    tags=["模拟面试"]
)
```

**最终路径。** `backend/main.py` 用 `app.include_router(api_router, prefix="/api/v1")`，所以：

| 子路由 | 完整前缀 | 典型接口 |
|---|---|---|
| `auth` | `/api/v1/auth` | `/login`、`/me` |
| `unified_chat` | `/api/v1/chat` | `/stream` |
| `qa` | `/api/v1/qa` | `/chat`、`/chat/stream`、`/sessions/{id}/history` |
| `exam` | `/api/v1/exam` | 提交、状态、教师确认 |
| `resume` | `/api/v1/resume` | 上传、报告 |
| `interview` | `/api/v1/interview` | setup、chat、report |

**tags 的作用。** 只影响 OpenAPI/Swagger 分组，不影响路由匹配；`tags=["认证"]` 会让 `/docs` 里这些接口归到“认证”组。

**顺序。** `include_router` 的顺序一般不影响匹配，除非两个路由的路径完全相同；FastAPI 按注册顺序匹配，先注册的优先。这里的路径前缀不同，不存在冲突。

## 面试题

### 题 1 · `/qa/chat` 的完整路径是怎么拼出来的？

**面试官问法。** `backend/api/v1/qa.py` 里写的是 `@router.post("/chat")`，`backend/api/router.py` 给 qa 加了 `prefix="/qa"`，`backend/main.py` 又给总路由加了 `prefix="/api/v1"`。最终请求路径是什么？如果 `qa.py` 里写 `@router.post("/qa/chat")`，会变成什么？

**口述答案。** 最终是 `/api/v1/qa/chat`。三层前缀依次拼接：`/api/v1` + `/qa` + `/chat`。如果 `qa.py` 里再写 `/qa/chat`，会变成 `/api/v1/qa/qa/chat`，多了一层。

**展开推导。**

1. `qa.router = APIRouter()`；`@router.post("/chat")` 注册的是相对路径 `/chat`。
2. `api_router.include_router(qa.router, prefix="/qa")` 把相对路径变成 `/qa/chat`。
3. `app.include_router(api_router, prefix="/api/v1")` 再加一层，变成 `/api/v1/qa/chat`。
4. 子路由内部的路径不要重复写父级前缀，否则会出现 `/qa/qa`。

| 层级 | 前缀 | 结果 |
|---|---|---|
| qa 子路由 | `/chat` | `/chat` |
| api_router | `/qa` | `/qa/chat` |
| app | `/api/v1` | `/api/v1/qa/chat` |

**递进追问。**

**追问 1 · 两个子路由注册了同一个完整路径会怎样？** FastAPI 先匹配先注册的路由；后注册的同路径可能被遮蔽，Swagger 里也可能只显示一个。避免重复路径，或用不同 method 区分。

**追问 2 · `tags` 会影响鉴权吗？** 不会，tags 只是 OpenAPI 分组；鉴权靠 `Depends(get_current_user)` 或中间件。

**常见误答。** “`prefix` 会替换子路由里的路径。” 不会，它是拼接；子路由路径是相对前缀。

### 题 2 · 为什么统一入口挂在 `/chat`，而不是 `/unified`？

**面试官问法。** `unified_chat.router` 的前缀是 `/chat`，和 qa 的 `/qa` 分开。这样设计有什么好处？如果前端要调统一入口和 QA 专用入口，路径分别是什么？会不会和 qa 的 `/chat` 冲突？

**口述答案。** 统一入口是 `/api/v1/chat/stream`，QA 专用入口是 `/api/v1/qa/chat` 和 `/api/v1/qa/chat/stream`；前缀不同，不冲突。统一入口负责跨 Agent 路由，QA 专用入口直接进 QA，职责分开；前端可以根据场景选择。

**展开推导。**

1. `unified_chat.router` 的 `@router.post("/stream")` + `/chat` + `/api/v1` = `/api/v1/chat/stream`。
2. `qa.router` 的 `/chat` + `/qa` + `/api/v1` = `/api/v1/qa/chat`；`/chat/stream` = `/api/v1/qa/chat/stream`。
3. 统一入口会先做规则拦截/LLM 路由，可能引导到 exam/resume/interview；QA 专用入口直接构建 QA 图。
4. 路径分开让前端可以明确选择“统一助手”还是“纯问答”。

| 入口 | 路径 | 行为 |
|---|---|---|
| 统一助手 | `/api/v1/chat/stream` | 规则 + LLM 路由 + 分发 |
| QA 同步 | `/api/v1/qa/chat` | 直接 QA 图 |
| QA 流式 | `/api/v1/qa/chat/stream` | 直接 QA 图 SSE |

**递进追问。**

**追问 1 · 统一入口的 `/chat` 会不会让人误以为是 QA？** 命名上确实容易混淆；更清晰的做法是 `/assistant` 或 `/unified`。当前代码靠前缀区分，前端要知道语义。

**追问 2 · 两个入口的鉴权一样吗？** 都用 `Depends(get_current_user)`；统一入口在函数参数上声明，QA 也是。鉴权逻辑一致。

**常见误答。** “`/api/v1/chat` 和 `/api/v1/qa/chat` 是同一个接口。” 不是，前者是统一路由入口，后者是 QA 专用入口。
