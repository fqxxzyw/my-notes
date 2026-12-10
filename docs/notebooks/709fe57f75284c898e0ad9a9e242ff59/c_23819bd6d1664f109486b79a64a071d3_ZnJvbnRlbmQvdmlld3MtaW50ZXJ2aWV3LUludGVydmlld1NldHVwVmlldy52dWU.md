# frontend/src/views/interview/InterviewSetupView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/interview/InterviewSetupView.vue`，共 124 行。路由 `/interview`（`router/index.ts` L62–66），负责新建模拟面试：填目标岗位、可选关联一份已完成的简历审查、查看历史面试。

依赖：

- `interviewApi.startSession({target_position, resume_review_id})` → `POST /api/v1/interview/sessions`，后端 201 返回 `{session_id, target_position, status, message}`；
- `interviewApi.listSessions()` → `GET /api/v1/interview/sessions`；
- `resumeApi.listReviews()` → 过滤 `status === 'done'` 作为可选简历。

关键跳转（L100）用了路由的 `state` 携带开场白，而不是 query/params。本文按静态代码推导，未实测创建流程。

## 表单与历史（L1–77）

```vue
<!-- L28-37 -->
<el-button type="primary" :loading="loading"
           :disabled="!form.targetPosition.trim()"
           @click="startInterview">开始面试</el-button>
```

- 目标岗位必填（trim 后非空才可点），但没有长度、格式限制。
- 简历下拉 `clearable`，`v-model="form.resumeReviewId"`，选项来自 `resumeHistory`；`label` 用 `review_id` 前 8 位 + 创建时间，`value` 是完整 `review_id`。
- 历史表展示岗位、综合评分、状态、时间；`overall_score` 为真才显示分数，否则“进行中”标签；状态只区分 `finished` 和其他。
- 操作按钮文案：`finished` → “查看报告”，否则“继续”，都跳 `/interview/${session_id}`。

## 创建与跳转（L92–104）

```ts
async function startInterview() {
  if (!form.targetPosition.trim()) return
  loading.value = true
  try {
    const { data } = await interviewApi.startSession({
      target_position: form.targetPosition,
      resume_review_id: form.resumeReviewId || null,
    })
    router.push({
      path: `/interview/${data.session_id}`,
      state: { openingMessage: data.message },
    })
  } finally {
    loading.value = false
  }
}
```

- `resume_review_id` 空字符串转 `null`，符合后端可选字段。
- `data.message` 是后端生成的开场白/首条面试官消息；用 `state` 传给聊天页。
- **没有 `catch`**：请求失败时 `finally` 复位 loading，Promise 继续 reject，由 `client.ts` 拦截器弹错误；控制台会留下未处理 rejection（按代码推导）。
- `state` 写入浏览器 history state，不出现在 URL；刷新后 `history.state` 通常保留（同一历史条目），但新开标签/直接访问 URL 就没有。聊天页 `onMounted` 读它，刷新场景需要另行恢复（见下一篇）。

## 挂载加载（L106–119）

```ts
onMounted(async () => {
  fetchHistory()
  try {
    const { data } = await resumeApi.listReviews()
    resumeHistory.value = data.items.filter(r => r.status === 'done')
  } catch { /* ignore */ }
})
```

`fetchHistory()` 没有 `await`，与简历列表并行；两个请求失败都静默，页面显示空列表/空下拉。只把 `done` 的简历放进下拉，避免把处理中/失败的审查作为面试背景。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `form={targetPosition:'', resumeReviewId:''}`，按钮禁用；挂载后并行拉历史面试和已完成简历；`loading=false`。

**条件命中 / 参数来源。**

- 岗位为空：按钮禁用；即使通过回车等方法调用，函数入口 `if (!form.targetPosition.trim()) return` 也会拦住。
- 点开始：`target_position` 来自输入框原值（未 trim 后提交，只有判断用了 trim），`resume_review_id` 为空则 `null`。
- 后端 201：拿 `session_id` 跳聊天页，`message` 作为 `openingMessage` 塞进 history state。
- 后端 4xx/5xx：拦截器提示，页面停留，表单保留，loading 复位。

**执行后 UI/请求/异常。** 成功后进入 `InterviewChatView`，聊天页把 `openingMessage` 作为第一条 assistant 消息显示；历史列表要等下次回到本页才会多出新记录（当前页不刷新）。失败时没有本地错误文案，只有拦截器提示。

## 面试题

### 题 1 · 开场白为什么用 `router.push({ state })`，而不是 query 或 params？

**面试官问法。** 跳转时把 `openingMessage` 放进 `state`，URL 里看不到。它和 query、params 有什么区别？刷新页面后还在吗？如果想把开场白持久化，应该怎么做？

**口述答案。** `state` 写进浏览器 history state，适合传“不需要出现在 URL、不需要被分享/收藏”的一次性数据；query 会出现在 URL，可分享但会暴露内容且长度受限；params 是路由路径的一部分，必须先在路由表声明。刷新同一历史条目时 state 通常还在，但新开标签、直接访问、清除历史就没了。要持久化应存后端（会话消息）或 sessionStorage，并在聊天页按 session_id 拉取。

**展开推导。**

1. `router.push({ path, state })` 是 Vue Router 4 的能力，底层对应 `history.pushState(state, ...)`。
2. `InterviewChatView` 用原生 `history.state?.openingMessage` 读取（L263）。
3. URL 仍是 `/interview/<uuid>`，刷新不会重新创建会话；但 state 依赖浏览器历史，不能作为可靠数据源。
4. 后端 `start_session` 已经把开场白写进图状态/消息；更稳的做法是聊天页挂载时通过 `GET /interview/sessions/{id}/report` 或消息接口恢复，而不是依赖前端 state。
5. query 方案会把整段开场白编码进 URL，既难看又可能超长，不适合。

**递进追问。**

**追问 1 · 为什么创建成功后不先拉一次会话详情？** 当前接口只返回 `message`，没有消息列表接口；用 state 省一次请求。代价是刷新后开场白丢失。
**追问 2 · `state` 里的内容安全吗？** 它是客户端数据，用户可改；不能用于权限判断，只能用于展示。

**常见误答。** “`state` 刷新一定丢失。” 同一历史条目刷新通常保留；新开标签或直接输入 URL 才没有。

### 题 2 · 为什么只允许关联 `status === 'done'` 的简历？

**面试官问法。** 下拉选项来自 `listReviews().filter(r => r.status === 'done')`。为什么要过滤？如果用户关联了处理中的简历会怎样？前端过滤能保证后端拿到的一定是完成态吗？

**口述答案。** 只有审查完成才有 `weighted_score/dimension_scores` 等可用背景，处理中或失败的数据不完整，面试 Agent 无法据此深挖。前端过滤是体验层，后端仍应校验 `review_id` 的归属和状态，不能信任前端。

**展开推导。**

1. `ReviewListItem` 只有 `review_id/status/created_at/weighted_score`，没有完整报告；面试创建接口只收 id，后端按 id 取报告。
2. 处理中的记录可能没有分数/问题清单，作为面试背景会缺失信息。
3. 失败记录带 `error_msg`，更不适合。
4. 前端 `filter` 只影响下拉；用户可绕过 UI 直接 POST 一个任意 id。后端需校验该 review 属于当前学生且 `status='done'`。
5. 关联后，面试图会在 `load_context` 阶段读取简历摘要，作为提问依据（按后端图设计推导）。

**递进追问。**

**追问 1 · 关联简历是必填吗？** 不是，`resume_review_id` 可选，空串转 null；不关联时按目标岗位生成通用问题。
**追问 2 · 历史面试的“继续”和“查看报告”为什么走同一个路由？** 聊天页挂载时会查报告：能拿到 `overall_score` 就展示报告，否则展示聊天/继续；由数据状态决定，不由入口按钮决定。

**常见误答。** “前端过滤了，后端就不用校验。” 前端可绕过，后端必须校验归属与状态。
