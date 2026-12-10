# frontend/src/api/resume.ts 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/api/resume.ts`，共 67 行。它封装简历审查的四个接口：上传 PDF、查审查详情、列表、删除。上传是异步任务，返回 202 后由详情接口轮询状态。

前置知识：`FormData`、HTTP 202/204、轮询、可选字段与“处理中/完成/失败”状态机。后端对应 `backend/api/v1/resume.py`。

## 类型层：状态机决定可选性（L3–48）

```ts
// L3-7
export interface ResumeUploadResponse {
  review_id: string
  status: string
  message: string
}
```

上传成功后后端立即返回：

```python
# backend/api/v1/resume.py L149-153
return {
    "review_id": review_id,
    "status": "processing",
    "message": "简历已上传，正在审查中，预计 30-60 秒完成。",
}
```

前端类型里 `status` 只是 `string`，没有收窄成 `'processing'`；调用方要自己知道初始值是 `processing`。

```ts
// L33-41
export interface ReviewDetail {
  review_id: string
  status: 'processing' | 'done' | 'failed'
  error_msg?: string
  weighted_score?: number
  dimension_scores?: DimensionScore[]
  issues?: IssueItem[]
  summary?: ResumeSummary
}
```

这里是本文件最值得讲的设计：**详情类型把除了 `review_id/status` 之外的字段全部设为可选**。因为同一个接口在三个状态返回不同形状：

| 状态 | 有意义的字段 | 页面表现 |
|---|---|---|
| processing | review_id、status | 显示“审查中”，继续轮询 |
| done | weighted_score、dimension_scores、issues、summary | 展示评分、维度、问题、总结 |
| failed | error_msg | 显示失败原因，允许重新上传 |

`dimension_scores` 的每一项包含 `key/dimension/score/weight/issues/suggestions`；`weight` 是权重，前端若要自己核算总分，需要 `score * weight` 求和。`issues` 的 `priority` 收窄成 `high/medium/low`，但后端从 LLM 结构化输出里取，运行时不保证只有这三个值；按代码推导，出现其他字符串时 TypeScript 不会拦，按 `priority` 搜样式会落空。

`ResumeSummary` 有四个字段：`highlights`、`core_improvements`、`overall_comment`、`fit_assessment`。它们全部必填，但如果图走了降级路径，某些字段可能是空数组或空串；类型上不体现。

## 四个方法（L50–67）

```ts
// L50-57
export const resumeApi = {
  upload: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return client.post<ResumeUploadResponse>('/resume/upload', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
```

**字段名只有 `file`。** 后端签名是 `file: UploadFile = File(...)`，没有额外的表单字段；简历审查不需要 exam_id 之类。键名拼错会 422。

**Content-Type 同上。** axios 浏览器适配器会对 `FormData` 自动处理 boundary；手写这行通常无害但不必要。未实测，按 axios 1.x 行为推导。

**后端校验：** 扩展名必须是 `.pdf`（400）、文件不能为空（400）、最大 20MB（413）。前端没有预校验，用户选错文件要等一次往返才知道。

```ts
// L59-66
getReview: (reviewId: string) =>
  client.get<ReviewDetail>(`/resume/reviews/${reviewId}`),

listReviews: () =>
  client.get<{ items: ReviewListItem[]; total: number }>('/resume/reviews'),

deleteReview: (reviewId: string) =>
  client.delete(`/resume/reviews/${reviewId}`),
```

**`getReview` 是轮询入口。** `ResumeReportView` 用递归 `setTimeout` 每几秒调一次，`status !== 'processing'` 就停止（L121–147）。它没有用 `setInterval`，避免请求堆积。

**`deleteReview` 返回 204。** axios 对 204 的 `data` 是空字符串；调用方不需要解构。删除成功后应同时从列表移除，否则要等下一次 `listReviews`。

**列表项 `ReviewListItem` 只有摘要字段**：`review_id/status/created_at/weighted_score?`。列表不返回维度详情，点进详情才加载完整报告，避免列表接口过重。

## 执行前 → 命中 → 执行后

### 上传

| 阶段 | 状态 | 结果 |
|---|---|---|
| 选择文件 | 任意文件 | 前端不校验 |
| 发送 | `FormData(file)` | POST `/resume/upload` |
| 后端校验 | 非 PDF / 空 / 超 20MB | 400 / 400 / 413，全局弹 detail |
| 成功 | 存临时 PDF、写 `processing` 记录 | 202 + review_id |
| 后台 | `asyncio.create_task(graph.ainvoke(...))` | 图跑完更新状态 |
| 前端 | 拿到 review_id | 跳详情页并开始轮询 |

后端把任务放进 `_background_tasks` 集合并加 done callback：任务结束清理临时文件；取消或异常时把记录标记为 `failed`。所以前端最终能看到失败状态，而不是永远 `processing`。但如果是进程重启导致任务丢失，done callback 不会执行；后端靠查询超时兜底（`resume.py` 注释提到“下次查询走超时兜底”）。按代码推导，超时阈值决定用户要等多久。

### 轮询详情

| 请求时刻 | 后端状态 | 前端动作 |
|---|---|---|
| 刚上传 | processing | 继续轮询 |
| 图完成 | done + 完整字段 | 停止轮询，渲染报告 |
| 图失败 | failed + error_msg | 停止轮询，显示错误 |
| 记录不存在 | 404 | 全局弹 detail，页面停轮询 |

## 面试题

### 题 1 · 为什么简历上传用 202 + 轮询，而不是让请求一直等到审查完成？

**面试官问法。** 简历审查要跑几十秒，后端为什么上传后立即返回 202？如果改成同步等待，会有什么问题？前端轮询为什么用递归 `setTimeout` 而不是 `setInterval`？

**口述答案。** 审查要跑完整的 LangGraph（解析 PDF、结构化、评分、生成建议），耗时 30–60 秒，同步等待会占用连接、容易触发网关/浏览器超时，也让用户无法离开页面。202 表示任务已接受，前端拿 review_id 后轮询详情；processing 继续等，done/failed 停止。轮询用递归 `setTimeout` 是因为它等上一次请求完成后再排下一次，网络慢时不会堆积；`setInterval` 会固定间隔发请求，可能并发多个。

**展开推导。**

1. 后端 `upload_resume` 读文件、校验、写库、`create_task` 后立即 return。
2. 任务在后台跑图，done callback 负责清理临时文件和标记失败。
3. 前端 `ResumeReportView` 的 `fetchReview` 判断 `status !== 'processing'` 就 `stopPoll()`。
4. `onUnmounted` 清定时器，防止离开页面后继续请求。

| 方案 | 连接占用 | 超时风险 | 用户体验 |
|---|---|---|---|
| 同步等待 | 长 | 高 | 页面卡住 |
| 202 + 轮询 | 短 | 低 | 可离开、可刷新 |
| WebSocket/SSE | 长 | 中 | 实时但实现复杂 |

**递进追问。**

**追问 1 · 轮询间隔设多少合适？** 太短浪费请求，太长体验差。项目里试卷结果页用 8 秒；简历预计 30–60 秒，可以 3–5 秒起步，连续多次 processing 后逐步退避。

**追问 2 · 页面刷新后轮询还在吗？** 不在，定时器是组件内的。刷新后重新 `onMounted` 拉一次详情，如果仍是 processing 会重新开始轮询。review_id 在路由参数里，所以能恢复。

**常见误答。** “202 表示失败/需要重试。” 202 是 Accepted，表示已接收、异步处理中。

### 题 2 · 为什么 `ReviewDetail` 的字段几乎全是可选的？这样设计有什么代价？

**面试官问法。** `ReviewDetail` 里除了 `review_id` 和 `status`，其他字段都带 `?`。为什么不定义三个独立类型，按状态区分？可选字段会带来什么问题？

**口述答案。** 因为同一个接口在 processing/done/failed 三种状态返回不同形状：处理中只有 id 和状态，失败只有 error_msg，完成才有分数、维度、问题、总结。用一个类型加可选字段最省事，调用方必须自己按 `status` 收窄。代价是类型系统不能保证“status 为 done 时 dimension_scores 一定存在”，页面要写大量可选链和兜底，漏判就会渲染空报告。更严谨的做法是用可辨识联合：`{status:'processing'} | {status:'done', ...必填} | {status:'failed', error_msg:string}`。

**展开推导。**

1. 后端在不同分支 return 不同字典，没有统一的 Pydantic 响应模型。
2. 前端一个接口一个类型，只能把所有可能字段标可选。
3. `ResumeReportView` 用 `review?.status === 'done' && review.dimension_scores` 双重判断。
4. 可辨识联合能让 TypeScript 在 `status === 'done'` 分支里自动收窄字段。

| 设计 | 类型安全 | 使用成本 |
|---|---|---|
| 全可选字段 | 弱 | 到处可选链 |
| 三个独立类型 | 强 | 需要类型守卫/断言 |
| 可辨识联合 | 强 | 判别字段即可收窄 |

**递进追问。**

**追问 1 · 后端为什么不用统一的响应模型？** 三个状态字段差异大，Pydantic 模型要么全可选，要么拆三个 response model；当前实现选择了简单返回 dict。前端类型是手工跟随后端的。

**追问 2 · `priority` 只有三个字面量，后端会给别的值吗？** 后端从 LLM 结构化输出取，理论上可能超出；类型断言不校验运行时。渲染时应给默认样式。

**常见误答。** “可选字段就是后端一定返回、只是可能为 null。” `?` 表示字段可能不存在，和值为 `null` 不是一回事；这里两种都可能。
