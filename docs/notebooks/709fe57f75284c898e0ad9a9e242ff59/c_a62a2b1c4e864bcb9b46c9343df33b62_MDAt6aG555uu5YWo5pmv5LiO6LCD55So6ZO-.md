# EduAgent 项目全景与调用链

> 本文属于 `youmd/` 源码精讲，面试题手册见 [`../面试手册/`](../面试手册/README.md)。
>
> 基于仓库 `D:/soft/python/EduAgentCode` 当前代码整理。目标不是复述 README，而是把“一次请求从哪个入口进来、经过哪些层、最后写到哪里”讲清楚，为后面的面试题提供地图。

## 1. 分层结构

```
Vue3 前端 (:3000)
   │ HTTP / SSE
FastAPI (:8000)
   ├── /api/v1/auth        登录、JWT
   ├── /api/v1/qa          QA 同步 / SSE / 历史
   ├── /api/v1/exam        试卷提交 / 状态 / 教师确认
   ├── /api/v1/resume      简历上传 / 报告
   ├── /api/v1/interview   面试 setup / chat / report
   └── /api/v1/unified     统一助手入口（意图路由 + SSE）
   │
Orchestrator
   ├── 单 Agent 直达
   └── Pipeline：resume → interview（求职全链路）
   │
四个 LangGraph Agent
   ├── qa         RAG 问答：分类 → 检索/改写 → 生成 → 记忆
   ├── exam       三轨批改 → 薄弱点 → HitL 教师确认 → 发布
   ├── resume     解析 → 结构化 → 六维度并行评分 → 诊断 → 总结
   └── interview  五阶段状态机 → 评估 → 出题/追问 → 报告
   │
公共层
   ├── LLMFactory（DeepSeek/Qwen 兼容接口、缓存、结构化输出）
   ├── QueryClassifier（MiniLM general/specialized）
   ├── BGE-M3 + Milvus Hybrid + BGE-Reranker（RAG）
   ├── Memory（AsyncPostgresSaver / MemorySaver、摘要、清理）
   ├── retry（重试 → Agent 降级 → 系统兜底）
   └── MCP Server（知识库检索、Web 搜索）
   │
数据层：PostgreSQL / Milvus / Redis? / MinIO / 本地模型权重
```

> 说明：README 提到 Redis/MinIO，但当前后端核心链路里真正强依赖的是 PostgreSQL（业务表 + checkpoint）和 Milvus（知识库）；MinIO 在简历节点有预留/上传逻辑，Redis 未在本次阅读的核心链路中作为必需依赖。面试时按代码实际使用讲，不要把 README 的选型表当成每一条都已落地。

## 2. 四个 Agent 的职责与图结构

### QA（`backend/agents/qa/`）

```
START → classify_query
  ├─ GENERAL + enable_web_search=True → web_search → generate_general → save_memory
  ├─ GENERAL + False                 → generate_general → save_memory
  ├─ PRECISE                         → retrieve
  ├─ VAGUE                           → hyde_generate → retrieve
  └─ BROAD                           → multi_query_rewrite → retrieve
retrieve
  ├─ is_high_confidence=True         → generate_rag → save_memory
  ├─ False + enable_web_search=True  → web_search → generate_direct → enqueue_pending → save_memory
  └─ False + False                   → generate_direct → enqueue_pending → save_memory
```

关键点：

- `classify_query` 同时从 DB 读 `qa_sessions.summary`，并识别“联网”指令。
- `retrieve_node` 内部调用 `backend.core.reranker.retrieve()`：BGE-M3 双向量 → Milvus Hybrid → BGE-Reranker 精排。
- 置信度取精排 Top-1，阈值 `0.75`；低于阈值才可能走联网或直答。
- `generate_direct` 会把低置信度问题写入待处理表（`enqueue_pending`），方便后续补知识库。

### Exam（`backend/agents/exam/`）

```
START → parse_word → load_questions_meta → run_three_tracks
      → aggregate_results → analyze_weak_points → notify_teacher
      → teacher_review [interrupt] → apply_teacher_decision
      → publish_results → END
```

关键点：

- 三轨：客观题字符串比对、简答题 LLM 按得分点评分、代码题沙箱/测试用例。
- `teacher_review_node` 调 `interrupt(display_data)`，图冻结并保存 checkpoint；教师通过 `Command(resume=decision)` 恢复。
- `apply_teacher_decision` 支持 `approve` / `modify`；`publish_results` 对 `exam_reviews` 先删后插，保证重复发布幂等。

### Resume（`backend/agents/resume/`）

```
START → upload_to_minio → download_pdf → extract_text
      → extract_structured → run_six_dimensions
      → diagnose_issues → generate_summary → save_results → END
```

关键点：

- 八节点线性图，**没有 checkpointer**：一次性任务，不需要断点恢复。
- `run_six_dimensions_node` 内部用 `asyncio.gather` 并行跑六个维度；每个维度最多 2 次尝试，失败给中性 50 分。
- 六维度权重和 = 1.0，加权分 `Σ(score × weight)`。

### Interview（`backend/agents/interview/`）

```
START → load_context → check_stage
  ├─ current_stage == FINISHED → generate_report → save_report → save_memory → END
  └─ else → evaluate_answer → generate_response → save_memory → END
```

关键点：

- 五阶段：`warmup → tech_base → project → closing → finished`。
- `check_stage` 是纯逻辑节点：总轮数到 `max_turns - 2`、命中结束关键词、或 CLOSING 满 2 轮 → FINISHED。
- 技术环节只有 `EXCELLENT` 才追问；项目环节 `EXCELLENT` 或 `ADEQUATE` 都可追问；每题最多追问 2 次。
- 报告生成失败 3 次后给硬编码保守报告（综合分 60）。

## 3. 一次 QA 请求的完整链路

以 `POST /api/v1/qa/chat/stream` 为例：

1. `backend/api/v1/qa.py` 的 `chat_stream` 取 `current_user`（JWT 依赖）。
2. `build_qa_graph()` 构建/取 QA 图；`build_thread_id(student_id, session_id)` 生成 checkpoint 键。
3. 组装 `initial_state`：`messages`、`student_id`、`tenant_id`、`session_id`、`course_id`、`query_type`、`enable_web_search`。
4. `graph.astream_events(..., version="v2")` 执行图。
5. 前端收到的事件：
   - `progress`：节点开始，按 `_PROGRESS_LABELS` 显示“理解问题中/召回相关文档…”。
   - `token`：只来自 `generate_rag` / `generate_direct` / `generate_general`。
   - `meta`：流结束后一次性给 `answer_mode` / `confidence` / `sources`。
   - `done`：结束；异常时是 `error`，且不再发 `meta`/`done`。
6. 图内部：
   - `classify_query` 读历史摘要、识别联网、调用规则/MiniLM 分类。
   - `retrieve` 走 BGE-M3 + Milvus + Reranker。
   - 生成节点写 `answer`、`sources`、`structured_output`，并追加 `AIMessage`。
   - `save_memory` 视情况触发摘要压缩。

## 4. 一次统一入口请求的链路

`POST /api/v1/unified/chat/stream`（`backend/api/v1/unified_chat.py`）：

1. `_pre_filter(message)`：五类社交/元场景（问候、感谢、道别、身份、功能）零 Token 直接回模板。
2. 未命中 → `_llm_route(message)`：让 `intent` 模型输出 `{"label","reason"}`，映射到 `AgentType` + `ExecutionMode`。
3. 推 `routing_decision` 事件。
4. 按 label 分发：
   - `qa` → `_stream_qa_agent`，复用 Orchestrator 缓存的 QA 图，推 `progress/token/meta/error`。
   - `exam/resume/interview` → `guidance` 引导卡片（带 `action_url`），不直接执行。
   - `multi_agent` → `pipeline_plan`，展示 resume → interview 两步。
   - `clarify` → 追问提示。
5. 最后统一推 `done`。

## 5. 公共层的关键文件

| 文件 | 作用 |
|---|---|
| `backend/main.py` | FastAPI 入口、lifespan、模型预热、MCP 子应用挂载、checkpoint 清理任务 |
| `backend/config.py` | `Settings` + `get_settings()`（lru_cache 单例） |
| `backend/dependencies.py` | 异步 DB 会话依赖、JWT `get_current_user` |
| `backend/core/llm_factory.py` | 模型路由、缓存、结构化输出、httpx 客户端 |
| `backend/core/orchestrator.py` | 单 Agent / Pipeline / 聚合 / 降级响应 |
| `backend/core/query_classifier.py` | general/specialized 二分类（MiniLM） |
| `backend/core/knowledge_base.py` | BGE-M3 编码、Milvus Hybrid 检索、upsert/delete |
| `backend/core/reranker.py` | BGE-Reranker 精排、`retrieve()` 一体化 |
| `backend/core/retry.py` | 三层兜底装饰器、各 Agent 降级 |
| `backend/core/memory.py` | checkpointer、thread_id、窗口裁剪、摘要、清理 |
| `backend/mcp_server/client.py` | JSON-RPC MCP 工具调用与 content 解析 |
| `backend/mcp_server/knowledge_base_server.py` | 知识库检索 MCP 工具 |
| `backend/mcp_server/web_search_server.py` | Tavily / DuckDuckGo 搜索 MCP 工具 |

## 6. 建议的阅读顺序

1. `backend/main.py` → `config.py` → `dependencies.py`：服务怎么起、配置怎么读、请求怎么鉴权。
2. `core/llm_factory.py` → `core/orchestrator.py`：模型怎么拿、请求怎么分发。
3. `agents/qa/graph.py` → `qa/nodes.py` 的 `classify_query` / `retrieve` / `generate_*`：RAG 主链路。
4. `core/knowledge_base.py` → `core/reranker.py`：检索与精排。
5. `core/retry.py` → `core/memory.py`：兜底与记忆。
6. `agents/exam` / `resume` / `interview` 的 `graph.py` + 关键节点：三条业务链路。
7. `api/v1/qa.py` / `unified_chat.py`：SSE 事件协议。
8. `mcp_server/*`：工具服务与客户端解析。

对应的面试题手册已单独放到 [`../面试手册/01-面试高频题与深度解析.md`](../面试手册/01-面试高频题与深度解析.md)，按这条线出题。
