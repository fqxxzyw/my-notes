# 多轮对话 RAG 详解（结合 EduRAG）

1. 核心难点：多轮 RAG 比单轮多了哪两个问题
   - 指代消解（"它/这个/详细说说/最后一章"）
   - 上下文膨胀（历史无限增长 → token 成本/超限/注意力稀释/延迟）
   - 历史"检索污染"问题

2. 整体架构（分层 ASCII 图）
   - 接入层：FastAPI + WebSocket + session_id
   - 会话层：历史存取
   - 检索层：改写后的 query → BGE-M3 双路 + RRF + Reranker
   - 生成层：history + context + question
   - 存储层：MySQL（完整历史）/ Redis（缓存+热会话）

3. 完整时序流程（一轮）
   1. 首次 create_session → uuid
   2. WS 连接带 session_id + query
   3. 服务端查 MySQL 最近5轮
   4. BM25 FAQ 先走，未命中 → RAG
   5. RAG：history 格式化、retrieve_query 拼接、检索、prompt 组装、流式生成
   6. 累积答案 → Redis 缓存 + MySQL 写历史（事务 INSERT+DELETE 超5轮）

4. 两种实现范式对比
   - 无状态：前端透传 history（rag_system 教学测试）
   - 有状态：后端 session_id 存储（生产 main_plus）
   - LangChain 封装：RunnableWithMessageHistory

5. 如何保存多轮对话
   - 数据模型：conversations(session_id, id, question, answer, timestamp)
   - 三种介质对比表：内存 InMemoryChatMessageHistory / Redis (TTL, list key) / MySQL / LangGraph checkpointer
   - 项目代码细节：_get/_update/_clear，事务、降序再反转、滑动窗口删除
   - 存储时机：流结束后写完整答案（不是逐 chunk）

6. 如何压缩上下文（核心章节）
   6.1 为什么不能全塞：token 预算公式
   6.2 策略一：滑动窗口（轮数）— history[-5:]，WINDOW_SIZE
   6.3 策略二：trim_messages 按 token/条数精确裁剪（strategy last, start_on human, include_system）
   6.4 策略三：历史摘要 summarization（LLM 压缩旧轮）— 给典型 prompt
   6.5 策略四：历史向量化检索（长期记忆，只取相关历史）
   6.6 策略五：双轨分离（项目已经在做）：
        - 检索轨：用历史问题拼 query（项目当前做法）vs 更优：LLM 指代消解改写 standalone question
        - 生成轨：只给最近5轮
   6.7 策略六：token 预算动态分配
   - 组合推荐：窗口+摘要的混合记忆（近期窗口 + 远期摘要）

7. EduRAG 当前实现的不足与优化（面试加分，体现深度）
   - 检索拼全部历史问题：噪音大、token 膨胀，建议改用 LLM 改写独立问题（给出改写 prompt 示例）
   - 意图分类器只看当前问题没看历史
   - MySQL 同步访问在 async websocket 里阻塞
   - 历史 5 轮硬编码，应按 token 动态裁剪
   - 摘要记忆缺失，超 5 轮信息永久丢失
   - 存历史的时机/失败处理

8. 高频面试追问 + 简答
   - 多轮和单轮 RAG 区别
   - 历史存哪、怎么隔离
   - 上下文超窗怎么办
   - 检索用历史还是改写
   - Redis vs MySQL 怎么选
   - 流式下怎么存历史



# 多轮对话 RAG 详解（实现 · 架构 · 流程 · 存储 · 压缩）

## 一、先想清楚：多轮比单轮难在哪

单轮 RAG 只有一条直线：`问题 → 检索 → 生成`。多轮场景多出两个必须解决的核心问题：

**1. 指代消解（Query 脱离历史就不完整）**

| 轮次  | 用户输入                 | 单看当前句能否检索   |
| ----- | ------------------------ | -------------------- |
| 第1轮 | "黑马AI课程有哪些项目？" | ✓ 可以               |
| 第2轮 | "最后一章有哪些？"       | ✗ "最后一章"指什么？ |
| 第3轮 | "详细说说"               | ✗ 完全无法独立理解   |

"它 / 这个 / 上面提到的 / 再来一个"这类省略、指代、主语缺失，直接拿去向量检索必然漏召。

**2. 上下文膨胀（历史无限增长）**

每轮都把全部历史塞进 prompt 会导致：token 成本线性增长、可能超模型上下文窗口、无关历史稀释模型注意力（"lost in the middle"）、首 token 延迟变大。所以**"保存完整历史"和"每轮只喂压缩后的历史"必须分开设计**——这是多轮 RAG 架构的第一原则。

---

## 二、整体架构（EduRAG 生产链路）

你的项目实际采用的是**有状态后端 + session 隔离**的五层架构：

```
┌─────────────────────────────────────────────────────────────┐
│ 接入层   FastAPI：/api/create_session  /api/history/{sid}    │
│          WebSocket /api/stream（流式逐token推送）            │
│          每次请求携带 session_id（UUID）                     │
├─────────────────────────────────────────────────────────────┤
│ 会话层   _get_session_history()   读最近5轮（MySQL）         │
│          _update_session_history() 写本轮 + 清理超窗记录    │
│          _clear_session_history()  重置会话                 │
├─────────────────────────────────────────────────────────────┤
│ 决策层   BM25 FAQ 精确匹配 → 命中直接答                     │
│          未命中 → BERT意图分类（通用知识/专业咨询）          │
├─────────────────────────────────────────────────────────────┤
│ 检索层   retrieve_query = 历史问题 + 当前问题                │
│          → 策略选择(直接/回溯/子查询/HyDE)                   │
│          → BGE-M3 稠密+稀疏双路 → RRF → BGE-Reranker → TopM │
├─────────────────────────────────────────────────────────────┤
│ 生成层   prompt = {history(近5轮Q/A)} + {context(检索文档)}  │
│                    + {question} + {phone} → LLM 流式生成    │
├─────────────────────────────────────────────────────────────┤
│ 存储层   MySQL conversations 表（完整会话历史）             │
│          Redis（答案缓存 + 教学方案里的热会话存储，TTL 7天） │
└─────────────────────────────────────────────────────────────┘
```

对应代码：[rag_api.py](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_api.py)（接入层）、[main_plus.py](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/main_plus.py#L181-L333)（会话层）、[rag_system.py](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_qa/core/rag_system.py#L540-L700)（检索+生成层）。

---

## 三、一轮多轮请求的完整时序

以用户追问"最后一章有哪些？"为例（见 [main_plus.py query()](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/main_plus.py#L335-L449)）：

```
前端                          FastAPI后端                    MySQL/Milvus/LLM
 │  ①POST /create_session ──→ 生成 uuid4()                    │
 │  ←──────── session_id ─────                                │
 │                                                            │
 │  ②WS连接 /api/stream        │                               │
 │  {query, session_id}  ───→  ③_get_session_history(sid) ──→ MySQL: ORDER BY ts DESC
 │                             │ ←── 最近5轮, 再[::-1]反转为时间正序
 │                             ④BM25 FAQ 匹配                  │
 │                             │  未命中                       │
 │                             ⑤【检索轨】                     │
 │                             │ retrieve_query =             Milvus
 │                             │  "课程有哪些项目？\n\n最后一章有哪些？" → BGE-M3双路+RRF+Rerank
 │                             │ ←── TopM 文档                 │
 │                             ⑥【生成轨】组装 prompt:         │
 │                             │  history: Q:A:...（近5轮）    │
 │                             │  context: 检索文档            │
 │                             ⑦llm.stream() 逐chunk ───────→ LLM
 │  ← chunk ⑧ ⑨ ⑩ （流式）  ──┤                                │
 │  ...逐字渲染...                                            │
 │                             ⑪流结束，累积出完整answer       │
 │                             ⑫Redis set_answer 缓存相同问题 │
 │                             ⑬_update_session_history ───→ MySQL事务:
 │                             │   INSERT本轮 → 读近5轮         │
 │                             │   → DELETE超出5轮 → COMMIT    │
 │  ← is_complete=True ────────                                │
```

两个关键设计细节：

- **历史是"答完再写"，不是边流边写**：流式过程中先 `collected_answer += chunk` 累积，结束后才一次性入库（[main_plus.py:419-436](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/main_plus.py#L419-L436)），避免半截答案污染历史。
- **FAQ 路径也写历史**：无论命中标准答案还是走 RAG，都更新会话表，保证历史连续。

---

## 四、多轮对话的两种实现范式

### 范式 A：无状态服务，前端透传 history

服务端不存历史，前端每轮把完整问答列表回传。你的 [rag_system.py 测试方法](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_qa/core/rag_system.py#L702-L751) 就是这种模式：

```python
history = [{'question': query1, 'answer': answer1},
           {'question': query2, 'answer': answer2}]
answer3 = "".join(rag.generate_answer_withhistory(query3, 'ai', history))
```

- 优点：服务端无状态、可水平扩展、不依赖数据库
- 缺点：历史被篡改、请求体随轮数膨胀、无法跨设备恢复、token 浪费

### 范式 B：有状态服务，后端按 session_id 存储（生产采用）

前端只传 `session_id + query`，后端自己查历史。隔离靠 UUID，会话生命周期由创建/清除接口管理。优点是安全、可恢复、可审计；代价是引入存储依赖、多实例时要共享存储（Redis/MySQL 天然满足）。

### LangChain 的封装：RunnableWithMessageHistory

你在 [01-对话记忆.py](file:///D:/code/PycharmProjects/EduRAG/02-LangChain/06-会话记忆/01-对话记忆.py) 里练过的是范式 B 的框架级实现，三个核心部件：

```python
store = {}   # {session_id: InMemoryChatMessageHistory()}

def get_history(session_id):          # 工厂函数：按 session_id 取/建历史
    if session_id not in store:
        store[session_id] = InMemoryChatMessageHistory()
    return store[session_id]

conversation_chain = RunnableWithMessageHistory(
    base_chain, get_history,
    input_messages_key="input",
    history_messages_key="chat_history")   # 自动注入 MessagesPlaceholder

chain.invoke({"input": "..."},
             config={"configurable": {"session_id": "user_001"}})
```

框架自动完成"取历史 → 塞进 prompt 的 `chat_history` 占位符 → 调模型 → 把本轮 Human/AI 消息写回"，业务代码完全无感。

---

## 五、如何保存多轮对话内容

### 5.1 数据模型

EduRAG 的 MySQL 表（`conversations`）：

| 字段                  | 作用                                         |
| --------------------- | -------------------------------------------- |
| `id`                  | 自增主键，窗口清理时定位记录用               |
| `session_id`          | 会话隔离键（UUID），所有查询必带             |
| `question` / `answer` | 一轮问答（一行存一轮，不是一条消息）         |
| `timestamp`           | DB 端 `now()` 生成，避免应用与 DB 时钟不一致 |

LangChain 系的存法则是**一条消息一行**（HumanMessage/AIMessage 分开），Redis 中 key 为 `message_store:{session_id}`，value 是 JSON 列表，`type` 字段区分角色。两种粒度选型：**Q/A 成对存储适合简单客服场景；消息级存储适合工具调用、多角色的复杂 Agent 场景。**

### 5.2 存储介质对比（面试高频）

| 介质         | 代表实现                                          | 优点                                                     | 缺点                               | 适用                         |
| ------------ | ------------------------------------------------- | -------------------------------------------------------- | ---------------------------------- | ---------------------------- |
| 进程内存     | `InMemoryChatMessageHistory` + dict               | 零依赖、最快                                             | 重启丢失、多实例不共享、有内存上限 | 本地测试、单机 demo          |
| Redis        | `RedisChatMessageHistory`                         | 快、天然 TTL 过期、可设上限（list trim）                 | 只存近期热数据、成本               | 热会话、生产首选             |
| 关系库       | EduRAG MySQL `conversations`                      | 持久化、可 SQL 审计分析、事务保证                        | 每次问答查库有延迟                 | 长期留存、会话恢复、数据分析 |
| Checkpointer | LangGraph `MemorySaver`/SqliteSaver + `thread_id` | 连**中间状态**（工具结果、任务字段）一起存，支持中断恢复 | 语义耦合工作流                     | Agent 工作流                 |

工程上最常见的是 **Redis（热，TTL 7 天）+ MySQL（冷，全量）两级**。你教学代码 [03-长期记忆.py](file:///D:/code/PycharmProjects/EduRAG/02-LangChain/06-会话记忆/03-长期记忆.py#L63-L70) 已演示 Redis 版：

```python
RedisChatMessageHistory(
    session_id=session_id,
    url="redis://:123456@192.168.88.101:6379/0",
    ttl=3600 * 24 * 7)   # 7天不活跃自动过期
```

### 5.3 项目里的三个关键工程细节

1. **读取顺序**：SQL `ORDER BY timestamp DESC LIMIT 5` 取最新，再 Python `[::-1]` 反转为时间正序喂给 LLM（[main_plus.py:206-221](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/main_plus.py#L206-L221)）——LLM 必须按对话发生顺序理解上下文。
2. **写入+清理在同一事务**：`INSERT → 读近5轮 → DELETE 不在 Top5 的旧记录 → COMMIT`，失败整体 `rollback()`，防止只插不删（[main_plus.py:262-301](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/main_plus.py#L262-L301)）。这就是**持久层的滑动窗口**。
3. **优雅降级**：历史查询/写入异常返回 `[]` 或 False，不阻断主问答链路——记忆是增强项，不能让 DB 抖动导致整个 RAG 不可用。

---

## 六、如何压缩上下文（核心）

压缩策略不是单选题，生产上通常组合使用。按由简到繁排列：

### 策略 1：滑动窗口（按轮数）

只保留最近 N 轮，你项目里用了两次：
- 生成侧：[rag_system.py:579-582](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_qa/core/rag_system.py#L577-L590) `history[-5:]` 格式化成 `Q:...\nA:...`
- 存储侧：MySQL 只保留 5 行

LangChain 版（你练过的）：
```python
messages = history.messages[-WINDOW_SIZE:]   # 只留最近2条消息
history.clear(); history.add_messages(messages)
```

缺点：按"条数"裁剪不精确——一条长答案可能顶十条短消息，仍可能超 token。

### 策略 2：trim_messages（按 token 精确裁剪）

[02-trim_messages裁剪.py](file:///D:/code/PycharmProjects/EduRAG/02-LangChain/06-会话记忆/02-.trim_messages裁剪.py#L54-L63)：

```python
trim_messages(
    messages=history.messages,
    max_tokens=1000,                 # 换成真实 token 计数器后按预算裁
    strategy="last",                 # 从尾部保留，丢最早的
    token_counter=len,               # 生产应换 tiktoken/模型tokenizer
    start_on="human",                # 保证裁剪后以用户消息开头，不破坏Q/A配对
    include_system=False)            # system提示词不参与裁剪
```

`start_on="human"` 很重要：防止窗口从半截 AIMessage 开始造成角色错乱。生产建议：固定 system + 预留 context/question 预算 + 历史用剩余额度。

### 策略 3：历史摘要（Summarization，压缩远期记忆）

窗口策略的问题是第 6 轮之前的信息**永久丢失**。摘要法解决：超过窗口的旧对话由 LLM 压缩成一段"会话摘要"，之后每轮带上摘要 + 近窗原文：

```
prompt 输入构成：
[system 人设]
[历史摘要] 用户是零基础学员，正在咨询AI课程；已介绍课程含6个项目，
          采用BGE-M3+Milvus技术栈；用户关心就业问题。
[最近2轮原文] Q:最后一章有哪些？ A:...
[检索文档 context]
[当前问题] 详细说说
```

典型摘要 prompt：

```text
请将以下对话历史逐步浓缩为一段摘要，保留：用户的身份/意图、
已确认的关键实体与事实、尚未解决的问题。丢弃寒暄与重复信息。
已有摘要：{previous_summary}
新增对话：{new_messages}
输出新摘要（300字以内）：
```

摘要本身也要增量更新（新摘要 = 旧摘要 + 新轮次再压缩），并随会话一起存库（可在 conversations 表加 `summary` 字段或单独一张表）。这就是 **"近期窗口原文 + 远期摘要"的混合记忆**，是业界主流答案。

### 策略 4：历史向量化检索（把历史也当知识库）

超长会话（客服几天内几十上百轮）连摘要都会失真，此时把每轮（或每轮摘要切片）写入独立的历史向量集合，**每轮用当前问题检索"相关的历史片段"**，而不是按时间取最近：

```
当前问题 → embed → 在「本session历史消息集合」中 ANN 检索 Top-K → 拼入 prompt
```

这其实是"对对话历史再做一层 RAG"，即 LangChain 长期记忆（Long-Term Memory）的思路。优点是与 token 总量解耦，缺点是多一次检索且可能漏时间线，通常与窗口/摘要叠加。

### 策略 5：检索轨与生成轨分离（EduRAG 已在做，但做法可升级）

这是多轮 RAG **最重要的设计点**，你的代码天然分成了两条用途不同的"历史消费路径"：

|          | 检索轨                                                       | 生成轨                    |
| -------- | ------------------------------------------------------------ | ------------------------- |
| 目的     | 让当前问题可被正确检索                                       | 让答案连贯、能指代        |
| 项目现状 | 历史问题全部拼到 query 前（[rag_system.py:645-654](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_qa/core/rag_system.py#L645-L654)） | 近 5 轮 Q/A 全文进 prompt |
| 问题     | 历史问题是噪音，会稀释稠密向量、撑爆 query                   | 见上文压缩策略            |

你当前检索轨的做法：
```python
retrieve_query = f"{history_questions}\n\n{query}"   # "课程有哪些项目？\n\n最后一章有哪些？"
```
简单有效，但有两个隐患：历史问题与当前问题主题不同会**拉偏语义向量**；拼接文本变长还会稀释 BM25 的关键词权重。

**更优做法是先做指代消解改写（Standalone Question），再检索**——这也是面试里最能体现深度的答案：

```text
你是问题改写助手。根据对话历史，把用户的最新问题改写成一个
不依赖上下文也能完整理解的独立问题，只输出改写结果。

对话历史：
Q:黑马AI课程有哪些项目？ A:共6个，依次是……（最后一章为RAG实战）
最新问题：最后一章有哪些？
独立问题：黑马AI课程项目中最后一章（RAG实战）包含哪些内容？
```

改写后的独立问题再走 BGE-M3 双路检索。判定规则也简单：意图分类器先判断当前问题是否包含指代词/缺主语，**独立成句则不改写，省一次 LLM 调用**。你 v2.0 已经有 Query 改写链路，把"多轮指代改写"作为改写的一个分支接入即可。

### 策略 6：token 预算动态分配

最终组装 prompt 时按预算切分：

```
可用窗口（如 32k）
 ├─ system + 指令模板：固定 ~500
 ├─ 检索文档 context：Top-M 截断（你已用 CANDIDATE_M 控制）
 ├─ 当前问题：~200
 └─ 剩余全部给历史 → 用 trim_messages 按 token 精确裁剪
```

这样历史长度随"检索到多少文档"动态伸缩，而不是写死 5 轮。

---

## 七、对 EduRAG 当前实现的优化清单（面试可主动讲）

1. **检索拼历史问题 → 升级为 LLM 指代改写独立问题**：减少历史噪音对稠密/稀疏双路的拉偏，和你已有的 Query 改写模块复用。
2. **意图分类器只看当前句**（[rag_system.py:599](file:///D:/code/PycharmProjects/EduRAG/04-EduRAG项目/rag_qa/core/rag_system.py#L599)）：多轮场景应把改写后的独立问题送去分类，否则"详细说说"永远分不准。
3. **5 轮硬编码 → 混合记忆**：MySQL 增加会话摘要字段，"近 5 轮原文 + 远期摘要"，解决超窗信息永久丢失。
4. **裁剪按轮数 → 按 token 预算**：接入 `trim_messages` + 真实 tokenizer，防止长答案挤爆窗口。
5. **同步 MySQL 调用跑在 async WebSocket 里会阻塞事件循环**：历史读写应放线程池（`run_in_executor`）或改异步驱动。
6. **多实例部署**：内存型 store 不可用，Redis/MySQL 共享存储是必须项；历史写入失败目前只记日志，可加本地补偿队列。
7. **历史内容治理**：检索到的文档和答案可能很长，入库时可只存摘要+全文指针，进一步降低存储和下次读取成本。

---

## 八、高频面试追问速答

- **多轮 RAG 和单轮的本质区别？** 多了"历史"这个状态，要同时解决指代消解（检索不到）和上下文膨胀（喂太多），所以历史的**存储、改写、压缩**是三件独立的事。
- **历史存哪里？** 测试用内存 dict；生产用 Redis（热会话+TTL）或 MySQL（持久审计）；Agent 用 LangGraph checkpointer 连中间状态一起存，靠 session_id/thread_id 隔离。
- **上下文超长怎么办？** 近期窗口 → token 精确裁剪 → 远期 LLM 摘要 → 超大会话再对历史做向量检索，四层组合。
- **历史怎么用于检索？** 两种：直接拼历史问题（简单但有噪音）和 LLM 改写成独立问题（准但多一次调用），EduRAG 现在是前者，规划升级后者。
- **流式输出怎么保证历史完整？** 先累积完整答案，流结束后一次性写库；写库和窗口清理放同一事务。
- **RunnableWithMessageHistory 原理？** 一个带 `get_session_history` 工厂的包装器，调用前按 session_id 取历史注入 `MessagesPlaceholder`，调用后自动把新消息写回，业务链无感知。

需要的话，我可以把"指代消解改写独立问题"和"历史摘要"这两个模块按你项目的代码风格直接实现出来（接入现有 `RAGPrompts` 和 `generate_answer_withhistory`）。