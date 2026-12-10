# frontend/src/components/chat/MarkdownRenderer.vue 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/frontend/src/components/chat/MarkdownRenderer.vue`，共 53 行。它把后端返回的 Markdown 字符串渲染成 HTML，并对代码块做 highlight.js 语法高亮。

使用方：`QAChatView`、`UnifiedChatView`、`InterviewChatView` 的气泡正文。流式场景下 `content` 每个 token 变化一次，本组件的 `computed` 就重算并重新 `v-html`。

前置知识：markdown-it 配置、highlight.js、Vue `computed`、`v-html` 与 XSS。本文按静态代码推导，未实测长回答性能。

## 渲染流程（L1–31）

```vue
<!-- L1-3 -->
<template>
  <div class="md-content" v-html="rendered" />
</template>
```

```ts
// L6-31
import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js'

const props = defineProps<{ content: string }>()

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  highlight(str, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return '<pre class="hljs"><code>' +
          hljs.highlight(str, { language: lang, ignoreIllegals: true }).value +
          '</code></pre>'
      } catch { /* ignore */ }
    }
    return '<pre class="hljs"><code>' + md.utils.escapeHtml(str) + '</code></pre>'
  },
})

const rendered = computed(() => md.render(props.content))
```

关键配置：

| 选项 | 值 | 作用 |
|---|---|---|
| `html` | `false` | 不把正文里的原始 HTML 当标签，降低 XSS 面 |
| `linkify` | `true` | 自动把裸 URL 变成链接 |
| `typographer` | `true` | 引号、破折号等排版替换 |
| `highlight` | 自定义函数 | 代码块交给 hljs；无语言/异常时转义输出 |

`highlight` 的兜底分支先 `escapeHtml(str)` 再包 `<pre><code>`，保证代码内容里的 `<script>` 不会变成标签。hljs 的 `highlight()` 返回值本身也是转义后的 HTML。

`rendered` 是 `computed`，依赖 `props.content`；token 累加时每次变化都会重新 `md.render` 整个字符串。

## 样式（L33–53）

```css
.md-content :deep(p) { margin: 0 0 8px; }
.md-content :deep(pre.hljs) { border-radius: 6px; padding: 12px; overflow-x: auto; }
.md-content :deep(code:not(pre code)) { background: #f5f5f5; ... }
.md-content :deep(ul), .md-content :deep(ol) { padding-left: 20px; }
```

`v-html` 生成的 DOM 不带 scoped 属性，所以必须用 `:deep()` 才能命中；最后一段 `p:last-child` 去掉多余下边距。代码高亮配色来自全局引入的 `highlight.js/styles/github.css`（`main.ts` L6）。

## 执行前状态 → 条件命中/参数来源 → 执行后 UI/请求/异常

**执行前。** 父级传入 `content` 字符串（可能为空、可能是流式半截 Markdown）。

**条件命中 / 参数来源。**

- `content` 变化 → `computed` 重算 → `md.render` → `v-html` 替换容器内容。
- 代码块带语言且 hljs 支持 → 高亮输出；语言未知或高亮抛错 → 转义后的纯代码块。
- 裸 URL → `linkify` 生成 `<a>`；markdown-it 默认的 `validateLink` 会拒绝 `javascript:` 等危险协议。
- 原始 HTML 标签 → `html:false` 时被当作文本转义，不会执行。

**执行后 UI/请求/异常。** 纯前端渲染，无请求。异常被 `highlight` 内的 try/catch 吞掉并降级；`md.render` 本身对畸形 Markdown 通常不抛错。流式期间每次 token 都整体重建 DOM，长回答时可能出现闪烁/滚动跳动，按代码推导属于性能与体验风险。

## 面试题

### 题 1 · `v-html` 不怕 XSS 吗？`html:false` 能保证安全吗？

**面试官问法。** 组件最终用 `v-html` 插入 HTML，这是 XSS 的典型入口。`html:false` 做了什么？链接、代码高亮、typographer 会不会引入新的注入点？

**口述答案。** `html:false` 让 markdown-it 把正文里的原始 HTML 当普通文本转义，不允许用户直接注入标签；代码块由 hljs 转义或本地 escapeHtml，链接走 markdown-it 默认的协议白名单。它显著降低风险，但不是“绝对安全”：仍要保证没有其他路径把未转义 HTML 拼进 Markdown 输出，也不要把 `html` 改成 true。

**展开推导。**

1. markdown-it 的 `html:false` 是核心防线：`<img onerror=...>` 会显示为文本。
2. `highlight` 两条分支都做了转义：hljs 输出转义后的 span；兜底用 `md.utils.escapeHtml`。
3. `linkify` 生成 `<a href>`，markdown-it 的 `validateLink` 默认拦截 `javascript:`、`vbscript:`、`data:`（部分）等协议。
4. `typographer` 只替换引号/符号，不产生可执行属性。
5. 真正的风险在“信任边界”：如果后端把用户输入直接拼成 Markdown 的 HTML 块，而前端开了 `html:true`，就会执行；当前配置没有开。

**递进追问。**

**追问 1 · 为什么不用 DOMPurify 再洗一遍？** 可以，尤其 `html:true` 或需要允许部分标签时；当前 `html:false` 下收益有限，但作为纵深防御仍合理。
**追问 2 · 链接点击会跳出 SPA 吗？** 普通 `<a href>` 会整页跳转；若要站内路由或新窗口，需要自定义 `link_open` renderer 加 `target="_blank" rel="noopener"`。

**常见误答。** “用了 `v-html` 就一定有 XSS。” 风险取决于插入内容是否可信/已转义；这里是 markdown-it 生成的受控 HTML。

### 题 2 · 流式输出时每个 token 都整篇重渲染，有什么性能问题？

**面试官问法。** `rendered` 依赖 `content`，流式时每个 token 都变。这样做的复杂度是多少？长回答会卡吗？组件实例里的 `md` 是单例吗？

**口述答案。** 每个 token 都 `md.render` 整段文本，复杂度是 O(n) 每次，累计 O(n²)；同时 `v-html` 替换整棵 DOM，浏览器要重新解析和布局，长回答可能卡顿、代码块高亮重复计算。`md` 在 `setup` 里创建，是每个组件实例一份，不是模块级单例；历史消息多时每气泡一份。

**展开推导。**

1. `streamingText += chunk` → 父组件重渲染 → 子组件 prop 变化 → `computed` 失效重算。
2. 假设最终 n 个字符，第 k 个 token 渲染长度约 k，总工作量约 n²/2。
3. `v-html` 每次替换整个容器，滚动位置和代码块高亮都重来；代码块在未闭合时还会反复解析。
4. `const md = new MarkdownIt(...)` 在 `<script setup>` 顶层，每个实例执行一次；多个气泡就有多个 parser 实例（配置相同）。
5. 优化方向：流式期间用纯文本/轻量渲染，结束后再 Markdown；或对 Markdown 分块缓存；把 `md` 提到模块级复用；节流渲染（如每 50ms 一次）。

**递进追问。**

**追问 1 · 把 `md` 移到模块顶层有什么影响？** 所有实例共享一个 parser，减少初始化开销；markdown-it 实例本身无状态（render 不修改配置），可安全复用。
**追问 2 · `computed` 会缓存吗？** 会，但 `content` 每个 token 都变，缓存命中不了；缓存只在内容不变时有效。

**常见误答。** “Vue 的虚拟 DOM 会只更新变化的字符。” `v-html` 是整体设置 innerHTML，不参与细粒度 diff。
