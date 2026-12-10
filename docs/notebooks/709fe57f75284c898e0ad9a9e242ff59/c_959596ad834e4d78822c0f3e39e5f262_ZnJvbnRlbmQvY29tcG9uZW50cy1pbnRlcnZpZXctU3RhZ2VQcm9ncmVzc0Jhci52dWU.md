# frontend/src/components/interview/StageProgressBar.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/interview/StageProgressBar.vue`，共 97 行。它把模拟面试的五个阶段画成横向步骤条：热身 → 技术基础 → 项目深挖 → 总结 → 完成。

唯一使用方是 `InterviewChatView`：`<StageProgressBar :current="currentStage" />`，`currentStage` 初值 `warmup`，收到 SSE `done.current_stage` 后更新，挂载时若拿到报告则设为 `finished`。

前置知识：Vue `computed`、`indexOf`、动态 class、Element Plus 图标。本文按静态代码推导，未实测。

## 阶段配置（L27–39）

```ts
const stages = [
  { key: 'warmup', label: '热身' },
  { key: 'tech_base', label: '技术基础' },
  { key: 'project', label: '项目深挖' },
  { key: 'closing', label: '总结' },
  { key: 'finished', label: '完成' },
]

const stageOrder = stages.map(s => s.key)

const props = defineProps<{ current: string }>()

const currentIndex = computed(() => stageOrder.indexOf(props.current))
```

- 阶段顺序是前端硬编码，必须与后端 `InterviewStage` 枚举的值保持一致；后端当前有 `warmup/tech_base/project/closing/finished`（按后端面试图枚举推导）。
- `current` 是字符串，不是索引；父级只传阶段 key。
- `currentIndex` 是 `indexOf`，未知值返回 `-1`。
- 没有 emits：进度条不响应点击，用户不能跳阶段。

## 渲染与 class 计算（L1–21）

```vue
<div v-for="(stage, i) in stages" :key="stage.key" class="stage-item"
     :class="{
       done: stageOrder.indexOf(stage.key) < currentIndex,
       active: stage.key === current,
       pending: stageOrder.indexOf(stage.key) > currentIndex,
     }">
  <div class="stage-dot">
    <el-icon v-if="stageOrder.indexOf(stage.key) < currentIndex"><Check /></el-icon>
    <span v-else>{{ i + 1 }}</span>
  </div>
  <div class="stage-label">{{ stage.label }}</div>
  <div v-if="i < stages.length - 1" class="stage-line" />
</div>
```

三种状态：

| 条件 | class | 圆点 | 文案颜色 |
|---|---|---|---|
| 索引 < `currentIndex` | `done` | 对勾，绿底 | 绿 |
| key === `current` | `active` | 序号，蓝底 | 蓝加粗 |
| 索引 > `currentIndex` | `pending` | 序号，灰边 | 灰 |

连线：每个阶段（除最后一个）有一条绝对定位的横线，位于圆点右侧；`done` 阶段的线变绿，`active` 阶段的线保持灰色，所以视觉上“已完成到当前”的连线是绿的，当前到下一阶段仍是灰的。

## 样式（L42–97）

- `.stage-bar` 横向 flex，每个 `.stage-item` `flex:1` 等宽。
- `.stage-dot` 28px 圆，`z-index:1` 压在连线之上。
- `.stage-line` `top:14px; left:50%; width:100%`，从当前圆点中心延伸到下一项。
- `done` 绿、`active` 蓝，颜色与 Element Plus 成功/主色一致。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级传入 `current`（通常 `warmup`）；组件不请求数据。

**条件命中 / 参数来源。**

- `current='warmup'`：索引 0，第一项 active，其余 pending，无 done。
- `current='project'`：索引 2，前两项 done，第三项 active，后两项 pending。
- `current='finished'`：索引 4，前四项 done，最后一项 active（不是 done）。
- `current` 为未知值（如后端新增 `coding` 未同步）：索引 -1，所有项 `index > -1` → 全部 pending，没有 active，圆点全是序号。

**执行后 UI/请求/异常。** 纯展示；阶段变化由父级 `currentStage` 驱动。没有加载态、没有错误分支。

## 面试题

### 题 1 · `current` 传入未知阶段时会发生什么？如何防御？

**面试官问法。** 如果后端新增一个阶段值，前端 `stages` 没同步，`indexOf` 返回 -1。界面会显示什么？会不会报错？你会怎么改？

**口述答案。** 不会报错，但所有阶段都会落进 `pending`（因为索引都大于 -1），没有 active 项，用户看不出进行到哪。防御方式：`currentIndex` 做 `Math.max(0, indexOf(...))` 兜底到第一阶段，或从未知值回退到 `warmup`；更好的做法是阶段列表由后端下发或共享枚举，避免前端硬编码。

**展开推导。**

1. `stageOrder.indexOf('coding')` 返回 `-1`。
2. `done` 条件 `0 < -1` 为假；`active` 条件 `key === 'coding'` 全为假；`pending` 条件 `0 > -1` 为真。
3. 结果：五个圆点都是灰色序号，无高亮，进度条“卡住”。
4. 兜底：`const idx = stageOrder.indexOf(props.current); return idx === -1 ? 0 : idx`，至少显示第一项 active。
5. 根治：把阶段定义放在共享常量/接口，前后端同源；或后端返回 `stage_index/stage_total`，前端只渲染。

**递进追问。**

**追问 1 · 为什么 `finished` 是 active 而不是 done？** 当前阶段本身用 active 表示；`finished` 是最后一阶段，前面四个 done，最后 active，语义是“当前处于完成态”。若希望全部打勾，需要单独判断。
**追问 2 · 模板里重复 `stageOrder.indexOf` 有性能问题吗？** 五次循环、每次几次 `indexOf`，规模固定为 5，可忽略；可预处理成带索引的数组。

**常见误答。** “未知阶段会渲染成第一项。” 不会，`indexOf` 返回 -1 不会自动归零。

### 题 2 · 为什么进度条不接收点击事件，也不做成路由？

**面试官问法。** 很多步骤条允许点回上一步。这里没有 emits、没有点击处理，是遗漏还是设计？面试流程允许用户跳阶段吗？

**口述答案。** 是设计。面试阶段由后端 LangGraph 的 `current_stage` 决定，用户只能通过回答推进；前端进度条是只读展示，不能跳阶段，否则会破坏后端的评分和上下文。要做“回看”也只能展示历史，不应改变图状态。

**展开推导。**

1. 后端 `done.current_stage` 是图状态，阶段推进由 `check_stage` 等节点控制。
2. 前端没有修改阶段的 API；即使点击也只能改本地显示，下一轮会被后端覆盖，造成不一致。
3. 面试是线性流程，跳阶段会让评分维度缺失。
4. 因此组件只接收 `current`，不定义 emits；交互入口只有输入框和“结束面试”。
5. 若未来支持重答，应由后端提供“回到某阶段”的显式 API，并处理已产生评分。

**递进追问。**

**追问 1 · 阶段条为什么不显示百分比？** 阶段是离散枚举，不是连续进度；用步骤条更准确。
**追问 2 · `finished` 时聊天输入为什么禁用？** `InterviewChatView` 用 `isFinished` 同时控制输入和报告分支，避免结束后继续发消息。

**常见误答。** “加个 click 改 current 就能跳阶段。” 只能改 UI，后端状态不会变，下一轮回答仍按旧阶段处理。
