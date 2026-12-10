# frontend/src/views/resume/ResumeReportView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/resume/ResumeReportView.vue`，共 169 行。路由 `/resume/:reviewId`（`router/index.ts` L56–60），展示简历审查的三种终态/中间态：`processing`、`done`、`failed`。

它通过 `GET /api/v1/resume/reviews/{reviewId}` 轮询，间隔 5 秒；用 `mounted` 标志防止组件卸载后继续写状态。子组件 `DimensionScoreCard` 负责单个维度卡片。

前置知识：Vue 3 生命周期、递归 `setTimeout`、`v-if/v-else-if` 分支、Element Plus。本文按静态代码推导，未实测审查耗时。

## 模板：状态机（L1–95）

```vue
<!-- L5-9 -->
<div v-if="loading" style="margin-top: 24px">
  <el-skeleton :rows="10" animated />
</div>

<template v-else-if="review?.status === 'done' && review.dimension_scores">
  ...
</template>

<el-card v-else-if="review?.status === 'processing'" ...>
  <el-icon class="is-loading"><Loading /></el-icon>
  <p>AI 正在审查中，请稍候...</p>
  <p>通常需要 30-60 秒</p>
  <p v-if="transientError">{{ transientError }}</p>
</el-card>

<el-card v-else-if="review?.status === 'failed'" ...>
  <el-result icon="error" title="审查失败" :sub-title="review?.error_msg || '请重新上传简历'">
    <el-button @click="router.push('/resume')">重新上传</el-button>
  </el-result>
</el-card>
```

三个分支互斥，顺序是 `done` → `processing` → `failed`。`review` 为 `null` 时四个条件都为假，页面只剩顶部返回栏和空白主体——首次请求失败且 `transientError` 有值时，用户看不到任何提示，因为错误文案只在 `processing` 卡片内部渲染（L84）。这是按代码推导的空白态缺陷。

`done` 分支还要求 `review.dimension_scores` 为真；空数组 `[]` 在 JS 中为真，所以后端返回空维度时仍会进入 done 分支，只是维度区为空。

## done 分支的内容（L9–78）

1. **综合评分卡片**（L11–17）：`review.weighted_score?.toFixed(1)`，满分 100；`summary.overall_comment` 有值才显示。
2. **六维度评分**（L20–35）：三列布局（`:span="8"`），`v-for="dim in review.dimension_scores"`，把 `dimension/score/weight/issues/suggestions` 传给 `DimensionScoreCard`。
3. **问题清单**（L38–51）：`review.issues` 非空才显示；表格列优先级（用 `priorityType` 映射颜色）、维度、问题描述、原文位置、修改建议。
4. **综合建议**（L54–77）：左右两列“亮点 / 核心改进项”，下方“岗位匹配度评估”。

```ts
// L112-116
function priorityType(p: string) {
  if (p === 'high') return 'danger'
  if (p === 'medium') return 'warning'
  return 'info'
}
```

按后端类型（`api/resume.ts` L18–24）`priority` 只有 `high/medium/low`；`low` 落 `info`。

## 轮询与卸载保护（L118–157）

```ts
async function fetchReview() {
  if (!mounted) return
  try {
    const { data } = await resumeApi.getReview(route.params.reviewId as string)
    if (!mounted) return
    transientError.value = ''
    review.value = data
    if (data.status !== 'processing') stopPoll()
  } catch {
    if (mounted) transientError.value = '服务短暂不可用，正在自动重试...'
  } finally {
    if (mounted) loading.value = false
  }
}

onMounted(() => {
  mounted = true
  fetchReview()
  const schedulePoll = () => {
    if (!mounted) return
    pollTimer = setTimeout(async () => {
      await fetchReview()
      if (mounted && (!review.value || review.value.status === 'processing')) {
        schedulePoll()
      }
    }, 5_000)
  }
  schedulePoll()
})
onUnmounted(() => {
  mounted = false
  stopPoll()
})
```

设计要点：

1. **入口和返回都检查 `mounted`。** 请求前如果已卸载直接 return；请求返回后如果已卸载，不再写 `review`。
2. **停止条件。** `data.status !== 'processing'` → `stopPoll`。`done` 和 `failed` 都是终态；轮询回调里也用 `!review || status==='processing'` 判断。
3. **失败继续重试。** 请求失败时 `review` 可能保持旧值（processing）或 `null`，回调条件都成立，于是 5 秒后继续。
4. **首次请求与定时器并行。** `fetchReview()` 未 await 就排了 5 秒后的定时器；即使首次立刻拿到终态并 `stopPoll`，之后 `schedulePoll` 又创建了一个新定时器，5 秒后还会再请求一次。这是按代码推导的多余请求。
5. **loading 只关一次。** 首次 `finally` 后 `loading=false`，后续轮询不再显示骨架屏；`transientError` 成功后清空。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `loading=true`、`review=null`、`transientError=''`、`mounted=false`；`reviewId` 来自 `route.params`。

**条件命中 / 参数来源。**

- 首次请求返回 `processing`：`review={status:'processing'}`，显示转圈卡片；5 秒后继续。
- 返回 `done`：`transientError` 清空，渲染总分、六维卡片、问题表、总结；`stopPoll`。
- 返回 `failed`：`error_msg` 作为副标题，按钮回 `/resume`；`stopPoll`。
- 请求抛错：`transientError='服务短暂不可用，正在自动重试...'`；如果 `review` 仍为 processing，卡片内显示该文案；如果 `review` 为 null，页面空白。
- 组件卸载：`mounted=false`，清定时器；在途请求返回后因 `!mounted` 直接 return。

**执行后 UI/请求/异常。** 正常流程是“骨架屏 → 处理中卡片 → 报告”；异常流程是“骨架屏 → 空白或处理中 + 错误文案 → 自动重试”。没有手动重试按钮，也没有失败次数上限。

## 面试题

### 题 1 · `mounted` 标志解决了什么问题？为什么不用 `onUnmounted` 里取消请求？

**面试官问法。** 代码里维护了一个普通的 `let mounted = false`，在 `fetchReview` 入口、请求返回后、`finally` 都判断它。它防的是什么？和 `AbortController` 有什么区别？

**口述答案。** 防的是“组件卸载后，在途请求返回，继续写 `review/loading` 并可能排下一次轮询”。`mounted` 是逻辑开关，不能真正取消网络请求，只是丢弃结果；`AbortController` 能中止 fetch，但 axios 需要传 `signal` 并处理取消异常。两者可以结合：卸载时 abort，回调里再判 mounted。

**展开推导。**

1. 用户点返回后组件卸载，但 `fetchReview` 的 Promise 还在飞；返回后若直接 `review.value=data`，Vue 不会报错，但会持有已卸载组件的引用，且 `data.status==='processing'` 时不会 `stopPoll`，定时器可能继续。
2. 入口 `if (!mounted) return` 阻止已卸载后的新请求（例如定时器刚好触发）。
3. 返回后 `if (!mounted) return` 阻止写状态；`finally` 里也判，避免改 loading。
4. 卸载钩子把 `mounted=false` 并 `stopPoll()`，清掉未触发的定时器。
5. 对比：`AbortController` 需要在 `resumeApi.getReview` 里透传 `signal`，并在 catch 中识别 `CanceledError`，否则会把取消当失败显示“服务不可用”。

**递进追问。**

**追问 1 · 为什么首次请求和定时器会多一次请求？** `schedulePoll()` 无条件排 5 秒后的任务；首次请求若很快拿到终态并 `stopPoll`，此时定时器还没创建，随后创建的定时器不会被清，5 秒后仍会查一次。可在 `schedulePoll` 前判断 `review?.status === 'processing'`。
**追问 2 · 请求失败会永远重试吗？** 会，只要组件还在且没拿到终态；404 这类不可恢复错误也会每 5 秒重试，应该区分错误类型。

**常见误答。** “`mounted=false` 会取消 axios 请求。” 不会，只是丢弃响应；请求仍在网络上完成。

### 题 2 · 首次加载失败时页面为什么是空白？如何修复？

**面试官问法。** `transientError` 明明有值，为什么用户可能什么都看不到？`v-if` 链哪里漏了分支？你会怎么改？

**口述答案。** `transientError` 只在 `processing` 卡片里渲染；首次请求失败时 `review` 还是 `null`，`loading` 已经变 false，四个分支（loading/done/processing/failed）都不匹配，模板没有兜底，所以空白。应增加一个 `v-else` 错误卡片，或在 `review` 为空且 `transientError` 有值时显示错误/重试。

**展开推导。**

1. 模板条件：`loading` → `done && dimension_scores` → `processing` → `failed`。
2. 首次 catch：`transientError` 赋值，但 `review` 保持 `null`，`finally` 把 `loading=false`。
3. `null?.status` 是 `undefined`，三个业务分支全假；`v-else` 不存在 → 空。
4. 自动重试 5 秒后若成功，页面恢复；期间用户只看到空白。
5. 修复：加 `<el-result v-else icon="warning" :sub-title="transientError" />`，或把错误提示移到分支外；也可以在 catch 里构造 `review={status:'failed', error_msg:...}`，但要区分“暂时失败”和“终态失败”。

**递进追问。**

**追问 1 · 为什么 `done` 分支要求 `dimension_scores`？** 防止后端异常返回 `done` 但缺评分数据时模板访问 `review.dimension_scores` 出错（虽然 `v-for` 对 undefined 不报错）；这是一个防御性条件。
**追问 2 · `weighted_score?.toFixed(1)` 显示什么？** 有值显示一位小数；`undefined` 时渲染为空字符串，不会显示 `--`。若要占位需显式兜底。

**常见误答。** “`v-else-if` 会自动兜底。” 不会，条件都不满足且没有 `v-else` 时什么都不渲染。
