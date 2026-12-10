# scripts/manual_tests/uc_08_04_route.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/uc_08_04_route.py`，共 45 行。它离线验证统一入口的两块纯逻辑：

1. `_pre_filter`：五类社交/元场景的规则前置拦截；
2. `_LABEL_TO_AGENT` / `_LABEL_TO_MODE`：LLM 路由 label 到 Agent 类型、执行模式的映射。

前置知识：

- `_pre_filter` 在 `backend/api/v1/unified_chat.py` L180–209，关键词集合和正则 L87–123；
- 问候/感谢/道别是**整句精确匹配**；身份/功能询问是**正则匹配**；
- 命中返回模板字符串，未命中返回 `None`，交给 LLM 路由。

**“可离线运行”的边界。** 脚本导入 `unified_chat`，而该模块会导入 `backend.dependencies`；`dependencies` 在模块级用 `get_settings().database_url` 创建异步引擎（不连接）。所以仍需要 `.env.local` 里有 `DB_USER/DB_PASSWORD` 等必填项，否则导入阶段就可能失败；但它不会发 HTTP、不会连库。

## ① 前置拦截（L16–31）

```python
cases = [
    ("你好",          "问候→命中"),
    ("谢谢",          "感谢→命中"),
    ("谢谢你",        "感谢但带额外字→放行（精确匹配不命中）"),
    ("再见",          "道别→命中"),
    ("你是谁",        "身份→命中（正则）"),
    ("你能做什么",     "功能→命中（正则）"),
    ("什么是RAG",     "真实技术问题→放行，交给 LLM 路由"),
    ("帮我看看简历",   "真实诉求→放行，交给 LLM 路由"),
]
```

`_pre_filter` 的处理顺序：

```python
t = text.strip()
t_lower = _STRIP_TAIL_RE.sub("", t.lower())
if t_lower in _HELLO_KEYWORDS: ...
if t_lower in _THANKS_KEYWORDS: ...
if t_lower in _BYE_KEYWORDS: ...
if _IDENTITY_RE.search(t): ...
if _CAPABILITY_RE.search(t): ...
return None
```

**关键细节。**

- 精确匹配前会 `lower()` 并去掉末尾空白/中英文标点（L84、L187），所以“你好！”、“HELLO”能命中；
- 但不会去掉中间或开头的多余字，所以“谢谢你”不命中“谢谢”；
- 身份/功能正则用**原文 `t`**，不是 `t_lower`（L201–207），但两个正则都带 `re.IGNORECASE`，大小写不影响；
- 五类都没命中才返回 `None`。

按代码推导的实际结果：

| 输入 | 命中类别 | 返回 |
|---|---|---|
| `你好` | 问候（精确） | HELLO 模板 |
| `谢谢` | 感谢（精确） | THANKS 模板 |
| `谢谢你` | 无 | `None`，继续 LLM 路由 |
| `再见` | 道别（精确） | BYE 模板 |
| `你是谁` | 身份（正则） | IDENTITY 模板 |
| `你能做什么` | 功能（正则） | CAPABILITY 模板 |
| `什么是RAG` | 无 | `None` |
| `帮我看看简历` | 无 | `None`（功能正则要求“你/您 + 能/可以/会”） |

## ② 映射表（L34–38）

```python
for label in ["qa", "exam", "resume", "interview", "multi_agent", "clarify"]:
    print(f"  {label:12} -> agent={_LABEL_TO_AGENT[label].value:10} "
          f"mode={_LABEL_TO_MODE[label].value}")
```

映射来源（unified_chat L232–252）：

| label | AgentType | ExecutionMode |
|---|---|---|
| `qa` | `qa` | `single` |
| `exam` | `exam` | `single` |
| `resume` | `resume` | `single` |
| `interview` | `interview` | `single` |
| `multi_agent` | `qa`（占位） | `pipeline` |
| `clarify` | `qa`（占位） | `clarify` |

**为什么 `multi_agent` / `clarify` 用 `qa` 占位？** `_RouteResult` 的 `agent_type` 字段不能为空，但这两个 label 并不直接对应某个 Agent：`multi_agent` 走 Pipeline 计划，`clarify` 走追问提示。真正决定分支的是 `decision.label`（L389），不是 `agent_type`。这是一个“类型字段必须有值”的工程妥协。

## 执行前状态 → 条件命中 → 执行后断言

| 步骤 | 执行前 | 条件 | 执行后 |
|---|---|---|---|
| 前置拦截 | 无 | 8 条输入分别过五类规则 | 命中则返回模板，否则 `None` |
| 映射 | 导入映射表 | 6 个 label 查表 | 打印 Agent 与模式 |

**没有 `assert`。** 脚本只打印“命中模板(N字)”或“None（继续路由）”，末行无条件打印“✅ ... 离线验证通过”。如果正则被改坏，脚本不会失败，只能靠人看输出。

## 面试题

### 题 1 · 为什么“谢谢你”不命中，而“你是谁”能命中？

**面试官问法。** `_pre_filter` 对问候/感谢/道别用什么匹配方式？对身份/功能询问用什么方式？“谢谢你”为什么返回 `None`？“你好！”为什么能命中？“你能做什么”是靠哪个正则命中的？

**口述答案。** 前三类用 `frozenset` 做**整句精确匹配**，匹配前会 `strip`、转小写、去掉末尾标点；所以“你好！”能命中，“谢谢你”因为多了“你”不等于集合里的“谢谢”，不命中。后两类用正则 `search`，所以“你是谁”“你能做什么”能命中；功能正则的核心是“你/您 + 能/可以/会 + 0~6 字 + 做/帮/干”。

**展开推导。**

1. `t_lower = _STRIP_TAIL_RE.sub("", t.lower())` 只处理尾部标点/空白。
2. `t_lower in _THANKS_KEYWORDS` 是集合成员判断，必须整串相等。
3. “谢谢你”不在集合里，且不匹配身份/功能正则 → `None`。
4. “你是谁”匹配 `(你|您)(是谁|...)`。
5. “你能做什么”匹配 `(你|您)(能|可以|会).{0,6}(做|帮|干)`。
6. 未命中不代表“不是社交语句”，只代表“规则不敢拦”，交 LLM 兜底。

| 输入 | 精确集合 | 正则 | 结果 |
|---|---|---|---|
| 你好！ | 去尾标点后命中 | — | 模板 |
| 谢谢你 | 不命中 | 不命中 | LLM 路由 |
| 您好 | 命中 hello | — | 模板 |
| 你能帮我吗 | 不命中 | 功能正则命中 | 模板 |

**递进追问。**

**追问 1 · 精确匹配的取舍是什么？** 收益是零 Token、零误伤；代价是召回低，“谢谢你啊”“太感谢了”会漏到 LLM。要提升召回可以加同义词或改成“包含 + 长度上限”，但会增加误拦真实问题的风险。

**追问 2 · 为什么正则用原文而不是小写文本？** 当前两个正则都带 `IGNORECASE`，所以两者等价；如果未来正则依赖大小写，用原文更安全。但要注意 `t` 没有去尾部标点，正则末尾若要求整句结尾会受影响。

**常见误答。** “只要包含‘谢谢’就命中。” 不是，前三类是整句精确匹配。

### 题 2 · `multi_agent` 为什么映射到 `qa`？路由分支到底看什么？

**面试官问法。** `_LABEL_TO_AGENT["multi_agent"]` 和 `["clarify"]` 为什么都是 `AgentType.QA`？那统一入口收到 `multi_agent` 时会不会真的调用 QA Agent？`/chat/stream` 最终按什么字段分支？如果 LLM 返回了非法 label 会怎样？

**口述答案。** 这是占位映射，因为 `_RouteResult.agent_type` 必须有值，而这两个 label 不对应单个 Agent。真正分支看 `decision.label`：`qa` 走 QA 流式，`exam/resume/interview` 走 guidance，`multi_agent` 走 pipeline_plan，`clarify` 走追问。非法 label 在 `_llm_route` 里被降级成 `qa`，不会 KeyError。

**展开推导。**

1. `_ROUTE_PROMPT` 要求 LLM 只返回 6 类之一。
2. `label = parsed.get("label", "qa").strip().lower()`。
3. 若 `label not in _VALID_LABELS`，记 warning 并置为 `qa`（unified_chat L296–302）。
4. 构造 `_RouteResult` 时用映射表填 `agent_type/execution_mode`。
5. `event_generator` 用 `label` 做 if/elif（L389–471），不是用 `agent_type`。
6. `multi_agent` 分支只推计划，不执行 Agent；真正执行要等前端跳到 `/resume`、`/interview` 页面。

| LLM label | agent_type | mode | SSE 分支 |
|---|---|---|---|
| qa | qa | single | 流式 QA |
| exam | exam | single | guidance `/exam` |
| multi_agent | qa（占位） | pipeline | pipeline_plan |
| clarify | qa（占位） | clarify | 追问 guidance |

**递进追问。**

**追问 1 · 为什么不让 `multi_agent` 直接执行 Pipeline？** 统一入口是“路由 + 引导”层；简历需要上传 PDF、面试需要选岗位，缺少这些入参无法直接跑。先给计划、让前端跳转，是产品上的解耦。

**追问 2 · 非法 label 降级成 qa 合理吗？** 它是“不阻断 SSE”的兜底，但可能把批改/面试需求误答成技术问答。更稳的做法是降级成 `clarify`，让用户补充，而不是默认 qa。

**常见误答。** “映射到 qa 就会执行 QA Agent。” 执行分支看 label，占位映射只影响 `agent_type` 字段。
