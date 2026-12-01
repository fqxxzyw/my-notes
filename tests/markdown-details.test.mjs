import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/liveMarkdown.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { markdownBlocks } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

test('folded answers form complete independent blocks with rendered Markdown', () => {
  const source = '# 练习\n\n<details>\n<summary>查看 **答案**</summary>\n\n答案 **加粗**，还有 `代码`。\n\n- 第一项\n- 第二项\n\n</details>\n\n<details open>\n<summary>另一个答案</summary>\n第二段\n</details>\n'
  const blocks = markdownBlocks(source)
  const details = blocks.filter(block => block.type === 'paper_details_open')
  assert.equal(details.length, 2)
  assert.ok(details.every(block => source.slice(block.from, block.to) === block.source))
  assert.match(details[0].html, /<summary>查看 <strong>答案<\/strong><\/summary>/)
  assert.match(details[0].html, /答案 <strong>加粗<\/strong>，还有 <code>代码<\/code>/)
  assert.match(details[0].html, /<li>第一项<\/li>/)
  assert.match(details[1].html, /<details class="paper-details" open>/)
  assert.match(details[1].html, /<summary>另一个答案<\/summary>/)
  assert.ok(details.every(block => block.source.endsWith('</details>')))
})

test('folding handles nested blocks and closing-tag examples in fenced code', () => {
  const source = '<details><summary>外层</summary>\n\n```html\n</details>\n```\n\n<details>\n<summary>内层</summary>\n\n**内文**\n</details>\n\n外层尾部\n</details>\n'
  const [block] = markdownBlocks(source)
  assert.equal(block.type, 'paper_details_open')
  assert.equal(block.source, source.trimEnd())
  assert.equal((block.html.match(/<details class="paper-details"/g) || []).length, 2)
  assert.match(block.html, /&lt;\/details&gt;/)
  assert.match(block.html, /<strong>内文<\/strong>/)
  assert.match(block.html, /外层尾部/)
})

test('unsafe and incomplete HTML stays inert and never swallows following text', () => {
  for (const source of [
    '<details onclick="alert(1)">\n<summary>标题</summary>\n内容\n</details>',
    '<details>\n<summary>标题</summary>\n内容\n\n后面的段落'
  ]) {
    const blocks = markdownBlocks(source)
    assert.ok(blocks.every(block => block.type !== 'paper_details_open'))
    const html = blocks.map(block => block.html).join('')
    assert.doesNotMatch(html, /<details\b/i)
    assert.doesNotMatch(html, /<summary\b/i)
    assert.match(html, /内容/)
  }
  const [safe] = markdownBlocks('<details>\n<summary>标题</summary>\n\n<script>alert(1)</script>\n\n</details>')
  assert.doesNotMatch(safe.html, /<script>/i)
  assert.match(safe.html, /&lt;script&gt;/)
  const [summary] = markdownBlocks('<details open="open"><summary>标题 <img src=x onerror=alert(1)></summary>\n\n内容\n</details>')
  assert.match(summary.html, /<details class="paper-details" open>/)
  assert.doesNotMatch(summary.html, /<img[^>]+onerror/i)
  assert.match(summary.html, /<img src="x" alt="">/)
})

test('a folding block interrupts preceding prose without requiring blank lines', () => {
  const source = '题目\n<details>\n<summary>答案</summary>\n**正文**\n</details>\n下一题'
  const blocks = markdownBlocks(source)
  assert.deepEqual(blocks.map(block => block.type), ['paragraph_open', 'paper_details_open', 'paragraph_open'])
  assert.match(blocks[1].html, /<strong>正文<\/strong>/)
  assert.equal(blocks[2].source, '下一题')
})
