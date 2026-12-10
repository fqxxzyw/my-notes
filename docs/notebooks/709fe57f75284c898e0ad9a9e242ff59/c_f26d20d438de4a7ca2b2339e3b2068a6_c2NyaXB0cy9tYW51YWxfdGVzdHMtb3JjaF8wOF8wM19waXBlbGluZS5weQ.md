# scripts/manual_tests/orch_08_03_pipeline.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/manual_tests/orch_08_03_pipeline.py`，共 53 行。它离线验证两件事：

1. `Orchestrator._aggregate_pipeline` 如何把多步 `AgentResponse` 聚合成一个统一响应；
2. `get_orchestrator()` 是否返回模块级单例。

它**不执行** `_run_pipeline`，也不构建任何 Agent 图；“简历→面试”的两步结果是用两个 `AgentResponse` 手工伪造的。

前置知识：Pipeline 的聚合契约在 `backend/core/orchestrator.py` L353–393；单例在 L400–407。运行前同样需要 `sys.path` 能找到项目根目录（L4–5），并建议在项目根目录执行。

## ① 构造聚合输入（L16–32）

```python
req = AgentRequest(
    student_id="liming-001", session_id="job-prep",
    agent_type=AgentType.RESUME, user_message="帮我准备求职",
    pipeline_mode=True, context={"pipeline_key": "job_preparation"},
)
pr = PipelineResult(steps=[
    AgentResponse(success=True, agent_type=AgentType.RESUME,
                  content="简历六维度评分：78分...",
                  structured={"overall_score": 78, "dimensions": 6}),
    AgentResponse(success=True, agent_type=AgentType.INTERVIEW,
                  content="模拟面试报告：76分...",
                  structured={"overall_score": 76}),
])
```

**参数来源。** 这是“假装 `_run_pipeline` 已经跑完两步”的最小数据：第一步简历、第二步面试，都是 `success=True`，都带 `structured`。

**注意。** `pipeline_mode=True` 和 `context["pipeline_key"]` 在 `_aggregate_pipeline` 里**都不会被读取**；它们只属于 `_run_pipeline`。聚合函数只用 `pipeline_result.steps` 和 `request.agent_type`。所以这里传 `pipeline_key` 只是让场景看起来完整。

## ② 聚合逻辑（L33–39 调用，orchestrator L353–393）

```python
agg = orch._aggregate_pipeline(pr, req)
```

`_aggregate_pipeline` 的实际行为：

```python
for idx, step in enumerate(pipeline_result.steps):
    step_key = f"step_{idx + 1}"
    combined[step_key] = {
        "agent_type": step.agent_type.value,
        "success": step.success,
        "structured": step.structured,
    }
    if step.success:
        any_success = True
        if step.content:
            all_contents.append(step.content)
```

执行后（按代码推导）：

- `agg.success = True`（任一步成功即真）；
- `agg.content` 是两段文本用 `"\n\n---\n\n"` 拼接；
- `agg.structured` 的键是 `step_1`、`step_2`，每个值是 `{agent_type, success, structured}`，**不会把两步的 `structured` 扁平合并**；
- `agg.fallback_used = any(step.fallback_used)`，本例两步都默认 `False`，所以是 `False`；
- `agg.agent_type = request.agent_type`，即 `RESUME`。也就是说，即使 pipeline 跑了简历+面试，聚合响应的 `agent_type` 仍是**请求入口的类型**，不是最后一步的类型。

**失败语义。** 如果第二步 `success=False`，`any_success` 仍可能为真（第一步成功），`content` 只拼成功步骤；`step_2` 的 `success=False` 会保留在 `combined` 里，但聚合响应本身不会因为某一步失败而变成 `success=False`，也没有把 `error_msg` 传上来。这是聚合层的一个信息损失点。

## ③ 单例（L42–46）

```python
a = get_orchestrator()
b = get_orchestrator()
print("两次获取是同一实例 (a is b):", a is b)
```

`get_orchestrator` 用模块级 `_orchestrator_instance` 懒创建（orchestrator L400–407）：第一次创建，之后返回同一对象。因此两次调用 `a is b` 为 `True`，图缓存也会在进程内复用。

**测试隔离风险。** 单例意味着上一个用例加载过的图、以及图上的 checkpointer 会留到下一个用例；脚本本身没有清理。由于本脚本没有加载图，影响不大，但在真实测试里要考虑显式重置 `_agent_graphs` 或使用独立进程。

## 执行前状态 → 条件命中 → 执行后断言

| 步骤 | 执行前 | 输入/条件 | 执行后 |
|---|---|---|---|
| 聚合 | `Orchestrator()`，空图缓存 | 两个成功 `AgentResponse` | `success=True`，`content` 用 `---` 拼接，`structured={step_1,step_2}` |
| 单例 | 首次调用 | 连续两次 `get_orchestrator()` | 同一实例，`a is b == True` |

**关键事实：没有 `assert`。** `a is b` 只是打印；`agg.success` 等也只是打印。末行“✅ 08-03 聚合 / 单例 离线验证通过”是无条件输出。如果聚合逻辑改坏（例如 `combined` 键名变化），脚本不会失败，只会打印新结构。

## 面试题

### 题 1 · `_aggregate_pipeline` 的返回契约是什么？某一步失败会怎样？

**面试官问法。** 两步 Pipeline 都成功时，聚合响应的 `success`、`content`、`structured`、`fallback_used` 分别怎么来？如果第二步失败，整体 `success` 是 True 还是 False？前一步的文本会保留吗？`agent_type` 取的是哪一步？

**口述答案。** `success` 是“任一步成功”的 OR；`content` 只拼成功步骤的文本，用 `\n\n---\n\n` 分隔；`structured` 是 `{step_1: {agent_type, success, structured}, step_2: ...}`，不扁平合并；`fallback_used` 是各步的 OR。第二步失败时，只要第一步成功，整体仍为 True；第一步文本保留，`step_2.success=False` 留在 `combined` 里。`agent_type` 取 `request.agent_type`，不是最后一步。

**展开推导。**

1. 循环里先写 `combined[step_key]`，再判断 `step.success`。
2. `any_success` 只要遇到一个成功步骤就置 True。
3. `all_contents` 只收成功且 `content` 非空的步骤。
4. 最终 `AgentResponse` 没有 `error_msg` 字段赋值，失败步骤的错误只存在于原始 `PipelineResult.steps` 里。

| 场景 | success | content | combined |
|---|---|---|---|
| 两步都成功 | True | 两段拼接 | step_1、step_2 |
| 第一步成功、第二步失败 | True | 仅第一步 | step_2.success=False |
| 两步都失败 | False | 空串 | 两步 success=False |
| 某步 fallback | 不变 | 不变 | `fallback_used=True` |

**递进追问。**

**追问 1 · 这样的“部分成功”适合直接返回给前端吗？** 要区分“整体成功”和“部分完成”。当前契约会把部分失败包装成 `success=True`，前端若只看 `success` 会误以为两步都完成；应该同时检查 `structured.step_N.success`，或让聚合层增加 `partial=True`/`failed_steps`。

**追问 2 · 为什么不在聚合时把各步 structured 扁平合并？** 扁平合并会丢步骤归属和冲突字段（两步都可能有 `overall_score`）。当前按 `step_N` 分层保留，信息更完整，但消费方要自己遍历。

**常见误答。** “任何一步失败，整体就失败。” 代码是 `any_success`，不是 `all_success`。

### 题 2 · 为什么用模块级单例？对测试有什么副作用？

**面试官问法。** `get_orchestrator()` 为什么不在每次请求时新建 `Orchestrator`？单例会带来什么好处？如果上一个测试改变了 `_agent_graphs` 或 `_pipelines`，下一个测试会受影响吗？怎么隔离？

**口述答案。** 单例让编译好的 Agent 图和 Pipeline 注册表在进程内复用，避免每个请求重复 build、重复加载模型。副作用是状态跨请求/跨测试共享：`_agent_graphs` 里的图、图绑定的 checkpointer、以及 `_pipelines` 的修改都会保留。测试要隔离就显式清空/重建实例，或把单例做成可注入依赖。

**展开推导。**

1. `_orchestrator_instance` 是模块级变量，首次调用才创建。
2. `Orchestrator.__init__` 建立 `_agent_graphs={}` 和 `_pipelines`。
3. `_get_agent_graph` 命中缓存后不再 build；所以单例能省掉重复构建。
4. 但图对象通常绑定 checkpointer；同一进程内复用图 = 复用 checkpointer。
5. `_pipelines` 是普通 dict，外部可直接改，没有只读保护。

| 操作 | 单例下影响 |
|---|---|
| 连续请求 | 图缓存复用，快 |
| 改 `_pipelines` | 全局生效 |
| 换租户/换配置 | 需要重建实例 |
| 测试污染 | 下一个用例可见 |

**递进追问。**

**追问 1 · 单例和 FastAPI 的依赖注入怎么配合？** 可以把 `get_orchestrator` 作为 `Depends`，测试时用 `dependency_overrides` 换成 fake；或者在 lifespan 里创建、关闭时释放。

**追问 2 · 多进程部署下单例还成立吗？** 每个 worker 进程各有一份单例，图缓存不共享；这通常没问题，但要注意内存和模型权重是每进程一份。

**常见误答。** “单例就是全局变量，越多越好。” 单例会隐藏测试间耦合；对无状态服务应优先显式依赖注入。
