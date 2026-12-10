# frontend/src/views/resume/ResumeUploadView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/resume/ResumeUploadView.vue`，共 136 行。路由 `/resume`（`router/index.ts` L51–55），负责选择 PDF、上传、跳转报告页，并展示历史审查记录。

依赖：

- `resumeApi.upload(file)` → `POST /api/v1/resume/upload`，`multipart/form-data`，后端返回 **202 + review_id**，审查异步执行；
- `resumeApi.listReviews()` → `GET /api/v1/resume/reviews`；
- `resumeApi.deleteReview(id)` → `DELETE /api/v1/resume/reviews/{id}`。

本页没有用 `el-upload`，而是原生 `<input type="file">` 隐藏后由按钮触发。本文按静态代码推导，未实测上传。

## 文件选择与前端校验（L6–32、L81–99）

```vue
<!-- L6-21 -->
<div class="file-picker">
  <el-button :icon="UploadFilled" @click="triggerFilePicker">点击选择 PDF 文件</el-button>
  <input ref="fileInputRef" type="file" accept=".pdf"
         style="display: none" @change="handleFileChange" />
  <span v-if="selectedFile" class="file-name">{{ selectedFile.name }}</span>
  <el-button v-if="selectedFile" text type="danger" size="small" @click="clearFile">移除</el-button>
</div>
<div class="upload-tip">仅支持 PDF 格式，最大 10MB</div>
```

```ts
// L81-99
function triggerFilePicker() {
  fileInputRef.value?.click()
}

function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  if (file && file.size > 10 * 1024 * 1024) {
    ElMessage.error('文件超过 10MB 限制')
    input.value = ''
    return
  }
  selectedFile.value = file
}

function clearFile() {
  selectedFile.value = null
  if (fileInputRef.value) fileInputRef.value.value = ''
}
```

- `accept=".pdf"` 只是选择器过滤，不是安全校验；后端 `resume.py` 会检查 MIME/扩展。
- 前端限制 **10MB**，后端 `resume.py` L69 的错误文案是“最大支持 20MB”。按代码推导，10–20MB 的 PDF 会被前端直接拒绝，虽然后端能收；这是前后端阈值不一致。
- `input.value=''` 在超限和 `clearFile` 时重置，保证再次选择同一文件也能触发 `change`。
- 选中后按钮变为可用（`:disabled="!selectedFile"`，L27）。

## 上传（L101–111）

```ts
async function handleUpload() {
  if (!selectedFile.value) return
  loading.value = true
  try {
    const { data } = await resumeApi.upload(selectedFile.value)
    ElMessage.success('上传成功，AI 正在审查中...')
    router.push(`/resume/${data.review_id}`)
  } finally {
    loading.value = false
  }
}
```

`api/resume.ts` L51–57 用 `FormData` 追加 `file`，设置 `multipart/form-data`。后端返回 `{review_id, status:'processing', message}`，前端只用 `review_id` 立即跳到 `/resume/:reviewId`，由报告页轮询结果。

**没有 `catch`。** `try...finally` 只保证 loading 复位；请求失败时 Promise 继续 reject，`client.ts` 拦截器已弹错误，但浏览器控制台会留下未处理 rejection（按代码推导）。未做上传进度、取消、重复点击保护（按钮 `:loading` 在 Element Plus 中会临时禁用）。

## 历史记录（L36–64、L113–128）

```ts
async function fetchHistory() {
  try {
    const { data } = await resumeApi.listReviews()
    history.value = data.items
  } catch { /* ignore */ }
}

async function handleDelete(reviewId: string) {
  try {
    await resumeApi.deleteReview(reviewId)
    history.value = history.value.filter(r => r.review_id !== reviewId)
    ElMessage.success('已删除')
  } catch { /* error handled by client interceptor */ }
}
```

表格列：

- `review_id`（220px）、`created_at`、综合评分；
- `row.weighted_score !== undefined` 显示 `toFixed(1)`，否则显示“处理中”标签；
- 操作：“查看报告”跳 `/resume/${review_id}`；“删除”调 DELETE，成功后本地过滤，不重新拉列表（乐观更新，失败则不动）。

`fetchHistory` 失败静默，页面显示空表/空状态；右上角刷新按钮可重试。`onMounted(fetchHistory)` 只在进入页面时拉一次。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `selectedFile=null`，按钮禁用，`history=[]`；挂载后拉历史。

**条件命中 / 参数来源。**

- 点“选择文件”：触发隐藏 input；选中文件若 >10MB → 提示并清空 input，`selectedFile` 不变。
- 点“移除”：清 `selectedFile` 和 input value。
- 点“开始审查”：`selectedFile` 作为 `file` 字段上传；成功拿 `review_id` 跳转。
- 点“查看报告”：直接用行内 `review_id` 拼路由，不再请求。
- 点“删除”：DELETE 指定 id；成功本地移除行。

**执行后 UI/请求/异常。** 上传成功立即离开本页，报告页显示处理中并轮询；上传失败停留本页，文件仍选中，可重试。删除失败行保留，拦截器弹错误。历史列表中的“处理中”不会自动刷新，需要手动点刷新或重新进入页面。

## 面试题

### 题 1 · 为什么上传后立刻跳转，而不是等审查完成？报告页怎么拿结果？

**面试官问法。** `upload` 只返回 `review_id`，前端马上 `router.push`。审查还没完成，报告页怎么知道什么时候能显示？如果审查失败呢？

**口述答案。** 审查是后台异步任务，HTTP 只负责接收（202），立即返回 `review_id`。报告页用这个 id 每 5 秒轮询 `GET /resume/reviews/{id}`：`processing` 显示等待卡片，`done` 显示评分报告，`failed` 显示错误和重新上传入口。

**展开推导。**

1. 后端 `/upload` 写 `processing` 记录、启动后台任务后返回 202（`resume.py` L52 起）。
2. 前端拿 `data.review_id` 跳 `/resume/:reviewId`；报告页 `route.params.reviewId` 作为轮询键。
3. `resumeApi.getReview` 在 `processing` 时可能返回 `{review_id, status:'processing'}`；超时会被后端标记 `failed` 并带 `error_msg`。
4. 报告页 `status !== 'processing'` 时 `stopPoll()`；`failed` 分支展示 `el-result`。
5. 前端不传文件内容到报告页，避免大对象跨路由；只传 id。

**递进追问。**

**追问 1 · 为什么不在上传页显示进度？** 当前没有任务状态推送，只有跳转后的轮询；上传页只负责提交。要显示进度需要后端提供任务查询或 SSE。
**追问 2 · 用户在上传中途刷新会怎样？** 文件选择和 loading 都丢；如果请求已到后端，任务仍会跑，但用户不知道 `review_id`，只能从历史列表找。

**常见误答。** “上传接口会等 AI 审查完才返回。” 不会，返回 202，审查在后台。

### 题 2 · 前端 10MB、后端 20MB，这种不一致会带来什么问题？文件校验应该放哪？

**面试官问法。** 页面提示“最大 10MB”，后端代码写的是 20MB。用户传 15MB 的 PDF 会怎样？只靠 `accept=".pdf"` 够吗？应该在哪一层做校验？

**口述答案。** 15MB 文件在前端就被 `handleFileChange` 拦下，提示超 10MB，根本不会发请求；后端其实能接受，所以这是“前端比后端更严”的不一致。`accept` 只是选择器过滤，可以绕过；真正的类型、大小、内容校验必须在后端，前端校验只是体验优化。

**展开推导。**

1. 前端 `file.size > 10 * 1024 * 1024` 直接拒绝，`input.value=''`。
2. 后端 `resume.py` L69 允许到 20MB；两边阈值不同，产品上要么统一文案/常量，要么由后端下发限制。
3. `accept=".pdf"` 可被拖拽、改扩展名、直接构造请求绕过；后端还会检查文件头/MIME 与解析结果。
4. 前端校验的价值是减少无效上传和等待；不能作为安全边界。
5. 建议把限制抽成共享常量或配置接口，避免文案、代码、后端三处漂移。

**递进追问。**

**追问 1 · 为什么用原生 input 而不是 `el-upload`？** 原生 input 更轻，便于自定义按钮和文件名展示；代价是要自己处理重置、校验、可访问性。`el-upload` 自带列表和 `clearFiles`，但本页不需要多文件。
**追问 2 · 删除记录是乐观更新吗？** 是“请求成功后本地过滤”，不是先删再回滚；失败时保留原行，属于偏保守的更新。

**常见误答。** “`accept` 能阻止用户上传非 PDF。” 不能，只是文件选择框的过滤提示。
