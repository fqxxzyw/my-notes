# frontend/src/components/resume/DimensionScoreCard.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/resume/DimensionScoreCard.vue`，共 75 行。它是简历审查报告里单个维度的评分卡片：维度名、分数、权重、进度条、问题列表、改进建议。

唯一使用方是 `ResumeReportView`：

```vue
<!-- ResumeReportView L27-33 -->
<DimensionScoreCard
  :dimension="dim.name"
  :score="dim.score"
  :weight="dim.weight"
  :issues="dim.issues"
  :suggestions="dim.suggestions"
/>
```

数据来自后端 `GET /resume/reviews/{id}` 的 `dimension_scores` 数组（`api/resume.ts` L9–16）。本组件没有 emits，是纯展示组件。本文按静态代码推导，未实测。

## props（L39–45）

```ts
const props = defineProps<{
  dimension: string
  score: number
  weight: number
  issues: string[]
  suggestions: string[]
}>()
```

- `score` 约定 0–100（模板固定显示 `/100`）。
- `weight` 约定 0–1 的小数（模板 `(weight * 100).toFixed(0)` 显示百分比）；若后端传 20 表示 20%，这里会显示 2000%，存在契约风险。
- `issues/suggestions` 是字符串数组，必填；父级直接传 `dim.issues`，若后端缺字段会得到 `undefined`，模板 `issues.length` 会报错（按代码推导，当前后端 `DimensionScore` 总是带这两个字段）。

## 模板与计算（L1–52）

```vue
<!-- L1-32 -->
<el-card class="dimension-card">
  <div class="dim-header">
    <span class="dim-name">{{ dimension }}</span>
    <div class="dim-score">
      <span class="score-val">{{ score }}</span>
      <span class="score-max">/100</span>
    </div>
  </div>
  <el-progress :percentage="score" :color="progressColor"
               :stroke-width="8" :show-text="false" />
  <div class="dim-weight">权重 {{ (weight * 100).toFixed(0) }}%</div>

  <div v-if="issues.length" class="issue-list">
    <div v-for="(issue, i) in issues" :key="i" class="issue-item">
      <el-icon color="#ff4d4f"><Warning /></el-icon><span>{{ issue }}</span>
    </div>
  </div>

  <div v-if="suggestions.length" class="suggestion-list">
    <div v-for="(s, i) in suggestions" :key="i" class="suggestion-item">
      <el-icon color="#52c41a"><CircleCheck /></el-icon><span>{{ s }}</span>
    </div>
  </div>
</el-card>
```

```ts
// L47-51
const progressColor = computed(() => {
  if (props.score >= 80) return '#52c41a'
  if (props.score >= 60) return '#faad14'
  return '#ff4d4f'
})
```

颜色分档：

| 分数 | 颜色 | 语义 |
|---|---|---|
| >= 80 | 绿 `#52c41a` | 良好 |
| >= 60 | 橙 `#faad14` | 及格/待改进 |
| < 60 | 红 `#ff4d4f` | 较差 |

`el-progress` 的 `:percentage` 期望 0–100；后端若给 0–1 的小数会显示成 0.8% 的进度，需要契约保证。`issues` 用红色警告图标，`suggestions` 用绿色对勾图标，形成“问题/建议”的视觉对照。

## 样式（L54–75）

- `.dimension-card { height: 100% }`：在 `el-col` 中撑满同列高度，六张卡对齐。
- 头部左右分布维度名与分数，分数 22px 粗体蓝色。
- 权重 12px 灰色，位于进度条下。
- 问题/建议列表项 `display:flex`，图标不换行，文字 13px、行高 1.5。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级传入一个维度的五个字段；组件不请求数据、不写状态。

**条件命中 / 参数来源。**

- `score >= 80` → 绿色进度；`>= 60` → 橙色；否则红色。分数文本始终显示原值 + `/100`。
- `weight` → `weight * 100` 四舍五入成百分比文案。
- `issues.length > 0` → 渲染问题列表；空数组不渲染。
- `suggestions.length > 0` → 渲染建议列表；空数组不渲染。

**执行后 UI/请求/异常。** 纯展示。父级 `ResumeReportView` 在 `status==='done'` 时按 `dimension_scores` 三列平铺六张卡（`:span="8"`）。没有加载态和错误分支；数据异常（缺字段、超范围分数）会直接反映到 UI。

## 面试题

### 题 1 · 为什么把单个维度拆成组件，而不是在报告页里直接 `v-for` 写卡片？

**面试官问法。** 报告页已经有 `v-for="dim in review.dimension_scores"`，为什么里面不直接写 `el-card`，而是再抽一个 `DimensionScoreCard`？这样多一层 props 有什么代价？

**口述答案。** 拆组件把“一个维度怎么展示”的模板和颜色规则收在一处，报告页只负责布局和数据传递；六个维度结构完全一致，复用度高，也便于单独测试/改样式。代价是 props 接口需要维护，数据字段变化要同步；对这么小的卡片，收益主要是可读性和职责分离，不是性能。

**展开推导。**

1. `ResumeReportView` 的职责是状态机（loading/processing/done/failed）和页面布局。
2. 维度卡片的职责是分数、进度条颜色、问题/建议列表；颜色阈值是展示规则，放在卡片内更内聚。
3. 如果内联，报告页模板会增加约 30 行，颜色 computed 也要放在页面级，和轮询逻辑混在一起。
4. props 是单向数据流：父级只传值，卡片不改数据，符合展示组件模式。
5. 代价：五个 props 都要在父级重复绑定；字段重命名要改两处；没有类型共享时容易漂移。

**递进追问。**

**追问 1 · 为什么 `progressColor` 用 `computed` 而不是方法？** 它只依赖 `props.score`，computed 有缓存，score 不变就不重算；方法每次渲染都执行。规模小，但语义更准确。
**追问 2 · `issues` 用索引作 key 有问题吗？** 列表是静态展示、不重排，索引 key 可接受；如果以后支持删除/排序，应改用稳定 id。

**常见误答。** “拆组件能提升渲染性能。” 这里主要是结构和复用；组件拆分本身不减少渲染量。

### 题 2 · `weight` 和 `score` 的单位约定是什么？单位不一致会怎样？

**面试官问法。** 模板把 `weight * 100` 显示成百分比，`score` 直接显示 `/100`。如果后端把 weight 传成 20（表示 20%）、score 传成 0.8（表示 80%），界面会怎样？应该怎么防？

**口述答案。** weight 传 20 会显示“权重 2000%”；score 传 0.8 会显示 0.8/100、进度条几乎为空、颜色变红。UI 不会报错，但完全失真。应在前后端共享类型/常量，或在组件入口做归一化与范围校验；当前只靠类型 `number`，没有运行时约束。

**展开推导。**

1. 后端 `DimensionScore.weight` 的语义在 `api/resume.ts` 只标了 `number`，没有注释单位；按当前模板推断是 0–1。
2. `(weight * 100).toFixed(0)` 对 0.2 得 20，对 20 得 2000。
3. `el-progress` 对超过 100 的 percentage 会截断显示，但文案仍失真；对 0.8 显示不足 1%。
4. `progressColor` 用原始 score 比较，0.8 < 60 → 红色，与“80 分”预期相反。
5. 防御：组件内 `const normalizedScore = computed(() => score <= 1 ? score * 100 : score)`，weight 同理；或后端明确单位并在 OpenAPI/类型里写清。

**递进追问。**

**追问 1 · 为什么分数文本不也做 `toFixed(1)`？** 当前直接插值，整数显示整数、小数原样；如果需要统一一位小数，应在模板或 computed 处理。
**追问 2 · `el-progress` 的 `:percentage` 能接受小数吗？** 可以，内部按数值渲染；但显示文本被 `:show-text="false"` 关掉，只有外部文案。

**常见误答。** “TypeScript 的 `number` 能保证单位正确。” 不能，类型只保证是数字，不保证量纲。
