# test/check_qa_httpapi.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/test/check_qa_httpapi.py`，共 201 行。它是**QA Agent HTTP 接口的手工场景测试**，覆盖 8 个场景：GENERAL、PRECISE、VAGUE、BROAD、低置信度、Web 兜底、多轮记忆、SSE 流式。

前置条件：

- 后端已启动（`localhost:8000`）；
- PostgreSQL + Milvus + 知识库已就绪；
- `student01/Student@123456` 存在；
- LLM 可用；Web 场景可选依赖搜索 MCP。

前置知识：

- `POST /qa/chat` 返回 `ChatResponse`：`answer`、`answer_mode`、`confidence`、`sources`、`fallback_used`（qa.py L28–34）；
- `answer_mode` 取值：`general` / `rag` / `llm_direct` / `web_augmented`；
- `confidence` 是检索精排的 Top-1 分数（GENERAL 固定 1.0），不是 LLM 自评。

## 工具函数（L14–72）

```python
def login() -> str:
    resp = httpx.post(f"{BASE_URL}/auth/login",
                      json={"username": USERNAME, "password": PASSWORD},
                      trust_env=False)
    resp.raise_for_status()
    return resp.json()["access_token"]
```

```python
def chat(token, message, session_id=SESSION_A, enable_web_search=False) -> dict:
    resp = httpx.post(f"{BASE_URL}/qa/chat",
        headers={"Authorization": f"Bearer {token}"},
        json={"session_id": session_id, "message": message,
              "enable_web_search": enable_web_search},
        timeout=190.0, trust_env=False)
    resp.raise_for_status()
    return resp.json()
```

**超时。** 普通问答 190 秒，SSE 160 秒；说明 RAG + LLM 可能很慢。`trust_env=False` 避免代理。
`stream_chat`（L43–62）用 `httpx.stream` 读 SSE，只打印 `data:` 行，JSON 解析失败则打印原文。
`print_result`（L65–72）直接索引 `answer_mode/confidence/sources/answer`；若接口返回错误结构，会 `KeyError`。

## 八个场景

### 场景① GENERAL（L80–90）

```python
r = chat(token, "你好，请介绍一下你自己")
assert r["answer_mode"] == "general"
assert r["confidence"] == 1.0
assert "📚" not in r["answer"]
```

**路径。** `/qa/chat` 不走统一入口的 `_pre_filter`；这里由 QA 图的 `classify_query` 规则判断。句子含“介绍一下你自己”，命中 `_GENERAL_KEYWORDS`，所以 `query_type=GENERAL`，走 `generate_general`。
**断言依据。** `generate_general_node` 固定 `structured_output.confidence=1.0`、`answer_mode="general"`（无 Web 结果），并且不拼 `📚 参考来源`。
**风险。** 如果规则/分类器改动导致被判成专业问题，断言失败。

### 场景② PRECISE（L92–104）

```python
r = chat(token, "课程中关于HNSW的剪枝怎么实现？")
assert r["answer_mode"] == "rag"
assert r["confidence"] >= 0.75
assert len(r["sources"]) > 0
assert "📚" in r["answer"]
```

**路径。** 含“课程” → `_rule_classify_specialized`；策略快判无 VAGUE/BROAD 关键词 → `PRECISE` → `retrieve` → 高置信度 → `generate_rag`。
**断言依据。** `generate_rag_node` 会拼 `📚 **参考来源**`，并把 `sources` 去重后返回。
**风险。** 知识库没有相关内容时置信度可能低于 0.75，走 `llm_direct`，断言失败；这取决于真实知识库。

### 场景③ VAGUE（L106–115）

```python
r = chat(token, "课程没懂")
# 不断言，提示看日志 hyde_generate.done
```

**路径。** 含“课程” → 专业；长度 ≤6 且含“没懂” → `VAGUE` → `hyde_generate` → `retrieve`。
**验证方式。** 脚本只发送请求并打印，正确性靠后端日志；没有断言。若分类策略变化，可能走别的分支。

### 场景④ BROAD（L117–125）

```python
r = chat(token, "课程里HNSW全面总结一下核心概念")
# 提示看日志 multi_query_rewrite.done
```

**路径。** 含“课程” → 专业；含“全面/总结” → `BROAD` → `multi_query_rewrite`。同样无断言，靠日志。

### 场景⑤ 低置信度（L127–140）

```python
r = chat(token, "向量数据库的高可用架构怎么设计")
assert r["answer_mode"] in ("llm_direct", "rag")
if r["answer_mode"] == "llm_direct":
    assert "⚠️" in r["answer"]
```

**意图。** 知识库没有的问题应走 `llm_direct`，并在回答里带 ⚠️ 说明。
**但脚本允许 `rag`**：如果知识库恰好有相关内容，场景不触发，脚本打印提示让你换问题。因此这个断言很弱，不能保证低置信度路径被覆盖。

### 场景⑥ Web 兜底（L142–155）

```python
r = chat(token, "向量数据库的高可用架构怎么设计", enable_web_search=True)
if r["answer_mode"] == "web_augmented":
    assert len(r["sources"]) > 0
else:
    print("Web Search MCP 可能未启动...")
```

**意图。** 低置信度 + 联网 → `web_search` → `generate_direct`，`answer_mode=web_augmented`，`sources` 是 URL。
**条件性断言。** 如果检索高置信度，仍走 RAG，不会变成 `web_augmented`；脚本只打印，不失败。

### 场景⑦ 多轮记忆（L157–190）

```python
r1 = chat(token, "课程中HNSW的剪枝怎么实现", session_id=SESSION_B)
r2 = chat(token, "其中有哪些核心概念", session_id=SESSION_B)
keywords = ["HNSW", "剪枝"]
found = any(kw in r2["answer"] for kw in keywords)
assert found
```

**路径。** 同一 `session_id` → 同一 thread_id → MemorySaver 恢复历史；第二轮的“其中”应指代第一轮。
**风险。** 这是**语义断言**，模型回答可能用同义词而不出现这两个字符串，导致假失败；反过来，回答里碰巧出现“HNSW”也不一定证明记忆生效。

随后校验历史接口：

```python
hist = httpx.get(f"{BASE_URL}/qa/sessions/{SESSION_B}/history", ...).json()
assert hist["total_turns"] == 2
```

`total_turns` 统计 `role=="user"` 的消息数，两轮就是 2；它依赖 checkpointer 能读到同一 thread_id 的 State。如果 PG saver 与 MemorySaver 切换、或进程重启，历史可能丢失，断言失败。

### 场景⑧ SSE（L192–201）

```python
stream_chat(token, "简短介绍一下python，10字以内", session_id="stream-test-001")
```

只打印事件，不校验顺序/字段。注释期望 `progress → token × N → meta → done`，但没有任何断言。

## 执行前状态 → 条件命中 → 执行后断言

| 场景 | 请求条件 | 预期分支 | 断言 |
|---|---|---|---|
| ① GENERAL | `你好，请介绍一下你自己` | `generate_general` | mode=general、conf=1.0、无 📚 |
| ② PRECISE | 含课程 + 具体技术问题 | `retrieve → generate_rag` | mode=rag、conf≥0.75、sources 非空、有 📚 |
| ③ VAGUE | `课程没懂` | `hyde_generate` | 无断言，看日志 |
| ④ BROAD | `课程里...全面总结` | `multi_query_rewrite` | 无断言，看日志 |
| ⑤ 低置信 | 冷门问题 | `llm_direct` | mode ∈ {llm_direct, rag}；direct 时含 ⚠️ |
| ⑥ Web | 同问题 + 联网 | `web_augmented` | 仅当 web_augmented 时 sources 非空 |
| ⑦ 记忆 | 同 session 两轮 | 历史续接 | 第二轮含 HNSW/剪枝；total_turns=2 |
| ⑧ SSE | 短问题 | 流式 | 无断言，仅打印 |

## 面试题

### 题 1 · `confidence` 是什么？为什么 GENERAL 固定 1.0、PRECISE 要求 ≥0.75？

**面试官问法。** `/qa/chat` 返回的 `confidence` 是 LLM 的置信度吗？GENERAL 路径为什么是 1.0？PRECISE 的 0.75 阈值从哪来？如果知识库没有相关内容，`confidence` 会怎样？这个指标能直接当“回答正确率”吗？

**口述答案。** `confidence` 是检索/精排的 Top-1 分数，不是 LLM 自评。GENERAL 不走检索，`generate_general_node` 固定写 1.0。0.75 是 QA 图判定 `is_high_confidence` 的阈值：≥0.75 走 `generate_rag`，否则走 `llm_direct` 或联网。知识库没有相关内容时 Top-1 分数低，`confidence` 低。它只反映检索相关性，不等于回答正确率，所以还需要 LLM Judge 评估正确性。

**展开推导。**

1. `retrieve_node` 取 rerank 后 Top-1 的 score 作为 confidence。
2. `_route_by_confidence` 用 `is_high_confidence` 分流。
3. `generate_rag` 把 confidence 放进 `structured_output`。
4. GENERAL 节点没有检索，硬编码 1.0。
5. `ChatResponse` 从 `structured_output.confidence` 取值。

| 路径 | confidence 来源 | 典型值 |
|---|---|---|
| GENERAL | 固定 | 1.0 |
| RAG | Top-1 rerank 分 | 0–1，≥0.75 高 |
| llm_direct | 检索 Top-1（低） | <0.75 |
| web_augmented | 检索 Top-1（低） | <0.75 |

**递进追问。**

**追问 1 · 为什么不用 LLM 自评置信度？** LLM 自评通常过度自信且不稳定；检索分数是可比、可复现的信号。但检索分高也不代表生成正确，所以仍需 Judge。

**追问 2 · 0.75 是拍脑袋吗？** 是工程阈值，应在验证集上调；过高会频繁走 direct，过低会把不相关文档塞给 LLM。不同 embedding/reranker 分布不同，换模型要重标定。

**常见误答。** “confidence 是模型对自己答案的把握。” 不是，代码里它是检索分数。

### 题 2 · 这些场景测试有哪些假阳性和假阴性？

**面试官问法。** 场景③④没有断言，怎么算通过？场景⑤允许 `rag` 会不会掩盖低置信度路径未触发？场景⑦用关键词判断记忆，可靠吗？`print_result` 在接口报错时会怎样？

**口述答案。** ③④只发送请求，正确性完全靠人看日志，属于假阳性风险。⑤允许 `rag`，如果知识库恰好有内容，低置信度路径根本没被覆盖。⑦用“回答里出现 HNSW/剪枝”判断记忆，既可能因同义词假失败，也可能因碰巧出现而假通过。`print_result` 直接索引字段，接口返回错误结构会 KeyError 中断，而不是给出清晰断言。

**展开推导。**

1. ③④断言缺失：分支没走到也不会失败。
2. ⑤的 `in ("llm_direct","rag")` 是弱断言；只有 direct 分支才校验 ⚠️。
3. ⑥同理会静默跳过。
4. ⑦的语义判断依赖模型措辞，不稳定。
5. `raise_for_status` 只覆盖 HTTP 层；业务错误若仍是 200 就会漏。

| 场景 | 风险类型 | 表现 |
|---|---|---|
| ③④ | 假阳性 | 没走分支也“通过” |
| ⑤ | 覆盖不足 | 知识库有内容就不触发 |
| ⑥ | 静默跳过 | MCP 没启动也继续 |
| ⑦ | 假阳性/假阴性 | 关键词碰巧/同义词 |
| 全部 | 结构错误 | KeyError 中断 |

**递进追问。**

**追问 1 · 怎么让这些场景可回归？** 固定知识库快照、mock 分类器/检索分数、用 gold 问题与关键词做断言；对分支用日志/事件或返回的 `answer_mode` 做强断言；记忆测试改为断言历史接口的 `total_turns` 和 messages 内容。

**追问 2 · 为什么同一个问题在场景⑤和⑥结果可能不同？** ⑤不联网，低置信度走 `llm_direct`；⑥联网，低置信度走 `web_search → generate_direct`，`answer_mode=web_augmented`。但如果检索本身高置信度，两者都会走 RAG。

**常见误答。** “场景⑤断言了就一定覆盖了低置信度。” 它允许 `rag`，并没有强制触发。
