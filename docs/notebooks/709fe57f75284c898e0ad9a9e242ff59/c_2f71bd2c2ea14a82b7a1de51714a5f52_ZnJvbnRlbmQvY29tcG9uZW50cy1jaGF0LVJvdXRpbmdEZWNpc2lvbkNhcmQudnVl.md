# frontend/src/components/chat/RoutingDecisionCard.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/chat/RoutingDecisionCard.vue`，共 116 行。它把统一入口的“路由决策”可视化：识别到的 Agent、置信度、判断依据、执行模式。

使用方是 `UnifiedChatView`：

- 历史消息带 `routingDecision` 时渲染在气泡上方（L27–34）；
- 流式收到 `routing_decision` 事件时立刻渲染在流式气泡上方（L64–71）。

前置知识：Vue props、`computed`、Element Plus 标签颜色。本文按静态代码推导，未实测路由效果。

## props（L33–39）

```ts
const props = defineProps<{
  agentType: string
  agentDisplay: string
  confidence: number
  reason: string
  executionMode: string
}>()
```

父组件传的是 kebab-case：

```vue
<!-- UnifiedChatView L27-34 -->
<RoutingDecisionCard
  :agent-type="msg.routingDecision.agent_type"
  :agent-display="msg.routingDecision.agent_display"
  :confidence="msg.routingDecision.confidence"
  :reason="msg.routingDecision.reason"
  :execution-mode="msg.routingDecision.execution_mode"
/>
```

字段与后端 `routing_decision` 事件一一对应（`backend/api/v1/unified_chat.py` L376–386）：

| 后端字段 | 前端 prop | 含义 |
|---|---|---|
| `agent_type` | `agentType` | `qa/exam/resume/interview/...` |
| `agent_display` | `agentDisplay` | 中文名 |
| `confidence` | `confidence` | 0–1 小数 |
| `reason` | `reason` | 判断依据 |
| `execution_mode` | `executionMode` | `single/pipeline/clarify` |

没有 emits，纯展示。

## 计算属性（L41–65）

```ts
const agentIcon: Record<string, string> = {
  qa: '🤖', exam: '📝', resume: '📄', interview: '🎤',
}

const agentTagType = computed(() => {
  const map: Record<string, string> = {
    qa: 'success', exam: 'warning', resume: 'info', interview: 'danger',
  }
  return map[props.agentType] ?? 'info'
})

const confidenceTagType = computed(() => {
  if (props.confidence >= 0.85) return 'success'
  if (props.confidence >= 0.65) return 'warning'
  return 'danger'
})

const modeDisplay = computed(() => {
  const map: Record<string, string> = {
    single: '单 Agent 直达',
    pipeline: '多 Agent 协同',
    clarify: '需要澄清',
  }
  return map[props.executionMode] ?? props.executionMode
})
```

- `agentTagType`：不同 Agent 用不同颜色；未知类型回退 `info`。
- `confidenceTagType`：>=0.85 绿、>=0.65 黄、其余红。0.85 与后端路由的置信度阈值相呼应，但**这里只决定颜色，不改变路由结果**。
- `modeDisplay`：把英文枚举翻成中文；未知值原样显示。

模板：

```vue
<!-- L2-26 -->
<div class="routing-card">
  <div class="routing-header">
    <el-icon><Connection /></el-icon>
    <span>路由决策</span>
    <el-tag :type="confidenceTagType">{{ Math.round(confidence * 100) }}% 置信度</el-tag>
  </div>
  <div class="routing-body">
    <div><span class="label">识别意图</span>
      <el-tag :type="agentTagType">{{ agentIcon[agentType] }} {{ agentDisplay }}</el-tag></div>
    <div><span class="label">判断依据</span><span>{{ reason }}</span></div>
    <div><span class="label">执行模式</span><span>{{ modeDisplay }}</span></div>
  </div>
</div>
```

`Math.round(confidence * 100)` 把 0.856 显示成 86%；置信度为 `undefined` 时 `Math.round(NaN)` 会渲染 `NaN%`（后端字段缺失的防御不足，按代码推导）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级传入五个路由字段；组件不请求、不写 store。

**条件命中 / 参数来源。**

- `confidence >= 0.85` → 绿色标签；`>= 0.65` → 黄色；否则红色。
- `agentType` 在 map 中 → 对应颜色 + 图标；未知 → `info` + 机器人图标。
- `executionMode` 为 `single/pipeline/clarify` → 中文文案；未知 → 原值。
- 卡片显示位置由父级决定：历史消息在气泡上方，流式时在流式气泡上方。

**执行后 UI/请求/异常。** 纯展示。`reason` 和 `agentDisplay` 是后端字符串，文本插值安全；若后端返回很长的 reason，卡片会撑高（没有截断样式）。

## 面试题

### 题 1 · 置信度 0.85/0.65 的阈值是路由逻辑还是展示逻辑？

**面试官问法。** `confidenceTagType` 用 0.85 和 0.65 分三档颜色。这个阈值会改变后端路由吗？如果后端把 0.7 判给 QA，前端显示黄色，谁对？

**口述答案。** 前端阈值只决定标签颜色，不参与路由；后端已经完成路由并下发 `agent_type/execution_mode`。0.7 显示黄色只是提示“置信度中等”，最终仍按后端结果走，前端没有否决权。

**展开推导。**

1. 后端 `_llm_route` 产出 `confidence/label/execution_mode`，并先推 `routing_decision` 再分发（unified_chat.py L373–390）。
2. 前端收到事件后只映射字段，`agentTagType/confidenceTagType/modeDisplay` 都是 `computed` 展示值。
3. 0.85/0.65 与后端可能的“高/中/低”分档一致，但即使不一致也只是颜色差异。
4. `Math.round` 会让 0.845 显示 85%（绿色边界附近显示与阈值判断不完全一致：颜色按原始值，文字按四舍五入）。
5. 若要前端参与决策，需要把阈值和规则放到共享配置，并让后端返回明确的 level，避免双份魔法数。

**递进追问。**

**追问 1 · 为什么 `agentTagType` 不用和置信度一样的颜色？** 两个维度：Agent 类型用固定色便于识别，置信度用红黄绿表达风险；共用会混淆语义。
**追问 2 · `confidence` 缺失会怎样？** `Math.round(undefined * 100)` 是 `NaN`，标签显示“NaN%”；类型声明不提供运行时兜底。

**常见误答。** “前端颜色变了就说明路由不确定，会重新路由。” 不会，路由已经完成。

### 题 2 · 为什么路由卡片要展示给用户？会不会泄露内部实现？

**面试官问法。** 普通聊天产品不会告诉用户“我用了哪个 Agent、置信度多少”。这里为什么展示？`reason` 是后端 LLM 生成的，直接展示有风险吗？

**口述答案。** 这是教学/演示型产品，展示路由决策能让用户理解“统一入口如何分发”，也便于调试和建立信任。`reason` 是给用户看的解释，不是内部思维链；但如果后端把完整 prompt 或敏感判断写进 reason，就会有泄露风险，应由后端控制文案。

**展开推导。**

1. 产品定位是 EduAgent 教学辅助，透明路由是卖点之一。
2. `reason` 由后端路由结果提供，前端只插值；展示范围由后端决定。
3. 置信度低时红色标签能提前告诉用户“可能识别错”，引导更具体描述。
4. 风险：暴露内部 Agent 名称/策略，可能被探测；若 reason 含 prompt 片段或模型内部信息，不适合直接展示。
5. 更稳妥的是后端返回“用户可读的解释”字段，与内部调试字段分离。

**递进追问。**

**追问 1 · 为什么流式时卡片立刻显示，而 guidance/pipeline 要等流结束？** 路由决策是第一个事件，立即给用户反馈；guidance/pipeline 是最终结果，等流关闭再固化为消息，避免半成品。
**追问 2 · 历史消息里的路由卡片会重复请求吗？** 不会，`routingDecision` 已存在消息对象里，重新渲染只读数据。

**常见误答。** “reason 就是模型的 chain-of-thought。” 不一定是；当前是后端路由结果里的解释字段，展示的是结论说明。
