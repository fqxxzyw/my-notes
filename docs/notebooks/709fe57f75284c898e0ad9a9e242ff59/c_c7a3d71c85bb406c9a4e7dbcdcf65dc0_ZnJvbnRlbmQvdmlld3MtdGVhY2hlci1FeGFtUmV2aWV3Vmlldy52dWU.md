# frontend/src/views/teacher/ExamReviewView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/teacher/ExamReviewView.vue`，共 372 行。路由 `/teacher/exam-review`，`meta.requiresTeacher: true`（`router/index.ts` L73–78），只有 `teacher/admin` 能进入。

页面分两层：

1. 待确认批改列表：`GET /api/v1/exam/pending-reviews`；
2. 审阅抽屉：`GET /api/v1/exam/submissions/{id}/review` 拉完整预批改，教师逐题改分/批注后 `POST /api/v1/exam/submissions/{id}/confirm` 发布。

核心状态是 `modifications`：每题一份 `{new_score, comment}`，默认取 AI 分；提交时只把“实际改动”的题发给后端。本文按静态代码推导，未实测发布。

## 列表（L3–31、L225–233）

```ts
async function fetchList() {
  loading.value = true
  try {
    const { data } = await examApi.getPendingReviews()
    list.value = data.items
  } finally {
    loading.value = false
  }
}
```

表格列：学员、试卷、提交时间、AI 预评分、待确认题数（warning 标签）、操作“审阅”。`v-loading="loading"` 覆盖整表；请求失败没有 catch，由 `client.ts` 拦截器提示，`loading` 仍会在 `finally` 复位。

`openReview(submissionId)` 用 `getSubmissionReviewTeacher`，与学员接口区分：

```ts
const { data } = await examApi.getSubmissionReviewTeacher(submissionId)
currentReview.value = data

for (const q of data.pre_review_summary?.by_question ?? []) {
  modifications[q.question_id] = { new_score: q.score, comment: '' }
}

expandedKeys.value = (data.pre_review_summary?.by_question ?? [])
  .filter(q => q.needs_review)
  .map(q => q.question_id)

drawerVisible.value = true
```

- 每次打开都重新初始化 `modifications`，同 id 的题覆盖旧值。
- 自动展开 `needs_review=true` 的题；其余折叠。
- 抽屉 `destroy-on-close` 只销毁 DOM，`currentReview/modifications` 仍在内存；打开下一份会覆盖。

## 改分模型（L185–201）

```ts
const modifications = reactive<Record<string, { new_score: number; comment: string }>>({})

const changedCount = computed(() => {
  if (!currentReview.value) return 0
  return currentReview.value.pre_review_summary.by_question
    .filter(q => scoreChanged(q)).length
})

function scoreChanged(q: { question_id: string; score: number }) {
  const mod = modifications[q.question_id]
  return mod !== undefined && mod.new_score !== q.score
}
```

- 只有 `new_score !== q.score` 算改动；只写批注不改分不算 `changedCount`，但提交时也只提交改分题，因此**只写批注、不改分的题不会进入 `modifications`**。按代码推导，教师若想保留 AI 分只加批注，当前实现不会发送这条批注。
- `onScoreChange(q)` 是空函数（L199–201），仅作为扩展点；`changedCount` 依赖 `reactive` 自动重算。
- `modifications[q.question_id]` 在模板里直接 `.new_score`，依赖 `openReview` 的初始化；若某题不在初始化循环里会报错，当前数据来源一致。

## 逐题渲染（L62–152）

标题行（L69–85）：

```vue
<el-tag :type="scoreChanged(q) ? 'danger' : (q.needs_review ? 'warning' : 'success')">
  {{ scoreChanged(q) ? '已改分 ' + modifications[q.question_id]?.new_score : q.score }}
  / {{ q.full_score }} 分
  <span v-if="q.needs_review && !scoreChanged(q)">· 需确认</span>
</el-tag>
```

优先级：已改分（红）> 需确认（黄）> 正常（绿）。改分后仍显示“已改分 X / 满分”，不再显示“需确认”。

详情区：

- `q.content` 有值才显示题目；
- 学员答案为空显示“（未作答）”；参考答案有值才显示；
- AI 反馈、得分点明细（`point_results`，命中/未命中图标 + 缺失点）；
- 代码题显示测试用例：`sandbox_skipped` 时“Judge0 沙箱跳过”，否则“通过 X / Y”；
- 教师改分区：`el-input-number` 限制 `0..q.full_score`，旁边 `el-input` 写批注。

得分点图标用动态组件字符串：

```vue
<el-icon :color="pt.earned ? '#67c23a' : '#f56c6c'">
  <component :is="pt.earned ? 'CircleCheck' : 'CircleClose'" />
</el-icon>
```

虽然 script 里 import 了 `CircleCheck/CircleClose`，模板传的是字符串；能工作是因为 `main.ts` L13–16 把所有 Element Plus 图标全局注册了。若移除全局注册，这里会解析失败。

## 确认发布（L252–282）

```ts
const changedMods = questions
  .filter(q => scoreChanged(q))
  .map(q => ({
    question_id: q.question_id,
    new_score:   modifications[q.question_id].new_score,
    comment:     modifications[q.question_id].comment || undefined,
  }))

const action = changedMods.length > 0 ? 'modify' : 'approve'

await examApi.confirmReview(currentReview.value.submission_id, {
  action,
  modifications: changedMods,
})

ElMessage.success('批改结果已发布')
drawerVisible.value = false
fetchList()
```

- `approve`：完全不改分，直接发布 AI 结果；`modify`：带改动列表。
- `comment` 空串转 `undefined`，不传空批注。
- 成功后关抽屉并刷新列表，该提交从 `pending_review` 消失。
- 失败走 catch：`e?.response?.data?.detail ?? '发布失败，请重试'`。但 `client.ts` 拦截器对 `detail` 已经弹过一次，这里再弹一次，可能双提示。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `list=[]`、`loading` 初始 false，`onMounted(fetchList)` 后变 true；抽屉关闭，`modifications={}`。

**条件命中 / 参数来源。**

- 点刷新：重新 `GET /pending-reviews`；失败由拦截器提示。
- 点审阅：`submission_id` 来自行数据；拉教师版详情；初始化每题改分表；展开需确认题；开抽屉。
- 改分：`new_score` 受 `0..full_score` 限制；`changedCount` 实时重算，按钮文案在“确认发布/修改后确认发布”之间切换。
- 点确认：只收集 `scoreChanged` 的题；有改动 `action='modify'`，否则 `approve`；POST 后关闭并刷新。
- 取消：只关抽屉，不提交；本次修改留在内存，下次打开同一份会被重新初始化覆盖。

**执行后 UI/请求/异常。** 成功：列表移除该行，提示“批改结果已发布”。失败：抽屉保持打开、`confirming` 复位，拦截器与本页各弹一次错误。若某题只写批注不改分，提交后批注不会保存（当前契约只提交改分题）。

## 面试题

### 题 1 · `approve` 和 `modify` 如何选择？为什么只提交改动的题？

**面试官问法。** 确认发布时 `action` 取决于 `changedMods.length`。如果教师只改了批注没改分，会走哪个分支？只提交改动题有什么好处和风险？

**口述答案。** 只改批注不改分时 `scoreChanged` 为假，`changedMods` 为空，走 `approve`；批注不会被提交。只提交改分题能减少 payload、让后端明确“未提到的题沿用 AI 分”，避免全量覆盖和并发写冲突；风险是“只改批注”这类非分数字段被忽略。

**展开推导。**

1. `scoreChanged` 只比较 `new_score !== q.score`，不看 `comment`。
2. `changedMods` 用同一个过滤条件，所以批注被绑定在“该题改分”上。
3. `action='modify'` 时后端按 `question_id` 更新教师分/批注；`approve` 表示全盘接受 AI 结果（后端 `confirm` 逻辑按 action 分支）。
4. 好处：避免把未改动的题也回传，减少误覆盖；与“教师只对争议题负责”的产品语义一致。
5. 若要支持纯批注，应把 `scoreChanged || comment.trim()` 作为“有改动”的条件，并在提交时区分 `new_score` 是否变化。

**递进追问。**

**追问 1 · 为什么改分控件 `:max="q.full_score"`？** 防止教师给出超过满分的分数；`:min="0"` 防止负分。后端仍应校验。
**追问 2 · 抽屉 `destroy-on-close` 能清空修改吗？** 不能，它只销毁 DOM；`modifications` 是组件级 reactive，下次 `openReview` 通过重新赋值覆盖同 id 项。若新提交缺少某些旧题 id，旧键仍留在对象里，但不会被渲染或提交。

**常见误答。** “改批注也会走 modify。” 不会，`changedCount` 和 `changedMods` 都只看分数。

### 题 2 · 动态组件为什么用字符串 `'CircleCheck'`？和直接写组件有什么区别？

**面试官问法。** 模板里 `<component :is="pt.earned ? 'CircleCheck' : 'CircleClose'" />` 传的是字符串，script 里却 import 了这两个图标。为什么能渲染？如果换成 `<CircleCheck />` 会怎样？

**口述答案。** `:is` 传字符串时，Vue 会按全局注册名解析组件；`main.ts` 已把所有 Element Plus 图标全局注册，所以能渲染。script 里的 import 在这种写法下其实没被模板使用（可能只是为了满足 lint/可读性）。直接写 `<CircleCheck />` 也可以，且不依赖全局注册，打包/类型检查更明确。

**展开推导。**

1. `main.ts` L13–16 遍历 `@element-plus/icons-vue` 的导出并 `app.component(key, component)`。
2. `:is="'CircleCheck'"` 走全局组件解析；若未全局注册，会渲染成未知元素/警告。
3. import 的 `CircleCheck` 是局部绑定，模板字符串不会引用它；直接写标签才会用局部绑定。
4. 更稳妥的写法是把组件对象放进 map：`:is="pt.earned ? CircleCheck : CircleClose"`，避免字符串拼写错误和全局依赖。
5. 这也解释了为什么删除全局图标注册后，其他用字符串动态组件的页面会一起坏。

**递进追问。**

**追问 1 · 为什么 `point_results` 的图标颜色用 `:color` 而不是 class？** Element Plus 的 `el-icon` 支持 `color` prop，直接映射命中/未命中；class 方案也可，但需要额外 CSS。
**追问 2 · 代码题的 `sandbox_skipped` 为什么优先于测试用例数？** 沙箱跳过时 `test_cases_passed/total` 可能没有意义，先显示“跳过”避免误导。

**常见误答。** “`import` 了组件，字符串就能解析到局部组件。” 不会，字符串只查全局注册表。
