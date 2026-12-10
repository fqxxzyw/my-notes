# scripts/manual_tests/itv_fixtures.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/itv_fixtures.py`，共 504 行。它不是测试用例，而是 07-02 到 07-13 所有面试手工测试的**共享支架**：统一身份、同一份简历、同一套答题脚本、可覆盖字段的 State 构造器，以及两个写 DB 的 fixture。

设计意图（L5–8）：从 07-02 读到 07-13 像看同一场面试逐步展开——同一名学员“李明”、同一份 AI 大模型岗简历、同一组回答。

前置知识：

- `InterviewState` 是 22 字段的 `TypedDict`，单节点测试直接喂 dict 即可，不需要图；
- 需要 DB/LLM 的测试才 `load_env()`，纯结构测试不加载；
- 导入方式：脚本与 fixture 同目录，Python 把 `scripts/manual_tests/` 放进 `sys.path`，所以测试脚本写 `from itv_fixtures import ...` 能命中。

L25 `sys.path.insert(0, ".")` 依赖**当前工作目录是项目根**；从其他目录运行会 `ModuleNotFoundError: backend`（按代码推导）。这也是所有 `itv_07_*.py` 共同的运行前提。

## 一、统一身份与工具（L33–54）

```python
TENANT_ID       = "tenant_default"
STUDENT_ID      = "stu-itv-test-0001"
TARGET_POSITION = "AI大模型开发工程师"

def new_session_id() -> str:
    return f"itvtest-{uuid.uuid4().hex[:8]}"

def section(title: str):
    print("\n" + "=" * 66)
    print(f"  {title}")
    print("=" * 66)
```

`STUDENT_ID` 是**离线测试用合成 ID**，不是 `users.id` 的 UUID；只有 `setup_db_fixture()` 会换成 student01 的真实 UUID。`new_session_id()` 每次生成新值，避免 MemorySaver 的旧 checkpoint 或 DB 里上一次会话干扰。

`load_env()`（L44–47）延迟导入 `load_dotenv` 并读 `.env.local`，同样依赖 cwd。

## 二、模拟简历（L62–116）

`RESUME_STRUCTURED` 模拟“简历审查 Agent”产出的 `ResumeStructured.model_dump()`，包含 name/phone/email/target_position/education/skills_raw/skills_list/projects/work_experience/certificates/self_intro。

面试 Agent 只读其中两个键：

```python
RESUME_PROJECTS = RESUME_STRUCTURED["projects"]
RESUME_SKILLS   = RESUME_STRUCTURED["skills_list"]
```

这正是 `load_context_node._fetch_resume` 的取值方式（`structured.get("projects")` 和 `structured.get("skills_list")`）。两个项目：

| 项目 | 角色 | 技术栈 | 亮点（用于追问） |
|---|---|---|---|
| 企业知识库 RAG 问答系统 | 后端开发（核心） | Python/LangChain/Milvus/BGE-M3/FastAPI | 5 万+ chunk、准确率 78%→92%、P95 1.2s |
| 客服领域大模型 LoRA 微调 | 算法开发 | PyTorch/PEFT/LoRA/DeepSpeed | 可训练参数 0.3%、准确率 +15% |

亮点里的量化数字是 PROJECT 追问的素材，`_respond_project` 会把它们拼进 `new_project` prompt 的 `highlights`。

## 三、学员答题脚本（L122–159）

`ANSWER_SCRIPT` 有 9 条，覆盖一整场面试：

| 下标 | 意图 | 预期质量 | 用途 |
|---|---|---|---|
| 0 | 自我介绍 | —（WARMUP 跳过评估） | 07-04/07-07 |
| 1 | Transformer 详解 | excellent | 07-06/07-07 |
| 2 | 过拟合简述 | adequate | 07-07/07-09 |
| 3 | “不知道” | no_answer | 07-06/07-09 |
| 4 | RAG 详解 | excellent | 07-09 |
| 5 | 项目背景/职责 | adequate | 07-08 |
| 6 | 混合检索细节 | adequate | 07-08 |
| 7 | 学员反问 | — | 07-08 |
| 8 | 结束面试 | —（关键词） | 07-05/07-09 |

注意：预期质量是**给 LLM 评估的期望**，不是硬编码断言；07-06 只打印实际标签，不 assert。

## 四、固定题库（L165–180）

```python
def sample_question_bank() -> list:
    qs = [
        ("请解释 Transformer 中自注意力机制的计算过程。", ["Transformer", "注意力机制"]),
        ("过拟合和欠拟合分别是什么？如何缓解过拟合？", ["机器学习基础"]),
        ...
    ]
    return [
        {"id": f"q_{i}", "content": c, "difficulty": "medium",
         "tags": t, "asked": False}
        for i, (c, t) in enumerate(qs)
    ]
```

8 道题，`id` 为 `q_0`…`q_7`，结构与 `load_context` 产出的 `question_bank` 一致（`id/content/difficulty/tags/asked`）。它绕开 DB 和 LLM，让 `check_stage`、`_respond_tech_base` 的测试可离线复现。

## 五、State 构造器（L186–407）

`base_state(**overrides)` 给出 22 个字段的完整初值：

```python
state = {
    "messages": [], "student_id": STUDENT_ID, "tenant_id": TENANT_ID,
    "session_id": new_session_id(), "target_position": TARGET_POSITION,
    "resume_review_id": None, "resume_projects": [], "resume_skills": [],
    "current_stage": "warmup", "stage_turn_count": 0, "total_turn_count": 0,
    "max_turns": 40, "question_bank": [], "current_question": None,
    "projects_asked": [], "last_answer_quality": "adequate",
    "followup_count": 0, "existing_summary": None, "should_summarize": False,
    "report": None, "fallback_used": False, "structured_output": None,
}
state.update(overrides)
```

字段与 `backend/agents/interview/state.py` 的 `InterviewState` 一一对应。用完整初值而不是只传几个键，是因为单节点函数里大量 `state.get(...)` 有默认值，但部分分支直接索引（如 `state["student_id"]`、`state["messages"]`），缺字段会 `KeyError`。

各 `make_state_*` 的场景：

| 构造器 | 阶段 | turns | current_question | quality | 触发的代码路径 |
|---|---|---|---|---|---|
| `make_state_tech_first` | tech_base | 1 / 1 | None | adequate | `_respond_tech_base` 首轮：评价介绍 + 第一题 |
| `make_state_tech_followup` | tech_base | 3 / 3 | bank[0]，已 asked | excellent | 追问分支，`followup_count+1` |
| `make_state_tech_next` | tech_base | 5 / 5 | bank[1]，已 asked | adequate | 换题分支 `ask_with_feedback` |
| `make_state_project_new` | project | 1 / 9 | None | adequate | `_respond_project` 新项目第 1 问 |
| `make_state_project_followup` | project | 2 / 10 | 项目 dict | adequate | 项目追问 |
| `make_state_closing_opening` | closing | 1 / 12 | None | adequate | `_respond_closing` 反问邀请 |
| `make_state_closing_respond` | closing | 2 / 13 | None | adequate | `_respond_closing` 回应提问 |
| `make_state_eval_excellent` | tech_base | 2 / 2 | bank[0] | — | Think Tool + LLM 评估 |
| `make_state_eval_no_answer` | tech_base | 4 / 4 | bank[2] | — | 快速路径 NO_ANSWER |
| `make_state_for_report` | finished | 2 / 8 | None | — | `generate_report_node` |

**一个 fixture 细节：** `make_state_tech_next` 把 `bank[1]` 标成已问、`current_question=bank[1]`，但 `bank[0]` 仍未问；`_respond_tech_base` 换题时取 `unasked[0]`，会选中 `bank[0]`（Transformer），而不是“过拟合之后的新题”。对 07-07 来说只是观察 LLM 输出，不影响脚本通过；但如果要断言“下一题不重复”，这个 fixture 会误导。

`make_state_for_report`（L384–407）用 8 组问答构造 17 条消息（1 条 `[开始面试]` + 8×2），`total_turn_count=8`，阶段设为 `finished`。报告节点本身不看阶段，只看 messages/summary/position。

## 六、DB fixture（L413–502）

`seed_resume(student_email="student01@eduagent.local")`：

1. 按 email 查 `users.id`，查不到抛 `RuntimeError` 并提示先跑 `seed_data.py`；
2. 生成新的 `resume_review_id`；
3. `INSERT INTO resume_reviews (...) VALUES (..., CAST(:structured AS JSONB), 'done')`；
4. `ON CONFLICT (id) DO UPDATE SET structured_data = EXCLUDED.structured_data`；
5. 提交，返回 `{student_id, resume_review_id}`。

`CAST(:structured AS JSONB)` 是关键：asyncpg 绑定的是字符串，显式 CAST 让 PostgreSQL 按 JSONB 解析中文 JSON。

`setup_db_fixture()` 在 `seed_resume` 基础上：

```python
session_id = new_session_id()
thread_id  = build_thread_id(student_id, session_id)
INSERT INTO interview_sessions
    (id, tenant_id, student_id, session_id, thread_id,
     target_position, resume_review_id, status)
VALUES (..., 'in_progress')
ON CONFLICT (thread_id) DO NOTHING
```

返回 `{student_id, session_id, resume_review_id, thread_id}`。**注意没有返回 `tenant_id`**，所以 07-11 里写 `ctx["tenant_id"] if "tenant_id" in ctx else "tenant_default"`。

`ON CONFLICT (thread_id)` 依赖 `interview_sessions.thread_id` 的 UNIQUE 约束（`init_db.sql` L194）。每次 `new_session_id()` 都不同，冲突实际很少发生，这个分支主要是防御。

## 执行前 → 条件 → 执行后

| fixture | 前置 | 条件 | 结果 |
|---|---|---|---|
| `base_state` | 无 | 可覆盖任意字段 | 22 字段 dict |
| `sample_question_bank` | 无 | — | 8 题，全部 `asked=False` |
| `seed_resume` | DB + student01 | email 存在 | 1 条 `resume_reviews` |
| `setup_db_fixture` | 上述 | `thread_id` 不冲突 | 1 条 `interview_sessions` |
| 任一 DB fixture | student01 不存在 | — | `RuntimeError`，提示先 seed |

## 面试题

### 题 1 · 为什么 `base_state` 要构造全部 22 个字段，而不是只传当前节点用到的？

**面试官问法。** 单节点测试明明只关心 `current_stage`、`messages` 几个字段，为什么 fixture 要把 22 个字段都填满？少传会怎样？`**overrides` 的设计有什么好处？

**口述答案。** 因为节点函数对 State 的读取方式不统一：有的用 `state.get(...)` 带默认值，有的直接 `state["student_id"]`、`state["messages"]` 索引，缺字段会 `KeyError`；而且节点之间共享同一个 State 结构，填满才能模拟真实图里的快照。`**overrides` 让每个用例只写差异，其余保持基线，减少重复、避免漏字段。

**展开推导。**

1. `InterviewState` 是 `TypedDict`，运行时不校验、不补默认值，缺键就是缺键。
2. `save_report_node` 直接 `state["student_id"]`、`state["session_id"]`；`save_memory_node` 直接 `state["tenant_id"]`。
3. `evaluate_answer_node` 读 `total_turn_count` 判断首轮/热身，缺了会走错分支。
4. `base_state` 用 `state.update(overrides)`，覆盖是浅合并，传 `question_bank` 会整体替换。
5. 每个 `make_state_*` 只声明场景相关字段，其余继承基线，测试意图清晰。

| 读取方式 | 缺字段后果 |
|---|---|
| `state.get(k, default)` | 用默认值，可能静默走错分支 |
| `state[k]` | `KeyError` |
| `TypedDict` 类型检查 | 仅静态，运行时不拦 |

**递进追问。**

**追问 1 · `TypedDict` 能保证运行时字段完整吗？** 不能，它只是给类型检查器和 IDE 看的；真正的完整性要靠 fixture、Pydantic 校验或测试断言 `len(state) == len(InterviewState.__annotations__)`（07-02 就是打印这个数）。

**追问 2 · 为什么 `new_session_id()` 放在 `base_state` 里而不是常量？** 每次构造新 State 都用新会话 ID，避免 MemorySaver/DB 的旧数据串场；同一场多轮测试则显式复用同一个 `ctx["session_id"]`。

**常见误答。** “少传字段没关系，LangGraph 会补默认值。” 单节点直接调用没有图的状态合并逻辑，不会补。

### 题 2 · `seed_resume` / `setup_db_fixture` 为什么用真实 UUID 和固定 thread_id 规则？

**面试官问法。** 离线测试用 `stu-itv-test-0001` 就够了，为什么 DB fixture 要查 student01 的真实 `users.id`？`thread_id` 为什么用 `build_thread_id(student_id, session_id)` 而不是随便拼？`ON CONFLICT (thread_id) DO NOTHING` 能保证什么？

**口述答案。** `resume_reviews.student_id`、`interview_sessions.student_id` 都有指向 `users(id)` 的外键，合成字符串插不进去，必须用真实 UUID。`thread_id` 是图 checkpoint 和 `interview_sessions` 的共同键，必须和 `backend.core.memory.build_thread_id` 完全一致，否则节点按 thread_id 查不到会话。`ON CONFLICT (thread_id) DO NOTHING` 保证同一 thread 不会插出第二条会话，但也不会更新已有行。

**展开推导。**

1. `init_db.sql` 里 `student_id UUID REFERENCES users(id)`，类型和外键双重限制。
2. `build_thread_id` 格式是 `student_{student_id}_session_{session_id}`，`save_report_node`/`save_memory_node`/API 都用它。
3. `interview_sessions.thread_id` 有 UNIQUE 约束，`ON CONFLICT` 才能推断。
4. `seed_resume` 每次生成新 `resume_review_id`，所以 `ON CONFLICT (id)` 实际很少命中，主要是防御。
5. 若 student01 不存在，抛 `RuntimeError` 而不是让后续 SQL 报外键错，错误信息更可操作。

| 字段 | 离线测试值 | DB 测试值 | 原因 |
|---|---|---|---|
| `student_id` | `stu-itv-test-0001` | student01 的 UUID | 外键 |
| `session_id` | `itvtest-xxxxxxxx` | 同左 | 每次唯一 |
| `thread_id` | 不涉及 | `build_thread_id(...)` | checkpoint 键 |

**递进追问。**

**追问 1 · 为什么 `seed_resume` 用 `ON CONFLICT (id) DO UPDATE`？** 传入的 `resume_review_id` 是每次新生成的，冲突几乎不会发生；写成 UPSERT 是为了复用同一 ID 时能刷新 `structured_data`，避免重复插入报错。

**追问 2 · 为什么 `setup_db_fixture` 不返回 `tenant_id`？** 它固定写 `tenant_default`，调用方可以直接用常量；07-11 做了兼容判断，属于防御式写法。

**常见误答。** “`thread_id` 随便拼一个唯一字符串就行。” 不行，节点和 API 都按 `build_thread_id` 的规则重建这个键，格式不一致就查不到同一会话。
