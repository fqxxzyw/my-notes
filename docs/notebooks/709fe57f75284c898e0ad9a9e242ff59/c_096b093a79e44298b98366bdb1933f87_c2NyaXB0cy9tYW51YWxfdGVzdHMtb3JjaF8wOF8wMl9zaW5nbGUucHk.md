# scripts/manual_tests/orch_08_02_single.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/orch_08_02_single.py`，共 61 行。它不是 pytest 用例，而是一个**手工运行的离线自检脚本**：只验证 Orchestrator 的枚举、请求/响应 Schema 和初始化结构，不调用任何 Agent 图，也不访问数据库或大模型。

前置知识：

- `ExecutionMode` / `AgentType` 是 `str, Enum`，可以直接当字符串比较；
- `AgentRequest.thread_id` 是 Pydantic 模型上的 `@property`，由 `student_id + session_id` 拼出；
- `Orchestrator.__init__` 只建立空图缓存和 Pipeline 注册表，Agent 图是**首次使用时懒加载**。

运行方式：

```bash
python scripts/manual_tests/orch_08_02_single.py
```

`sys.path.insert(0, ".")`（L4–5）把**当前工作目录**放进模块搜索路径，所以必须在项目根目录执行；否则 `import backend.core.orchestrator` 会失败。脚本标题写“纯离线”，但 `orchestrator` 会连带导入 `backend.langfuse_handler`，后者在模块导入时读取 `.env.local` 并调用 `get_client()`（L6–23），因此“离线”指**不发起业务网络请求**，不等于不读配置。

## 分节工具（L13–14）

```python
def section(t):
    print("\n" + "=" * 66 + f"\n  {t}\n" + "=" * 66)
```

只是打印分隔线，没有副作用。

## ① 两个枚举（L17–20）

```python
def check_enums():
    section("① 两个枚举")
    print("ExecutionMode:", [m.value for m in ExecutionMode])
    print("AgentType:    ", [a.value for a in AgentType])
```

执行结果（按代码推导）：

- `ExecutionMode`：`single` / `pipeline` / `clarify`（orchestrator L25–29）；
- `AgentType`：`qa` / `exam` / `resume` / `interview`（orchestrator L32–37）。

枚举继承 `str`，所以 `AgentType.QA == "qa"` 为真，后续 `_LABEL_TO_AGENT` 之类的字符串映射才能直接工作。

## ② AgentRequest 与 thread_id（L23–35）

```python
req = AgentRequest(
    student_id="liming-001",
    session_id="sess-7",
    agent_type=AgentType.INTERVIEW,
    user_message="我要模拟面试",
    context={"resume_review_id": "d0000001-0000-0000-0000-000000000001"},
)
print("tenant_id(默认):", req.tenant_id)
print("thread_id    :", req.thread_id)
```

**参数来源。** `student_id/session_id/agent_type/user_message` 必填；`tenant_id` 默认 `"tenant_default"`；`context` 默认空字典；`pipeline_mode` 默认 `False`（orchestrator L40–55）。

**thread_id 规则。** 属性返回：

```python
f"student_{self.student_id}_session_{self.session_id}"
```

本例得到 `student_liming-001_session_sess-7`，与 `backend.core.memory.build_thread_id` 的格式一致（memory L181–190）。这也是 LangGraph Checkpointer 的存档编号：**同一学员同一 session 重跑会复用历史**，换 session 才会隔离。

**context 不参与 thread_id。** 传 `resume_review_id` 只会在 `_run_single_agent` 里被平铺进 State（orchestrator L205–213），不会改变存档编号。

## ③ AgentResponse / PipelineResult（L38–44）

```python
resp = AgentResponse(success=True, agent_type=AgentType.QA,
                     content="RAG 是检索增强生成...")
pr = PipelineResult(steps=[resp],
                    combined={"step_1": {"agent_type": "qa"}})
```

- `AgentResponse` 必填 `success/agent_type`，其余字段都有默认值：`content=""`、`structured=None`、`fallback_used=False`、`error_msg=None`、`metadata={}`（orchestrator L64–77）。
- `PipelineResult` 的 `steps` 和 `combined` 都默认空列表/空字典（orchestrator L80–85）。脚本只验证这两个模型能构造，不验证业务含义。

## ④ Orchestrator 初始化（L47–53）

```python
orch = Orchestrator()
print("初始图缓存（懒加载，应为空）:", orch._agent_graphs)
for key, seq in orch._pipelines.items():
    print(f"  {key:18s} → {[a.value for a in seq]}")
```

**执行前。** 没有 Agent 图被构建。
**执行后（按 orchestrator L97–106）：**

- `_agent_graphs` 是空字典；
- `_pipelines` 只有一条：`job_preparation → [resume, interview]`；
- 构造时写一条 `orchestrator.initialized` 日志。

`_get_agent_graph`（L108–142）才是真正的懒加载入口：第一次访问某类 Agent 才 `import` 并 `build_*_graph()`，之后命中缓存。本脚本没有调用它，所以不会触发任何图、模型或数据库初始化。

## 执行前状态 → 条件命中 → 执行后断言

| 步骤 | 执行前 | 输入/条件 | 执行后 |
|---|---|---|---|
| ① 枚举 | 无 | 直接遍历枚举 | 打印 3 个模式、4 个 Agent 类型 |
| ② 请求 | 无 | 5 个字段 + context | `tenant_id=tenant_default`，`thread_id=student_liming-001_session_sess-7` |
| ③ 响应 | 无 | 构造两个模型 | 打印 `steps` 数量与 `combined` 键 |
| ④ 初始化 | 无 | `Orchestrator()` | 图缓存为空，Pipeline 注册表为 `job_preparation` |

**关键事实：整个脚本没有任何 `assert`。** 最后一行 `✅ 08-02 ... 全部离线验证通过` 是无条件打印的。只要导入、构造不抛异常，它就会显示“通过”；如果输出内容不符合预期（例如枚举值被改动），脚本**不会失败**，只会把错误值打印出来。把它当“冒烟演示”，不要当回归测试。

## 面试题

### 题 1 · thread_id 是怎么拼的？同一学员换 session 会怎样？

**面试官问法。** `AgentRequest.thread_id` 的格式是什么？脚本里 `student_id=liming-001`、`session_id=sess-7` 会得到什么？如果同一个学员换一个 `session_id` 再请求，LangGraph 的记忆会延续吗？如果两个学员用了同一个 `session_id` 呢？

**口述答案。** 格式是 `student_{student_id}_session_{session_id}`，本例为 `student_liming-001_session_sess-7`。换 session 会得到新 thread_id，checkpoint 隔离，记忆不延续。两个学员即使 session 相同，因为 student_id 不同，thread_id 也不同，仍然隔离。

**展开推导。**

1. `AgentRequest` 的 `thread_id` 是只读属性，不落库、不进 `context`。
2. `_run_single_agent` 把它放进 `config["configurable"]["thread_id"]`（orchestrator L215–223）。
3. LangGraph 的 checkpointer 以 thread_id 为键保存 State；同键才会恢复历史。
4. Pipeline 模式还会给每步 session 加 `_step{idx}` 后缀（orchestrator L289–291），避免两步共用一个存档。

| 场景 | thread_id 是否相同 | 记忆 |
|---|---|---|
| 同学员、同 session | 相同 | 延续 |
| 同学员、换 session | 不同 | 隔离 |
| 不同学员、同 session | 不同 | 隔离 |
| Pipeline 两步 | 不同（`_step0/_step1`） | 各自独立 |

**递进追问。**

**追问 1 · 如果 student_id 或 session_id 里本身带下划线，会解析错吗？** 不会“解析”，因为系统只做字符串拼接、不做反解；但可读性和唯一性会变差。生产上更稳妥的是用 UUID 或对两段做转义/哈希。

**追问 2 · 为什么不用 `session_id` 单独做 thread_id？** 多租户/多学员环境下 session_id 可能重复或由前端生成，必须把 student_id 纳入键，才能保证跨用户隔离。

**常见误答。** “换 session 只是换个会话名，记忆还在。” 不对；checkpoint 的键就是 thread_id，换 session 等于换键。

### 题 2 · 这个脚本真的验证了 Orchestrator 吗？

**面试官问法。** 脚本最后打印“全部离线验证通过”，它用了哪些断言？如果 `AgentType` 少了一个枚举值，脚本会失败吗？`_agent_graphs` 为空说明了什么？“纯离线”是否意味着完全不依赖环境？

**口述答案。** 脚本没有任何断言，只有打印；枚举少了值它仍会正常结束并打印“通过”。`_agent_graphs` 为空只说明构造后尚未加载图，说明懒加载生效，不代表图能构建成功。“纯离线”指不调用 Agent/LLM/数据库，但导入 `orchestrator` 会连带导入 Langfuse handler 并读取 `.env.local`。

**展开推导。**

1. 四个 `check_*` 函数都只 `print`，没有 `assert`、没有返回值校验。
2. 末行 `section("✅ ...")` 在 `__main__` 里无条件执行。
3. 能被发现的错误只有：导入失败、Pydantic 校验失败、属性访问异常。
4. 枚举值变化、Pipeline 注册表变化、字段默认值变化都不会让脚本非零退出。

| 变更 | 脚本表现 |
|---|---|
| 少一个 AgentType | 打印新列表，仍显示“通过” |
| Pipeline 多一条 | 打印多一条，仍显示“通过” |
| 默认 tenant 改了 | 打印新值，仍显示“通过” |
| 导入路径错 | traceback，非零退出 |

**递进追问。**

**追问 1 · 怎么把它变成真正的测试？** 对枚举集合、`thread_id`、`tenant_id`、`_pipelines` 键和顺序写 `assert`；或者迁移到 pytest，用参数化覆盖。离线单测还应 mock 掉 Langfuse 初始化，避免环境耦合。

**追问 2 · 为什么懒加载对启动很重要？** 四个 Agent 图各自会加载本地模型/数据库依赖；启动时全量 build 会拖慢启动并放大故障面。懒加载把成本推迟到首次请求。

**常见误答。** “打印了 ✅ 就是测试通过。” 没有断言的打印只是演示，不能作为质量门禁。
