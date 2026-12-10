# frontend/src/api/exam.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/exam.ts`，共 108 行。它封装试卷批改的六个接口：我的提交列表、提交试卷、教师待确认列表、学员看结果、教师看预批改、教师确认发布。

前置知识：`FormData`、multipart/form-data、LangGraph `interrupt`/`Command(resume=...)`、HTTP 202/409。后端对应 `backend/api/v1/exam.py`。

这个文件本身没有逻辑，价值在于三件事：请求体怎么组装、路径怎么和教师/学员身份对应、类型和真实响应在哪里不一致。

## 类型层（L3–82）

```ts
// L3-7
export interface ExamSubmitResponse {
  submission_id: string
  status: string
  message: string
}
```

提交是异步的：后端校验文件、写 `exam_submissions`（`status=ai_processing`）、启动后台图，然后立即返回 202。所以响应只有 id、状态和提示，没有分数。

```ts
// L9-20
export interface PendingReviewItem {
  submission_id: string
  student_name: string
  exam_title: string
  submitted_at: string
  pre_review: {
    total_score: number
    full_score: number
    needs_review_count: number
  }
  weak_points: Array<{ tag: string; wrong_count: number; total_count?: number; question_nos?: number[]; suggestion?: string }>
}
```

`PendingReviewItem` 是教师端列表项，`pre_review` 来自 MemorySaver 里图暂停时的状态，不是数据库。`weak_points` 的内联结构在文件里重复了三次（L19、L53、L72），没有抽成公共类型，字段漂移时要改三处。

`ReviewDetail`（L22–55）描述“逐题预批改 + 薄弱点”。其中大量字段是可选的：`content?`、`correct_answer?`、`point_results?`、`test_cases_passed?`、`sandbox_skipped?`、`teacher_comment?`、`final_score?`。这是因为不同题型（客观题、主观题、编程题）产出的字段不同。

`ConfirmRequest`（L57–64）只有两种动作：

```ts
// L57-64
export interface ConfirmRequest {
  action: 'approve' | 'modify'
  modifications: Array<{
    question_id: string
    new_score?: number
    comment?: string
  }>
}
```

后端 L791–799 也校验 `action in ("approve", "modify")`，非法值返回 400。`modify` 时 `modifications` 可以为空数组，后端不会强制要求至少改一题；业务上是否允许由页面控制。

## 六个方法（L84–108）

```ts
// L84-95
export const examApi = {
  listMySubmissions: () =>
    client.get<{ items: MySubmissionItem[] }>('/exam/my-submissions'),

  submit: (examId: string, file: File) => {
    const form = new FormData()
    form.append('exam_id', examId)
    form.append('file', file)
    return client.post<ExamSubmitResponse>('/exam/submit', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
```

**`submit` 的字段名必须和后端 `Form(...)` 对齐。** 后端签名是 `exam_id: str = Form(...)`、`file: UploadFile = File(...)`；前端 append 的键就是 `exam_id` 和 `file`。少一个或拼错，FastAPI 会返回 422。

**手动设置 `Content-Type: multipart/form-data` 通常不推荐。** multipart 需要 `boundary`，浏览器只有让 axios 自动处理时才会补上。axios 1.x 的浏览器适配器检测到 `FormData` 后会把 `Content-Type` 置空，交给浏览器生成带 boundary 的头；按代码推导本项目能正常工作，但更稳妥的写法是删掉这行 headers，让 axios 自己判断。这是未实测的推断。

**文件校验在前端缺席。** `submit` 不检查扩展名；后端只收 `.docx`，否则 400。`resumeApi.upload` 同样只收 PDF。前端应在选择文件时就限制，减少一次往返。

其余四个方法：

```ts
// L97-107
getPendingReviews: () =>
  client.get<{ items: PendingReviewItem[]; total: number }>('/exam/pending-reviews'),

getSubmissionReview: (submissionId: string) =>
  client.get<ReviewDetail>(`/exam/my-submissions/${submissionId}`),

getSubmissionReviewTeacher: (submissionId: string) =>
  client.get<ReviewDetail>(`/exam/submissions/${submissionId}/review`),

confirmReview: (submissionId: string, data: ConfirmRequest) =>
  client.post<ConfirmResponse>(`/exam/submissions/${submissionId}/confirm`, data),
```

| 方法 | 路径 | 使用者 | 数据源 |
|---|---|---|---|
| listMySubmissions | GET `/exam/my-submissions` | 学员 | 数据库 |
| submit | POST `/exam/submit` | 学员 | 写库 + 后台图 |
| getPendingReviews | GET `/exam/pending-reviews` | 教师 | 数据库 + MemorySaver |
| getSubmissionReview | GET `/exam/my-submissions/{id}` | 学员 | 数据库（仅已发布） |
| getSubmissionReviewTeacher | GET `/exam/submissions/{id}/review` | 教师 | MemorySaver |
| confirmReview | POST `/exam/submissions/{id}/confirm` | 教师 | `Command(resume)` |

**学员和教师看的是两套数据。** 学员接口在 `status != published` 时只返回 `{submission_id, status}`，不返回任何分数；教师接口可以从 MemorySaver 读到 AI 预批改结果。这样未确认的分数不会提前泄露给学员。

**类型和真实响应不一致。** `getSubmissionReview` 声明返回 `ReviewDetail`（必填 `pre_review_summary`、`weak_points`、`weak_points_summary`），但后端未发布时只返回两个字段。`ExamResultView` 用 `review.pre_review_summary?.` 和 `data.pre_review_summary` 做可选判断，运行时没问题；类型上却是“谎报”。更准确的类型应是 `ReviewDetail | { submission_id: string; status: string }`。

## 执行前 → 命中 → 执行后

### 学员提交

| 阶段 | 状态 | 结果 |
|---|---|---|
| 选择文件 | 任意文件 | 前端不校验 |
| 发送 | FormData：exam_id + file | POST `/exam/submit` |
| 后端校验 | 非 .docx | 400，全局拦截器弹 detail |
| 后端校验 | 试卷不存在 / 重复提交 | 400 / 409，弹 detail |
| 成功 | 写库 `ai_processing`，启动后台图 | 202 + submission_id |
| 前端 | `ExamSubmitView` 清表单、刷新列表 | 用户看到“AI 正在批改中” |

### 学员查结果

| 阶段 | 状态 | 结果 |
|---|---|---|
| 首次请求 | 图还没跑到 interrupt 或未发布 | `{submission_id, status}` |
| 页面 | 每 8 秒递归 `setTimeout` 轮询 | 直到 `published` 或有 `pre_review_summary` |
| 已发布 | 从 `exam_reviews` JOIN `questions` | 完整逐题结果 + 薄弱点 |
| 404 | 提交不存在或不属于当前用户 | 全局弹 detail，页面停止轮询 |

### 教师确认

`confirmReview` 会触发后端 `graph.ainvoke(Command(resume=decision))`，让图从 `interrupt()` 处继续跑 `apply_teacher_decision → publish_results`。这是一次同步等待，耗时取决于剩余节点；`client` 的 30 秒超时可能不够。按代码推导，超时后前端收不到 `ConfirmResponse`，但后端可能已经完成发布，页面状态会和数据库不一致。教师端应允许重新拉取结果，而不是把超时当成“未发布”。

## 面试题

### 题 1 · 为什么提交试卷返回 202，而不是 200 或 201？前端拿到 202 后应该做什么？

**面试官问法。** `examApi.submit` 的响应只有 `submission_id/status/message`，没有分数。后端为什么用 202？前端提交成功后为什么不能立即跳结果页？如果用户这时刷新或重复提交会怎样？

**口述答案。** 202 表示“请求已接受、处理尚未完成”。后端写完提交记录就启动后台 LangGraph 任务，AI 批改还在跑，所以不可能返回分数。前端应提示“批改中”，刷新提交列表或跳转结果页并轮询；结果页按 8 秒递归 `setTimeout` 查 `getSubmissionReview`，直到 `published`。重复提交会被后端拦截：如果已有 `pending_review/reviewed/published` 记录返回 409，如果旧记录还在 `ai_processing` 则删旧重建。

**展开推导。**

1. `exam.py` L65：`@router.post("/submit", status_code=202)`。
2. 后端写 `exam_submissions(status='ai_processing')`，`asyncio.create_task` 跑图后立即 return。
3. 图跑到 `teacher_review_node` 的 `interrupt()` 暂停，状态存 MemorySaver；此时数据库还没有分数。
4. 教师 `confirmReview` 后 `Command(resume=...)` 继续，`publish_results` 才把结果写库。
5. 学员接口在 `status != published` 时只返回状态。

| 状态 | 含义 | 前端动作 |
|---|---|---|
| ai_processing | AI 批改中 | 继续轮询 |
| pending_review | 等教师确认 | 提示等待，不显示分数 |
| published | 已发布 | 停止轮询，展示结果 |
| submitted | 处理失败/待重提 | 允许重新提交 |

**递进追问。**

**追问 1 · 轮询为什么用递归 `setTimeout` 而不是 `setInterval`？** `setInterval` 不等待上一次请求完成，网络慢时会堆积；递归 `setTimeout` 在 `await fetchReview()` 之后才排下一次。`ExamResultView` L139–148 就是这么写的，并在 `onUnmounted` 清定时器。

**追问 2 · 202 之后任务失败，前端怎么知道？** 结果接口会返回 `submitted` 等状态，页面据此提示“处理失败，请重新提交”。但前端没有错误详情字段，无法区分模型失败还是文件解析失败。

**常见误答。** “202 就是成功，可以直接显示分数。” 202 只代表任务被接收，分数要等图和教师确认。

### 题 2 · 学员和教师看同一份试卷，为什么调用两个不同接口？学员接口返回的类型为什么对不上？

**面试官问法。** `getSubmissionReview` 和 `getSubmissionReviewTeacher` 路径不同、数据源不同。为什么不能共用一个？`ReviewDetail` 声明了必填的 `pre_review_summary`，但后端未发布时只返回 `{submission_id, status}`，为什么运行时没崩？

**口述答案。** 数据可见性不同：教师要在确认前看到 AI 预批改，数据在 MemorySaver 的图状态里；学员只能在教师确认发布后看最终结果，数据在 `exam_reviews` 表里。共用一个接口会泄露未确认分数，也会让权限判断复杂化。类型对不上是因为前端把“已发布详情”的类型用在了“未发布状态”上；页面用可选链和条件判断绕过了缺失字段，所以运行时没崩，但类型检查是失真的。

**展开推导。**

1. 学员接口 SQL 带 `student_id`，防止看别人的提交；未发布直接返回状态。
2. 教师接口先用 `_get_thread_id` 从数据库拿 `student_id` 拼 thread_id，再 `aget_state` 读 MemorySaver。
3. 教师接口没有显式角色校验，只要求登录；按代码推导，任何登录用户知道 submission_id 都可能读到预批改，这是后端权限缺口（前端路由 `requiresTeacher` 只挡 UI）。
4. 前端 `ExamResultView` L122 用 `data.status === 'published' || data.pre_review_summary` 判断是否停止轮询。

| 接口 | 数据源 | 未发布时 | 权限依据 |
|---|---|---|---|
| 学员 | `exam_reviews` JOIN `questions` | 只给状态 | SQL 带 student_id |
| 教师 | MemorySaver `aget_state` | 可看预批改 | 仅登录（代码推导） |

**递进追问。**

**追问 1 · 前端路由守卫能替代后端鉴权吗？** 不能。守卫只阻止页面导航，用户仍可直接调接口。后端教师接口应校验 `role in ('teacher','admin')`。

**追问 2 · 为什么教师确认要恢复图，而不是直接写数据库？** 发布逻辑在 `publish_results_node` 里，包含汇总、薄弱点、状态流转；用 `Command(resume)` 复用图逻辑，避免在 API 层重写一遍。

**常见误答。** “两个接口只是路径不同，数据一样。” 数据源和可见性都不同。
