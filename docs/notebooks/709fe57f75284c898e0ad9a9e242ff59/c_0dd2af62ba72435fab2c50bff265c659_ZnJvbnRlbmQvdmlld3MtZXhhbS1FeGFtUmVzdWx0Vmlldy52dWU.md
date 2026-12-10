# frontend/src/views/exam/ExamResultView.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/views/exam/ExamResultView.vue`，共 168 行。路由 `/exam/:submissionId`（`router/index.ts` L45–49），学生查看某次提交的批改状态与结果。

核心机制是**轮询**：`GET /api/v1/exam/my-submissions/{submissionId}`，未发布时后端只返回状态，发布后返回完整逐题结果。页面用递归 `setTimeout` 每 8 秒拉一次，直到 `status === 'published'` 或拿到 `pre_review_summary`。

前置知识：Vue Router 动态参数、`computed`、`onMounted/onUnmounted`、Element Plus 折叠面板。本文按静态代码推导，未实测发布流程。

## 模板：四种状态（L1–91）

```vue
<!-- L5-17 -->
<div v-if="loading" class="loading-state">
  <el-skeleton :rows="8" animated />
</div>

<template v-else-if="review">
  <el-alert v-if="review.pre_review_summary" :title="statusTitle"
            :type="statusAlertType" :closable="false" />
  ...
</template>

<el-empty v-else description="暂无批改结果，请稍后刷新" />
```

渲染优先级：

1. `loading` → 骨架屏（首次请求未返回）。
2. `review` 有值 → 状态提示 + 总分 + 薄弱点 + 逐题详情。
3. 都没有 → “暂无批改结果”。

**状态提示的条件是 `review.pre_review_summary`**，不是 `review.status`。按后端契约，未发布时只返回 `{submission_id, status}`（`backend/api/v1/exam.py` L427–432），所以学生在 `pending_review` 阶段看不到“等待教师确认”的 alert，也看不到 AI 预评分；页面只显示空状态，但轮询仍在继续。这是契约与 UI 预期不一致的地方。

总分卡片（L20–29）：

```vue
<div class="score-num">
  {{ review.pre_review_summary?.total_score ?? '--' }}
  <span class="score-full">/ {{ review.pre_review_summary?.full_score ?? '--' }}</span>
</div>
<div class="score-label">{{ review.status === 'published' ? '最终得分' : 'AI 预评分' }}</div>
```

可选链保证未发布不崩，但此时整块 `template v-else-if="review"` 仍会渲染（review 对象存在），于是会看到 `-- / --` 和“AI 预评分”，下方逐题列表为空。这与“暂无批改结果”的意图不完全一致。

## 薄弱点字段不匹配（L30–48）

```vue
<el-tag v-for="wp in review.weak_points" :key="wp.knowledge_point" type="danger">
  {{ wp.knowledge_point }}（错 {{ wp.wrong_count }} 题）
</el-tag>
```

而 `api/exam.ts` 的类型定义是：

```ts
weak_points: Array<{ tag: string; wrong_count: number; ... }>
```

后端 `exam/nodes.py` 生成 WeakPoint 也用 `tag` 字段（L959、L1062）。因此按代码推导，这里 `wp.knowledge_point` 是 `undefined`：标签显示“（错 N 题）”而没有知识点名，`:key` 也全是 `undefined`（Vue 会警告重复 key）。这是一个真实的字段名错配，应改为 `wp.tag`。同一仓库的 `ExamReviewView` 用的是正确的 `wp.tag`，可作为对照。

## 逐题详情（L52–86）

```vue
<el-collapse-item v-for="q in review.pre_review_summary?.by_question"
                  :key="q.question_id" :name="q.question_id">
  ...
  <el-tag type="success">{{ q.final_score ?? q.score }} / {{ q.full_score }} 分</el-tag>
  <div class="q-row"><b>学员答案：</b>{{ q.student_answer }}</div>
  <div v-if="q.correct_answer" class="q-row"><b>参考答案：</b>{{ q.correct_answer }}</div>
  <div class="q-row"><b>AI 反馈：</b>{{ q.ai_feedback }}</div>
  <div v-if="q.teacher_comment" class="q-row teacher-comment">
    <b>教师批注：</b>{{ q.teacher_comment }}
  </div>
```

- `final_score ?? q.score`：教师改过用教师分，否则用 AI 分；后端 `get_my_submission` 已经算好 `final_score`（L481–485）。
- `q.teacher_comment` 为空字符串时 `v-if` 为假，不显示。
- 后端发布分支返回的 `by_question` 里没有 `test_cases_passed` 等代码题字段（只有 `point_results/quality_feedback`），本页也没有展示代码沙箱信息，属于简化展示。

## 轮询实现（L117–152）

```ts
async function fetchReview() {
  try {
    const { data } = await examApi.getSubmissionReview(route.params.submissionId as string)
    review.value = data
    if (data.status === 'published' || data.pre_review_summary) {
      stopPoll()
    }
  } catch {
    stopPoll()
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  fetchReview()
  const schedulePoll = () => {
    pollTimer = setTimeout(async () => {
      await fetchReview()
      if (review.value?.status !== 'published' && !review.value?.pre_review_summary) {
        schedulePoll()
      }
    }, 8_000)
  }
  schedulePoll()
})
onUnmounted(stopPoll)
```

几个细节：

1. **首次请求与第一次轮询并行安排。** `fetchReview()` 没有 `await`，紧接着就 `setTimeout(8s)`；第一次请求很快返回也不会取消这个定时器，8 秒后仍会再拉一次。属于轻微多余请求，不致命。
2. **停止条件有两套。** `fetchReview` 内看到 `published` 或 `pre_review_summary` 就 `clearTimeout`；定时器回调里也用同样条件决定是否继续。两处一致。
3. **失败不会永久停。** `catch` 里 `stopPoll()` 只清当前定时器；但 `schedulePoll` 的回调在执行 `fetchReview()` 后仍会判断 `review` 为 `null` → 条件为真 → 继续排下一次。因此网络错误后会每 8 秒重试；404（submission 不存在/不属于本人）也会无限重试。
4. **组件卸载清理。** `onUnmounted(stopPoll)` 清掉未执行的定时器；但已在途的请求不会取消，返回后仍会写 `review`（组件已卸载，Vue 不报错，属于浪费）。
5. **`loading` 只在第一次请求的 `finally` 置 false**，之后轮询不再显示骨架屏。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** `loading=true`、`review=null`、`pollTimer=null`；`submissionId` 来自 `route.params.submissionId`。

**条件命中 / 参数来源。**

- 首次 `GET /exam/my-submissions/{id}` 返回 404：`catch` 清定时器、`loading=false`，模板显示“暂无批改结果”；8 秒后定时器仍会重试。
- 返回 `{status:'ai_processing'|'pending_review'}`：`review` 有值但没有 `pre_review_summary`，模板显示空分卡片；轮询继续。
- 返回 `published` + 完整 `pre_review_summary`：显示 alert、总分、薄弱点、逐题；`stopPoll` 停止轮询。
- 请求抛网络错误：`catch` 清当前定时器，但后续递归仍会重试。

**执行后 UI/请求/异常。** 发布前是一个“空壳结果页 + 每 8 秒一次请求”；发布后一次性填充全部内容。异常没有单独的错误提示，用户只能看到空状态或旧数据。若后端在 `pending_review` 阶段返回 `pre_review_summary`（当前不会），轮询会提前停止并展示 AI 预评分。

## 面试题

### 题 1 · 为什么用递归 `setTimeout` 轮询？停止条件和异常重试分别怎么设计？

**面试官问法。** 页面每 8 秒查一次状态。为什么不用 `setInterval`？什么时候停？请求失败后还会继续吗？组件卸载后定时器怎么办？

**口述答案。** 递归 `setTimeout` 保证上一次请求完成后再排下一次，避免慢请求堆积；`setInterval` 不管上一次是否完成都会继续发。停止条件是 `status === 'published'` 或已拿到 `pre_review_summary`。请求失败只清当前定时器，但递归回调判断 `review` 仍为空会继续排下一次，所以会自动重试；卸载时 `stopPoll` 清理。

**展开推导。**

1. `schedulePoll` 在定时器回调里 `await fetchReview()`，完成后再决定是否 `schedulePoll()`，天然串行。
2. `fetchReview` 成功且终态 → `stopPoll`；同时回调条件为假 → 不再排。
3. `fetchReview` 失败 → `stopPoll` 只清“当前这次”的 id；回调继续执行，`review` 为 null，条件 `undefined !== 'published' && true` 成立 → 继续排。
4. 卸载 → `onUnmounted(stopPoll)` 清掉未触发的 timer；在途请求无法取消，但没有 `mounted` 标志，返回后仍写已卸载组件的 ref。
5. 改进：加 `AbortController` 或 `mounted` 标志；404 这类不可恢复错误应停止轮询。

**递进追问。**

**追问 1 · 为什么首次 `fetchReview()` 后还会多一次请求？** 定时器在 `onMounted` 里无条件排了 8 秒后的一次；如果首次请求 1 秒就返回终态并 `stopPoll`，定时器已被清掉，不会多；只有首次未到终态时才需要，逻辑上可接受。如果是终态，`stopPoll` 在定时器创建之前执行，随后 `schedulePoll` 又创建了一个，8 秒后仍会再查一次——这是按代码推导的多余请求。

**追问 2 · 轮询间隔 8 秒合理吗？** 是产品折中：越短越及时但请求多；更长则发布后延迟明显。更好的方案是 SSE/WebSocket 推送或带 `Retry-After` 的长轮询。

**常见误答。** “请求失败会停止轮询。” 不会，递归条件仍会继续，除非组件卸载或拿到终态。

### 题 2 · 这个页面和后端的状态契约有哪些不一致？

**面试官问法。** 页面写了 `statusTitle` 和 AI 预评分，但学生往往看不到；薄弱点标签只显示“错 N 题”。分别是什么原因？

**口述答案。** 后端学生查询接口在未发布时只返回 `status`，不带 `pre_review_summary`，而模板的 alert 和总分都依赖 `pre_review_summary`，所以等待教师确认阶段只显示空壳。薄弱点字段后端和类型定义都是 `tag`，模板却读 `wp.knowledge_point`，取到 undefined。

**展开推导。**

1. `backend/api/v1/exam.py` L427–432：`status != published` 直接返回 `{submission_id, status}`；发布分支才组装 `pre_review_summary`。
2. 前端 L11 的 `v-if="review.pre_review_summary"` 在未发布时为假；L24 的总分显示 `--`。
3. 前端 L36/L41 用 `wp.knowledge_point`；`api/exam.ts` L19 和 `exam/nodes.py` L959 都是 `tag`。
4. 结果：知识点名为空、key 重复；`wrong_count` 仍能显示。
5. 修复：后端未发布时也可返回 `pre_review_summary`（如果产品允许学生看 AI 预评分），或前端在 `pending_review` 时显示“等待教师确认”的独立提示；字段统一为 `tag`。

**递进追问。**

**追问 1 · 为什么后端不让学生看未确认的 AI 分数？** 教师可能改分，提前展示会误导；产品选择发布后才给最终结果。前端应据此调整文案，而不是显示空分。
**追问 2 · `q.final_score ?? q.score` 与后端 `final_score` 有什么关系？** 后端已把 `final_score` 设为教师分或 AI 分；前端再兜底一次，防止旧数据缺字段。`??` 只对 `null/undefined` 生效，0 分不会被误替换。

**常见误答。** “后端会返回预评分，只是前端没渲染。” 当前后端未发布分支明确不返回，前端即使想渲染也没有数据。
