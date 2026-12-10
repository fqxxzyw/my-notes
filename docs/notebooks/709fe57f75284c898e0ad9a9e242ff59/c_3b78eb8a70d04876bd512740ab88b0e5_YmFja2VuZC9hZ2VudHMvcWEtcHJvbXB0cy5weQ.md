# backend/agents/qa/prompts.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/agents/qa/prompts.py`，共 135 行。它只放七个字符串模板，不含任何逻辑。逻辑在 `qa/nodes.py`：节点决定用哪个模板、把 State 里的哪些字段填进占位符、拿到输出后怎么解析。

读这个文件要建立三个习惯：

1. **看占位符**：`{query}`、`{history}`、`{context}` 等由节点的 `.format(...)` 填；漏填会抛 `KeyError`，多填无害但通常不会。
2. **看输出约束**：有的要求"只输出一个词"，有的要求"3-5 行"，有的要求"纯文本"。节点按这些约束写解析代码，约束变了解析也要变。
3. **看给谁用**：`SYSTEM_PROMPT` 是系统消息；`RAG_STRATEGY_PROMPT` 是分类器；`HYDE_PROMPT`/`MULTI_QUERY_REWRITE_PROMPT` 是检索前的 Query 加工；其余三个是最终回答。

## 七个模板的分工

| 模板 | 行号 | 占位符 | 使用节点 | 输出用途 |
|---|---|---|---|---|
| `SYSTEM_PROMPT` | L7–18 | 无 | `generate_rag`/`generate_direct`，经 `_build_system_content` 拼当前时间/摘要（`generate_general` 不用） | 角色与回答规范 |
| `RAG_STRATEGY_PROMPT` | L25–40 | `{query}` | `_determine_rag_strategy` | 输出 PRECISE/VAGUE/BROAD |
| `HYDE_PROMPT` | L47–57 | `{history}`、`{query}` | `hyde_generate_node` | 生成 150–300 字假设文档 |
| `MULTI_QUERY_REWRITE_PROMPT` | L64–81 | `{last_answer}`、`{query}` | `multi_query_rewrite_node` | 输出 3–5 行子问题 |
| `RAG_ANSWER_PROMPT` | L88–100 | `{context}`、`{query}` | `generate_rag_node` | 严格基于知识库回答 |
| `DIRECT_ANSWER_PROMPT` | L107–115 | `{query}` | `generate_direct_node` | 通用知识直答 |
| `GENERAL_ANSWER_PROMPT` | L122–135 | `{current_time}`、`{query}`、`{history}`、`{web_context}` | `generate_general_node` | 闲聊/时间类回答 |

## ① `SYSTEM_PROMPT`：RAG/直答生成节点共用的角色约束（L7–18）

```python
SYSTEM_PROMPT = """你是 EduAgent 智能助教，专门辅助 IT 培训课程的学员学习。

【你的角色】
- 解答学员关于课程内容的技术问题
- 语言风格：友善、专业、简洁；适合有一定基础的成年学习者
- 回答长度：视问题复杂度适当调整，不过度展开，不简单敷衍

【回答规范】
- 代码示例使用 Markdown 代码块（```语言名 ... ```）
- 涉及原理时先给结论，再给解释
- 如果问题包含明显错误理解，先纠正再解答
- 不编造不确定的信息，不确定时明确说明"""
```

**没有占位符，但实际内容会被节点改写。** `_build_system_content(summary)`（nodes.py L80–88）会把它拼成：

```python
SYSTEM_PROMPT + "\n\n【当前时间】" + 当前时间
# summary 非空时再追加：
"\n\n【学员历史学习摘要】\n" + summary
```

所以最终 SystemMessage 有三段：角色规范、当前时间、历史摘要。`generate_general_node` 不用这个函数，它直接用 `GENERAL_ANSWER_PROMPT`，时间通过 `{current_time}` 注入。

**约束的落地方式。** "不编造"只是 Prompt 约束，代码没有事实校验；实际是否遵守取决于模型。`generate_rag_node` 额外在 UserMessage 里要求"严格基于参考内容"，`generate_direct_node` 则在末尾追加"课程知识库暂无相关内容"的提示，用文案区分来源。

## ② `RAG_STRATEGY_PROMPT`：三分类策略判断（L25–40）

```python
RAG_STRATEGY_PROMPT = """判断以下学员问题应采用哪种检索策略。

【策略定义】
PRECISE：问题表达明确，含具体技术点，可直接向量检索。
VAGUE  ：问题模糊，只给出宽泛意图，直接检索效果差，需先生成假设文档扩充语义再检索（HyDE）。
BROAD  ：问题范围过宽或极度简短（≤5字），需拆成多个子问题并行检索扩大召回（Multi-Query）。

【学员问题】
{query}

只输出一个词：PRECISE 或 VAGUE 或 BROAD"""
```

**输入变量只有一个 `{query}`。** 调用方 `_determine_rag_strategy`（nodes.py L185–198）直接把 `original_query` 填进去，没有历史、没有课程上下文。这意味着策略判断只看当前问题本身。

**输出约束是"只输出一个词"。** 解析代码：

```python
label = _get_message_content(resp).strip().upper()
if label in ("PRECISE", "VAGUE", "BROAD"):
    return label
return "PRECISE"   # 兜底
```

如果模型输出 `"PRECISE。"`、`"策略：PRECISE"`、`"PRECISE\n解释..."`，都不会命中三个精确值，直接回退 PRECISE。也就是说，这个 Prompt 的"只输出一个词"不是建议，是解析契约；改 Prompt 时如果加了前缀/标点，解析必须同步改。

**什么时候会调用它。** `_determine_rag_strategy_fast`（nodes.py L201–213）：

1. 规则快判为 PRECISE → 直接返回，不调 LLM；
2. 规则判为 VAGUE/BROAD 且问题长度 ≥18 字 → 调 LLM 校正；
3. 规则判为 VAGUE/BROAD 且问题极短 → 相信规则，不调 LLM。

所以这个 Prompt 的实际调用频率不高，只在"规则觉得模糊/宽泛、但问题又比较长"时做二次确认。

## ③ `HYDE_PROMPT`：为模糊问题生成假设文档（L47–57）

```python
HYDE_PROMPT = """你是一位 IT 培训助教。请根据以下对话上下文，推断学员想问的具体技术问题，
并生成一段高质量的技术文档片段作为假设性回答。

【对话上下文（最近几轮）】
{history}

【学员当前输入】
{query}

请直接输出一段专业的技术文档内容（150-300字），不要包含"假设"或"可能"等不确定语气。
输出格式：纯文本，可包含代码块。"""
```

**输入来源。** `hyde_generate_node`（nodes.py L351–377）：

- `{query}` = `state["original_query"]`；
- `{history}` = `_format_history_for_prompt(messages[-6:])`，最近 6 条消息，AI 回答截断到 200 字，没有历史时填"（无历史对话）"。

**输出用途。** 整段文本写进 `hyde_document`，`retrieve_node` 在 VAGUE 分支用它替代 `original_query` 去检索（nodes.py L508–512）。它不要求结构化，不解析，直接当 Query 文本；所以模型生成得越长、越像技术文档，检索向量越可能覆盖学员没写出来的关键词。

**温度。** 调用时 `get_llm("qa", temperature=0.3)`（L367）。节点注释说 0.3 是"要有一定多样性，但不能太随机"；这是生成参数，不是 Prompt 内容。实际效果取决于模型服务。

**失败行为。** 节点没有 try/except；LLM 调用异常会直接抛出，整张图失败（由上层 retry/系统兜底处理）。不会退化成"用原始 Query 检索"，因为没有捕获。

## ④ `MULTI_QUERY_REWRITE_PROMPT`：把宽泛问题拆成子问题（L64–81）

```python
MULTI_QUERY_REWRITE_PROMPT = """你是一位教学助手，负责将学员模糊的问题改写为多个具体的技术问题。

【上一轮 AI 回答内容（供参考，推断"没懂"指的是什么）】
{last_answer}

【学员当前输入】
{query}

请将学员的问题改写为 3-5 个具体、独立的技术问题，每行一个。
要求：
- 每个问题独立完整，可以单独搜索
- 覆盖不同角度（是什么 / 为什么 / 怎么用 / 和什么区别）
- 不要编号，直接输出问题文本
...
"""
```

**输入来源。** `multi_query_rewrite_node`（nodes.py L384–429）：

- `{query}` = `original_query`；
- `{last_answer}` = 倒序找到的最后一条 `AIMessage`，截断到 500 字；没有则填"（无上一轮回答）"。

**输出解析。** 节点按行切分，去空行、去长度 ≤3 的行、去序号前缀，最多取 3 条：

```python
rewritten = [
    line.lstrip("0123456789.-）)、 ").strip()
    for line in raw.split("\n")
    if line.strip() and len(line.strip()) > 3
][:MAX_BROAD_QUERIES]
if not rewritten:
    rewritten = [query]
```

`lstrip` 只去掉数字、点、横线、括号、顿号、空格，不去"第 1 题"里的"第"；如果模型输出"第1个问题：..."，前缀不会被完全清理。Prompt 要求"不要编号"，就是为了让这个解析尽量简单。实际模型是否完全遵守取决于服务。

**数量契约。** Prompt 说 3–5 个，代码只取前 3 个（`MAX_BROAD_QUERIES=3`）。多出来的会被丢弃，不会报错。少于 3 个也接受；空列表才回退原始 Query。

## ⑤ `RAG_ANSWER_PROMPT`：高置信度、严格基于知识库（L88–100）

```python
RAG_ANSWER_PROMPT = """请基于以下课程知识库内容，回答学员的问题。

【知识库参考内容】
{context}

【学员问题】
{query}

【回答要求】
1. 严格基于参考内容回答，不要引入参考内容之外的信息
2. 如果参考内容不足以完整回答问题，明确说明哪些部分来自参考内容，哪些是补充说明
3. 代码示例保持原样，不要修改
4. 回答简洁清晰，直接切入要点"""
```

**输入来源。** `generate_rag_node`（nodes.py L565–636）：

- `{context}`：把 `ranked_chunks` 格式化成 `【参考1】\n内容\n\n【参考2】...`；
- `{query}`：`original_query`。

**约束的边界。** "不要引入参考内容之外的信息"是 Prompt 级约束，代码没有校验回答是否真的只用了 context。回答生成后，节点会追加 `📚 **参考来源**` 和来源列表（L613–614），但来源是 `metadata.source_name` 去重后的文档名，不是逐句引用；也就是说，"来源标注"不等于"每句话可溯源"。

**历史消息怎么进 Prompt。** 节点另外构造 `llm_messages`：SystemMessage（含时间/摘要）+ `trim_messages_to_window(messages[:-1], window_size=10)` + 这条 RAG HumanMessage。`messages[:-1]` 是为了不把当前问题重复放两遍（当前问题已经在 `{query}` 里）。这个细节在 `qa-nodes.py` 里讲。

## ⑥ `DIRECT_ANSWER_PROMPT`：低置信度直答（L107–115）

```python
DIRECT_ANSWER_PROMPT = """请根据你的知识回答以下技术问题。

【学员问题】
{query}

【回答要求】
1. 基于通用技术知识回答，不要声称来自课程资料
2. 如果不确定，明确说明不确定的部分
3. 回答简洁准确，代码示例使用代码块格式"""
```

**输入只有一个 `{query}`。** Web 搜索结果不是这个模板的占位符；`generate_direct_node` 在 `.format(query=query)` 之后，把 `【Web 搜索补充参考】...` 直接拼在 Prompt 末尾（nodes.py L706）。所以 Web 内容属于"模板外的追加段"，不在模板约束里。

**输出后的代码加工。** 没有 Web 来源时，节点在回答末尾追加：

```text
⚠️ **说明**：以上为 AI 基于通用知识的回答，课程知识库中暂无相关内容。
建议以教师讲解为准，或联系教师补充相关资料。
```

有 Web 来源时只标记 `answer_mode="web_augmented"`，不追加提示。这个"是否追加提示"由代码根据 `web_sources` 决定，不由 Prompt 决定。

## ⑦ `GENERAL_ANSWER_PROMPT`：闲聊/时间类直答（L122–135）

```python
GENERAL_ANSWER_PROMPT = """你是 EduAgent 智能助教，专门辅助 IT 培训课程的学员学习。

【当前时间】{current_time}

【学员问题】
{query}

{web_context}【历史对话（最近几轮）】
{history}

请直接回答学员的问题。
- 语言友善、简洁
- 如果问题涉及时间/日期，直接根据【当前时间】作答
- 如果提供了【Web 搜索结果】，优先基于搜索结果回答，并在回答末尾注明信息来源"""
```

**四个输入。** `generate_general_node`（nodes.py L751–804）：

- `{current_time}` = `_current_datetime_str()`，格式如 `2026年12月10日 星期三 17:30`；
- `{query}` = `original_query`；
- `{history}` = `_format_history_for_prompt(messages[-6:])`；
- `{web_context}` = 有 Web 结果时是 `【Web 搜索结果】\n...\n\n`，否则空串。

**与另外两个生成节点的差异。** 它不用 `SYSTEM_PROMPT`，不用 `_build_system_content`，也不注入 `existing_summary`；历史只取最近 6 条，而且 `messages[-6:]` **包含当前这条 HumanMessage**。当前问题会同时出现在 `{query}` 和 `{history}` 里，存在重复。其他两个生成节点用 `messages[:-1]` 规避了这个重复，GENERAL 没有，是代码不一致；实际影响取决于模型是否被重复问题干扰（按代码推导，未实测）。

**`{web_context}` 的位置。** 模板里 `{web_context}` 紧挨着 `【历史对话...】`，没有额外换行；节点构造的 `web_context` 以 `\n\n` 结尾，所以有 Web 结果时格式正常；没有时直接接"【历史对话】"，也不会缺分隔。

## 面试题

### 题 1 · 为什么 `RAG_STRATEGY_PROMPT` 只让模型输出三个词，不把 GENERAL 也交给它？

**面试官问法。** `RAG_STRATEGY_PROMPT` 的策略定义只有 PRECISE/VAGUE/BROAD，没有 GENERAL。GENERAL 是在哪里判的？如果让 LLM 也输出 GENERAL，`_determine_rag_strategy` 会接受吗？解析代码会发生什么？

**口述答案。** GENERAL 在 `classify_query_node` 的前两层判：规则（打招呼/时间/身份）和 MiniLM 二分类（`P(general) >= 0.85`）。`RAG_STRATEGY_PROMPT` 只负责"已经确定是专业问题"之后的检索策略，所以不需要 GENERAL。如果 Prompt 让模型输出 GENERAL，`_determine_rag_strategy` 的白名单只有 `("PRECISE","VAGUE","BROAD")`，不会接受，直接走 `return "PRECISE"` 兜底；结果是一个本该直答的闲聊问题被当成 PRECISE 去检索。

**展开推导。**

1. `classify_query_node`（nodes.py L220–344）分四层：
   - Layer 0a：`_rule_classify_general` 命中 → GENERAL；
   - Layer 0b：`_rule_classify_specialized` 命中 → 调 `_determine_rag_strategy_fast`；
   - Layer 1：MiniLM 分类，`general` → GENERAL；
   - Layer 2：MiniLM `specialized` → 调 `_determine_rag_strategy_fast`。
2. 也就是说，进入 `_determine_rag_strategy` 的问题已经被判定为"专业"，只剩"怎么检索"的问题，所以 Prompt 只需要三分类。
3. `_determine_rag_strategy` 解析时只认三个精确值；任何其他文本（包括 GENERAL）都回退 PRECISE。
4. 回退 PRECISE 的后果：`classify_query` 返回 `query_type="PRECISE"`，路由去 `retrieve`；如果知识库没有相关内容，`confidence` 低，走直答/入队，而不是 `generate_general` 的通用回答路径。语义上不算灾难，但路径和回答风格都变了。

| 真实意图 | Prompt 输出 | 解析结果 | 路由 |
|---|---|---|---|
| 闲聊 | GENERAL | PRECISE（兜底） | retrieve |
| 专业-明确 | PRECISE | PRECISE | retrieve |
| 专业-模糊 | VAGUE | VAGUE | hyde → retrieve |
| 专业-宽泛 | BROAD | BROAD | multi_query → retrieve |

**递进追问。**

**追问 1 · 规则和 MiniLM 已经判了 GENERAL，为什么还要 LLM 判检索策略？** 规则只能覆盖"你好/今天几号"这类显式词；MiniLM 判"general"的阈值是 0.85，偏保守，专业问题被误判成 general 的代价更高。对于判成 specialized 的长问题，规则快判可能把"解释一下 Spring 的事务传播机制"误判成 VAGUE（因为含"解释一下"），LLM 二次确认可以纠正。短问题（<18 字）不调 LLM，是因为规则对"没懂/讲讲"这类极短输入更可靠，且省一次调用。

**追问 2 · 如果模型输出 `"VAGUE"` 但带了一个句号，会怎样？** `strip().upper()` 不会去掉句号，`"VAGUE."` 不在白名单，回退 PRECISE。Prompt 的"只输出一个词"是硬契约；要容忍标点，解析应改成提取第一个词或正则匹配。

**常见误答。** "分类节点只调一次 LLM。" 不一定；规则命中 GENERAL 或规则判 PRECISE 时不调 LLM，只有规则判 VAGUE/BROAD 且长度 ≥18 字时才调。

### 题 2 · HyDE 和 Multi-Query 的 Prompt 输入、输出、检索方式有什么不同？

**面试官问法。** `HYDE_PROMPT` 和 `MULTI_QUERY_REWRITE_PROMPT` 分别读哪些 State 字段？输出写到哪个字段？`retrieve_node` 怎么用它们？如果 `query_type` 从 VAGUE 改成 BROAD，路径和检索次数会怎么变？

**口述答案。** HyDE 读 `original_query` 和最近 6 条 `messages`，输出一段 150–300 字假设文档，写入 `hyde_document`；BROAD 读 `original_query` 和最后一条 AI 回答（截 500 字），输出 3–5 行子问题，解析后最多 3 条写入 `rewritten_queries`。`retrieve_node` 对 VAGUE 用 `hyde_document` 替代原始 Query，单路检索、召回 10 条；对 BROAD 用每个子 Query 并行检索、每个召回 4 条，合并去重后取 Top-3。VAGUE 只检索 1 次，BROAD 最多 3 次。

**展开推导。**

1. 路径：VAGUE → `hyde_generate → retrieve`；BROAD → `multi_query_rewrite → retrieve`。
2. HyDE 节点：
   - `history_text = _format_history_for_prompt(messages[-6:])`；
   - `HYDE_PROMPT.format(history=..., query=original_query)`；
   - `get_llm("qa", temperature=0.3)`；
   - 返回 `{"hyde_document": hyde_doc}`。
3. Multi-Query 节点：
   - 倒序找最后一条 `AIMessage`，截 500 字；
   - `MULTI_QUERY_REWRITE_PROMPT.format(last_answer=..., query=...)`；
   - 按行解析，过滤 ≤3 字，`[:3]`；
   - 空则回退 `[original_query]`；
   - 返回 `{"rewritten_queries": rewritten}`。
4. 检索：
   - VAGUE + `hyde_document` 非空 → `query_text=hyde_document`，`recall_top_k=10`，`rerank_top_k=3`；
   - VAGUE 但 `hyde_document` 为空 → 走 else，`query_text=original_query`，`recall_top_k=8`；
   - BROAD 且 `rewritten_queries` 非空 → `asyncio.gather` 每个子 Query 一次 `retrieve(..., recall_top_k=4, rerank_top_k=4)`，再按 `content[:100]` 去重、取最高分、最终 Top-3；
   - BROAD 但 `rewritten_queries` 为空 → 走 else，单路检索原始 Query，召回 8。

| 分支 | Prompt | State 字段 | 检索次数 | 召回/子查询 | 最终条数 |
|---|---|---|---|---|---|
| VAGUE + HyDE 成功 | HYDE | `hyde_document` | 1 | 10 | 3 |
| VAGUE + HyDE 为空 | HYDE（未写入） | `hyde_document=None` | 1 | 8 | 3 |
| BROAD + 改写成功 | MULTI_QUERY | `rewritten_queries` | 最多 3 | 4 | 3（合并去重后） |
| BROAD + 改写为空 | MULTI_QUERY（回退） | `rewritten_queries=[query]` | 1 | 4 | 3 |

**递进追问。**

**追问 1 · 为什么 BROAD 每个子 Query 的 `rerank_top_k` 是 4，而最终只留 3？** 每个子 Query 先保留 4 条候选，合并后可能有 12 条，再按分数排序取前 3。如果每个子 Query 只留 3，合并后可能只有 9 条，且某些子 Query 的次优文档会被过早丢弃；4 是"多留一点给合并"的折中。这个值写死在 `RECALL_TOP_K_BROAD_PER=4`，调大召回更全但精排成本更高。

**追问 2 · HyDE 生成的文档偏离主题怎么办？** 代码没有校验，直接把整段文档当 Query 检索；如果生成内容跑题，检索结果也会跑题，`confidence` 低后走直答。HyDE 的温度 0.3 是为了降低跑题概率，但不是保证。要更稳，可以在检索后比较 HyDE 文档与原始 Query 的相似度，或对 HyDE 结果做二次过滤；当前没有。

**常见误答。** "Multi-Query 会并行检索 5 个子问题。" 不会；Prompt 要求 3–5 个，代码只取前 3 个（`MAX_BROAD_QUERIES=3`）。

### 题 3 · 三个回答 Prompt 的"来源约束"有什么不同，代码如何兑现？

**面试官问法。** `RAG_ANSWER_PROMPT`、`DIRECT_ANSWER_PROMPT`、`GENERAL_ANSWER_PROMPT` 对"来源"的要求分别是什么？节点生成回答后，代码分别做了什么加工？`sources` 字段和 `answer_mode` 怎么变？

**口述答案。** RAG Prompt 要求"严格基于参考内容，不引入外部信息"，代码把 `ranked_chunks` 拼成 `【参考N】`，回答后追加文档来源名，`answer_mode="rag"`。DIRECT Prompt 要求"基于通用知识，不声称来自课程资料"，代码在模板后追加 Web snippet（如果有），没有 Web 来源时追加"知识库暂无内容"的警示，`answer_mode` 是 `llm_direct` 或 `web_augmented`。GENERAL Prompt 要求"有时间按当前时间答，有 Web 结果优先用并注明来源"，代码注入当前时间、Web 结果和最近历史，`answer_mode` 是 `general` 或 `web_augmented`，`confidence` 固定 1.0。

**展开推导。**

1. RAG：
   - `context_parts` 逐条 `【参考{i}】`，`context_text` 双换行拼接；
   - `sources` 从 `metadata.source_name` 去重，缺省"课程文档"；
   - 回答后拼 `📚 **参考来源**`；
   - `structured_output = {answer, sources, confidence, answer_mode}`。
2. DIRECT：
   - `DIRECT_ANSWER_PROMPT.format(query=query) + web_context`；
   - `web_context` 是 `【Web 搜索补充参考】` + 标题/URL/snippet（snippet 截 300 字）；
   - 有 `web_sources` → 不追加警示，`answer_mode="web_augmented"`；否则追加 ⚠️ 说明，`answer_mode="llm_direct"`。
3. GENERAL：
   - `GENERAL_ANSWER_PROMPT.format(query, history, current_time, web_context)`；
   - `web_context` 是 `【Web 搜索结果】`，snippet 截 300 字；
   - `answer_mode="web_augmented"` 当且仅当 `web_sources` 非空，否则 `"general"`；
   - `structured_output.confidence` 写死 1.0，因为它不是 RAG 置信度。

| Prompt | 来源约束 | 代码加工 | sources | answer_mode |
|---|---|---|---|---|
| RAG | 严格基于 context | 拼参考块 + 来源列表 | 文档名 | rag |
| DIRECT | 通用知识，不冒充课程资料 | 可选 Web 片段；无来源加警示 | URL 列表 | llm_direct / web_augmented |
| GENERAL | 时间用当前时间，Web 优先 | 注入时间、历史、Web 块 | URL 列表 | general / web_augmented |

**递进追问。**

**追问 1 · RAG 的 `sources` 能证明每句话都来自课程文档吗？** 不能。`sources` 只是"本次 context 里出现过的文档名去重"，不是逐句引用；Prompt 也允许"参考内容不足时说明哪些是补充"。要可溯源，需要让模型输出引用编号并校验，或在后处理里做句子级匹配；当前没有。

**追问 2 · GENERAL 的 `confidence=1.0` 合理吗？** 它表示"这条路径不依赖检索置信度"，不是"回答 100% 正确"。`structured_output` 里写 1.0 是为了让前端字段类型统一；如果前端把 confidence 当质量分展示，会误导。更合理的做法是给 GENERAL 一个单独字段或 `None`。

**常见误答。** "DIRECT 有 Web 结果就一定标记 web_augmented。" 不一定；只有 `web_sources`（有 `url` 的项）非空才标记，MCP 返回无 URL 的结果时仍是 `llm_direct`。
