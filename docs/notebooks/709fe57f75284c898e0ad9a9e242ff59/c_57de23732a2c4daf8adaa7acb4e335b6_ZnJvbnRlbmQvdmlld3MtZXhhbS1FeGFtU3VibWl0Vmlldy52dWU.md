# frontend/src/views/exam/ExamSubmitView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/exam/ExamSubmitView.vue`，共 133 行。路由 `/exam`（`router/index.ts` L41–44），学生提交 `.docx` 答卷并查看自己的历史提交。

依赖：

- `examApi.submit(examId, file)` → `POST /api/v1/exam/submit`，`multipart/form-data`，后端返回 **202 + submission_id**，批改在后台异步跑；
- `examApi.listMySubmissions()` → `GET /api/v1/exam/my-submissions`；
- axios 实例统一注入 JWT、统一弹错误提示。

本页没有 props/emits，是路由级页面组件。本文按静态代码推导，未实测上传与批改时长。

## 表单与上传控件（L1–38）

```vue
<!-- L8-26 -->
<el-form :model="form" label-width="100px">
  <el-form-item label="试卷 ID">
    <el-input v-model="form.examId" placeholder="请输入试卷 ID（由教师提供）" />
  </el-form-item>
  <el-form-item label="答题文件">
    <el-upload ref="uploadRef" :auto-upload="false" :limit="1"
               accept=".docx" :on-change="handleFileChange"
               :on-remove="() => (form.file = null)">
      <el-button :icon="Upload">选择文件</el-button>
      <template #tip><div class="upload-tip">仅支持 .docx 格式，最大 20MB</div></template>
    </el-upload>
  </el-form-item>
  ...
</el-form>
```

- `auto-upload=false`：选文件不立即发请求，等“提交批改”。
- `limit=1`：只能选一个文件；`accept=".docx"` 只过滤文件选择器，不是安全校验。
- `handleFileChange(file)` 把 `file.raw`（原生 `File`）存进 `form.file`。
- 提示写“最大 20MB”，但前端**没有做大小校验**；后端 `exam.py` 的 `/submit` 也只校验 `.docx` 后缀和试卷存在性，没有显式大小限制（按代码推导，取决于服务器/网关限制）。
- `uploadRef` 声明了却从未使用，提交成功后也没有 `clearFiles()`，这是下一节要讲的坑。

## 提交逻辑（L111–125）

```ts
async function handleSubmit() {
  if (!form.examId || !form.file) return
  loading.value = true
  try {
    await examApi.submit(form.examId, form.file)
    ElMessage.success('提交成功，AI 正在批改中...')
    form.examId = ''
    form.file = null
    await fetchSubmissions()
  } catch {
    // 错误已由 client 拦截器处理
  } finally {
    loading.value = false
  }
}
```

`api/exam.ts` L88–95 把参数装进 `FormData`：

```ts
const form = new FormData()
form.append('exam_id', examId)
form.append('file', file)
return client.post('/exam/submit', form, {
  headers: { 'Content-Type': 'multipart/form-data' },
})
```

注意：手动设置 `Content-Type: multipart/form-data` 时，axios 仍需要 boundary；浏览器/XHR 通常会自动补，项目里这样写没有报错（按代码推导）。后端接收的是 `Form(...)` 的 `exam_id` 和 `File(...)` 的 `file`。

**成功后的状态复位不完整。** `form.file=null` 只清了响应式变量，`el-upload` 内部 `fileList` 仍保留刚选的文件；由于 `limit=1`，用户再点选择可能被限制提示，除非手动点移除（触发 `on-remove`）。正确做法是 `uploadRef.value?.clearFiles()`，这也是 `uploadRef` 本该用的地方。

**失败分支。** `catch` 为空，依赖 `client.ts` 拦截器：400 显示后端 `detail`（例如“试卷 ID 不存在”“仅支持 .docx”），409 重复提交也会显示 detail，500 显示“服务异常”。本页不再额外提示，避免双弹。

## 历史提交与状态映射（L83–109）

```ts
async function fetchSubmissions() {
  try {
    const { data } = await examApi.listMySubmissions()
    recentSubmissions.value = data.items
  } catch { /* 忽略 */ }
}

function statusType(status: string) {
  if (status === 'published') return 'success'
  if (status === 'pending_review') return 'warning'
  if (status === 'submitted') return 'danger'
  return 'info'
}

function statusLabel(status: string) {
  if (status === 'published') return '已发布'
  if (status === 'pending_review') return '等待教师确认'
  if (status === 'ai_processing') return 'AI 批改中'
  if (status === 'submitted') return '处理失败，请重新提交'
  return status
}
```

状态语义：

| 后端 status | 标签 | 颜色 | 含义 |
|---|---|---|---|
| `ai_processing` | AI 批改中 | info（灰） | 后台图执行中 |
| `pending_review` | 等待教师确认 | warning | AI 预批改完成，教师未发布 |
| `published` | 已发布 | success | 教师确认，可看最终分 |
| `submitted` | 处理失败，请重新提交 | danger | 异常/中断的兜底 |

`statusType` 没有单独处理 `ai_processing`，落到默认 `info`；与 `statusLabel` 的映射并不完全对称，但视觉上可接受。

历史表每行“查看结果”跳 `/exam/${row.submission_id}`（L60），进入结果页轮询。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `form={examId:'', file:null}`，按钮 `:disabled="!form.examId || !form.file"`；`onMounted(fetchSubmissions)` 拉历史，失败静默。

**条件命中 / 参数来源。**

- 选择文件：`handleFileChange` 取 `file.raw`；未做扩展名/大小二次校验。
- 点击提交：examId 来自输入框，file 来自上传控件；请求为 multipart，两个字段 `exam_id`、`file`。
- 后端 202：返回 `{submission_id, status, message}`（前端只用到成功与否），弹“提交成功，AI 正在批改中...”，清空表单，刷新历史。
- 后端 400（试卷不存在/格式错）：拦截器弹 detail，本页停留，表单内容保留（因为清空在成功之后）。
- 后端 409（同卷已有 pending/published 提交）：拦截器弹 detail，同样保留表单。

**执行后 UI/请求/异常。** 成功后历史表多一条 `ai_processing` 记录；点“查看结果”进入 `ExamResultView`，由该页每 8 秒轮询一次，直到 `published`。本页不轮询，也不自动跳结果页。

## 面试题

### 题 1 · 为什么提交接口返回 202，而不是等批改完再返回 200？前端如何知道批改完成？

**面试官问法。** `examApi.submit` 的响应只带 `submission_id/status/message`，后端是 202。为什么不等 AI 批改完再返回？前端提交后怎么拿到最终分数？

**口述答案。** 批改要跑 LangGraph、调用 LLM、可能跑代码沙箱，耗时远超声明的 HTTP 超时；202 表示“已接受、后台处理”，立即释放连接。前端拿到 `submission_id` 后跳结果页，结果页用轮询 `GET /exam/my-submissions/{id}`，未发布只拿到 status，发布后拿到完整逐题结果。

**展开推导。**

1. `client.ts` 超时 30 秒；批改通常更久，同步等待会超时或占满连接。
2. 后端 `POST /exam/submit` 写入 `ai_processing` 记录后启动后台任务，立即返回 202（`backend/api/v1/exam.py` L65 起）。
3. 学生查询接口在 `status != published` 时只返回 `{submission_id, status}`，不泄露未确认的 AI 分数（`exam.py` L427–432）。
4. 前端 `ExamResultView` 每 8 秒递归 `setTimeout` 拉一次，直到 `published` 或出现 `pre_review_summary`。
5. 教师确认发布后，`published` 分支才返回 `pre_review_summary`、`weak_points` 等完整数据。

**递进追问。**

**追问 1 · 为什么用递归 `setTimeout` 而不是 `setInterval`？** 避免上一次请求还没回来就发下一次，造成请求堆积；递归要等 `await fetchReview()` 完成后再排下一次。

**追问 2 · 如果用户关掉页面，后台批改会停吗？** 不会，后台任务是服务端异步任务；但前端不再轮询，结果要下次进入结果页才看到。

**常见误答。** “202 表示失败/重试。” 202 是 Accepted，表示已受理、异步处理中。

### 题 2 · `el-upload` 的 `auto-upload=false` 与提交后清空有什么坑？

**面试官问法。** 代码用了 `:limit="1"`、`:auto-upload="false"`，提交成功后把 `form.file` 置空。这样用户能直接再传一份吗？`uploadRef` 声明了为什么没用到？

**口述答案。** 不一定能。`form.file` 只是业务变量，`el-upload` 内部还维护自己的 `fileList`；`limit=1` 限制的是内部列表，提交后没清，用户再选会被“超出个数限制”拦住。`uploadRef` 本应用来调 `clearFiles()`，但代码没写。

**展开推导。**

1. `on-change` 只把原生文件写到 `form.file`，没有接管 `fileList`。
2. 成功后 `form.file=null`，`el-upload` 仍显示旧文件名；`limit` 计数仍为 1。
3. 用户点“移除”会触发 `on-remove`，把 `form.file` 再置空；这是当前唯一的清理路径。
4. 正确写法：成功后 `uploadRef.value?.clearFiles()`，或把 `v-model:file-list` 绑到自己的数组并在成功后清空。
5. 另外，`accept=".docx"` 只是选择器过滤；用户可拖入/改扩展名绕过，后端仍会校验后缀。

**递进追问。**

**追问 1 · 为什么不在前端校验文件大小？** 当前没写，提示文案只是说明；真正限制应在后端或网关。要加的话在 `handleFileChange` 里判断 `file.size` 并 `ElMessage.error`。
**追问 2 · 重复提交同一张试卷会怎样？** 后端对同学生同试卷的 `pending_review/published` 返回 409；前端只靠拦截器提示，没有禁用按钮或引导去结果页。

**常见误答。** “`form.file=null` 会同时清空上传组件。” 不会，业务变量和组件内部列表是两套状态。
