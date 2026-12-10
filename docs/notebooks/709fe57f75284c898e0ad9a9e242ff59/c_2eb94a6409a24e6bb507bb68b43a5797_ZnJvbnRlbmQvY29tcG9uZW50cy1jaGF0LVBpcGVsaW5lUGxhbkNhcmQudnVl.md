# frontend/src/components/chat/PipelinePlanCard.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/chat/PipelinePlanCard.vue`，共 223 行。它展示“多 Agent 协同”的分步计划：标题、简介、若干步骤卡片，每步带图标、说明、提示和跳转按钮。

唯一使用方是 `UnifiedChatView`：后端 SSE 推 `pipeline_plan` 事件（`backend/api/v1/unified_chat.py` L426–458），前端把 `title/intro/steps` 暂存，流结束后作为一条消息入列并渲染本组件。

前置知识：Vue props、`useRouter`、v-for 索引、Element Plus 图标。本文按静态代码推导，未实测。

## props 与跳转（L58–84）

```ts
defineProps<{
  title: string
  intro: string
  steps: Array<{
    step: number
    agent_type: string
    label: string
    desc: string
    action_label: string
    action_url: string
    tip: string
  }>
}>()

const router = useRouter()

const agentIcon: Record<string, string> = {
  resume: '📄', interview: '🎤', exam: '📝', qa: '🤖',
}
```

- 五个 props 全部必填；`steps` 每项 7 个字段，与后端 `pipeline_plan.steps` 对齐。
- 没有 emits；点击按钮直接 `router.push(step.action_url)`，跳转目标是后端下发的字符串。
- `agentIcon` 是普通常量，未知 `agent_type` 回退 `'🤖'`（模板 L24）。
- `useRouter()` 在 setup 中取一次，模板和事件都能用。

## 模板结构（L1–56）

```vue
<!-- L14-53 -->
<div v-for="(step, index) in steps" :key="step.step" class="step-wrapper">
  <div class="step-card">
    <div class="step-left">
      <div class="step-badge" :class="`step-badge--${step.agent_type}`">
        {{ agentIcon[step.agent_type] ?? '🤖' }}
      </div>
      <div class="step-info">
        <div class="step-label">
          <span class="step-num">Step {{ step.step }}</span>
          <span class="step-name">{{ step.label }}</span>
        </div>
        <div class="step-desc">{{ step.desc }}</div>
        <div class="step-tip"><el-icon><InfoFilled /></el-icon>{{ step.tip }}</div>
      </div>
    </div>
    <el-button type="primary" :plain="step.step > 1" size="small"
               @click="router.push(step.action_url)">
      {{ step.action_label }} →
    </el-button>
  </div>
  <div v-if="index < steps.length - 1" class="step-arrow">
    <el-icon><ArrowDown /></el-icon>
  </div>
</div>
```

视觉层次：

- 外层黄色渐变卡片 + “多 Agent 协同”标签；
- 每个步骤白底卡片，左侧徽标颜色由 `step-badge--<agent_type>` 决定（resume 蓝、interview 粉、exam 绿、qa 浅蓝）；
- `Step N` 序号来自后端 `step` 字段，不是数组索引；
- 除第一步外按钮用 `plain` 描边，第一步实心，强调“从第一步开始”；
- 最后一步不画向下箭头。

**排序假设。** 模板按 `steps` 数组顺序渲染，没有 `sort`；后端当前按 1、2 顺序返回（unified_chat.py L432–457）。若后端乱序，UI 也会乱序；`Step N` 只是标签，不会自动纠正。

## 数据来源与契约

后端固定计划：

```python
# backend/api/v1/unified_chat.py L426-457（节选）
{
  "type": "pipeline_plan",
  "title": "求职全链路",
  "intro": "...",
  "steps": [
    {"step": 1, "agent_type": "resume", "label": "简历审查",
     "action_label": "开始简历审查", "action_url": "/resume", ...},
    {"step": 2, "agent_type": "interview", "label": "模拟面试",
     "action_label": "开始模拟面试", "action_url": "/interview", ...},
  ],
}
```

前端 `UnifiedChatView` 在流结束时把 `steps` 原样存进消息，渲染本组件。按钮跳转即进入对应的独立功能页，不会自动把“已完成简历审查”传给面试页；后端 `intro` 的“建议按顺序完成”只是文案，流程串联靠用户自己操作。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级消息带有 `pipelinePlan`，组件收到 `title/intro/steps`；`steps` 至少一项才会看到内容（空数组时只剩标题和简介）。

**条件命中 / 参数来源。**

- 渲染每个步骤：`step` 来自后端，`agent_type` 决定徽标 class 和图标，`label/desc/tip` 直接插值。
- 点击按钮：`action_url` 由后端提供，直接 `router.push`；当前值是 `/resume`、`/interview`。
- `step.step > 1` → 描边按钮；`index < steps.length - 1` → 显示向下箭头。

**执行后 UI/请求/异常。** 组件本身不发请求；点击按钮触发路由跳转，目标页自行加载数据。若 `action_url` 不存在，会落到通配路由重定向 `/dashboard`（`router/index.ts` L88–90）；若 `agent_type` 未知，图标回退机器人、徽标颜色用默认。

## 面试题

### 题 1 · 为什么步骤和跳转地址由后端 SSE 下发，而不是前端写死？

**面试官问法。** 这个计划当前固定是“简历审查 → 模拟面试”，前端完全可以写死。为什么让后端通过 `pipeline_plan` 事件发？这样做有什么风险？

**口述答案。** 让后端决定计划，前端只负责渲染，产品调整步骤、文案、顺序、跳转路径时不用发版；也让“路由决策”和“执行计划”在同一处产生，保持一致。风险是前端把后端字符串直接 `router.push`，需要信任后端；如果路径可被用户影响，可能跳到非预期页面。

**展开推导。**

1. 统一入口的 `_llm_route` 判定 `multi_agent` 后，后端组装 `pipeline_plan`（unified_chat.py L425–458）。
2. 前端 `UnifiedChatView` 只做字段映射，不知道业务步骤；新增 Agent 只需后端加一步。
3. `action_url` 直接进 `router.push`；当前是常量路径，风险低。若未来由 LLM 生成 URL，应加白名单校验。
4. `steps` 的 `step` 字段用于展示序号，前端不重排；后端要保证顺序和序号一致。
5. 代价：前端类型必须与后端字段同步，缺字段会渲染空文案；没有运行时 schema 校验。

**递进追问。**

**追问 1 · 如果后端多发一步未知 Agent 会怎样？** 图标回退 `'🤖'`，徽标用默认背景，按钮仍可跳转；不会崩，但视觉不一致。
**追问 2 · 为什么卡片不放进 `ChatBubble`？** 计划是多步骤结构化内容，气泡的 72% 宽度和圆角不适合；`UnifiedChatView` 对 `pipelinePlan` 消息跳过气泡，直接渲染整宽卡片。

**常见误答。** “前端写死更安全。” 写死会失去后端动态编排能力，且入口与计划容易漂移；安全应靠后端白名单，而不是前端硬编码。

### 题 2 · `v-for` 的 key 用 `step.step` 而不是索引，有什么区别？步骤顺序会变吗？

**面试官问法。** 这里 `:key="step.step"`，箭头判断却用 `index`。如果后端返回的顺序是 2、1，界面会怎样？key 用序号有什么前提？

**口述答案。** key 用业务序号能让 Vue 在列表重排时复用正确的节点；但当前模板按数组顺序渲染，不会自动按 `step` 排序，所以后端给 2、1 就显示 2 在前。key 用 `step.step` 的前提是它唯一且稳定；如果重复，Vue 会警告并可能复用错节点。

**展开推导。**

1. `v-for="(step, index) in steps"` 的 `index` 是数组位置，不是业务序号。
2. `:key="step.step"` 让 diff 按业务 id 匹配；但渲染顺序仍由数组决定。
3. 箭头条件用 `index`，因为“是否最后一项”是位置语义，不是业务序号。
4. 若 `step` 重复（后端 bug），key 冲突；若步骤动态插入，业务 key 能保留已有节点状态。
5. 需要排序时应 `computed(() => [...steps].sort((a,b)=>a.step-b.step))`，而不是依赖后端。

**递进追问。**

**追问 1 · 为什么第一步按钮实心、后续描边？** `:plain="step.step > 1"` 用业务序号判断，视觉上引导用户从第一步开始；如果顺序乱，视觉强调也会跟着乱。
**追问 2 · `agentIcon` 为什么不用组件而用 emoji？** 轻量、无需额外图标资源；代价是风格依赖系统字体，跨平台观感可能不同。

**常见误答。** “key 用 index 和用 step 完全一样。” 列表重排/插入时，index key 会导致节点复用错位；业务 key 更稳。
