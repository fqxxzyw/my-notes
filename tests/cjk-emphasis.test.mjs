import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { EditorState } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { markdownEditorLanguage } from '../docs/.vitepress/theme/editorHighlight.js'
import { matchCjkQuotedEmphasis } from '../docs/.vitepress/theme/cjkQuotedEmphasis.js'

const bundle = await build({ entryPoints: ['docs/.vitepress/theme/liveMarkdown.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { markdownBlocks } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)

function editorNodes(source, name) {
  const state = EditorState.create({ doc: source, extensions: [markdownEditorLanguage] })
  const found = []
  syntaxTree(state).iterate({ enter(node) { if (node.name === name) found.push(source.slice(node.from, node.to)) } })
  return found
}

test('CJK punctuation-adjacent quotes render consistently in reading and live editing', () => {
  const source = '> 把**"什么代码放在哪里、资源放在哪里、接口在哪里"**一次性理清楚。'
  const [block] = markdownBlocks(source)
  assert.equal(block.source, source)
  assert.match(block.html, /把<strong>&quot;什么代码放在哪里、资源放在哪里、接口在哪里&quot;<\/strong>一次性/)
  assert.deepEqual(editorNodes(source, 'StrongEmphasis'), ['**"什么代码放在哪里、资源放在哪里、接口在哪里"**'])
})

test('quoted emphasis works in links, lists, tables and folding blocks with nested inline formats', () => {
  const text = '把**"中文和 *斜体*、`代码`"**整理'
  for (const source of [`- ${text}`, `> [${text}](https://example.com)`, `| 列 |\n| --- |\n| ${text} |`, `<details>\n<summary>答案</summary>\n\n${text}\n</details>`]) {
    const html = markdownBlocks(source).map(block => block.html).join('')
    assert.match(html, /<strong>&quot;中文和 <em>斜体<\/em>、<code>代码<\/code>&quot;<\/strong>/)
    // Table and details are rendered widgets, while native paragraphs/lists
    // also need an equivalent editable syntax tree.
    if (!source.startsWith('|') && !source.startsWith('<details>')) {
      assert.equal(editorNodes(source, 'StrongEmphasis').length, 1)
      assert.equal(editorNodes(source, 'Emphasis').length, 1)
    }
  }
})

test('single emphasis and CJK brackets retain nested contents', () => {
  for (const [source, name] of [['这是*（强调）*文字', 'Emphasis'], ['这是**「重要」**文字', 'StrongEmphasis'], ['这是__《标题》__文字', 'StrongEmphasis'], ['𠀀**"测试"**𠀀', 'StrongEmphasis']]) {
    assert.equal(editorNodes(source, name).length, 1, source)
    const html = markdownBlocks(source)[0].html
    assert.match(html, name === 'Emphasis' ? /<em>/ : /<strong>/, source)
  }
  const nested = '**这是*"斜体"*文字，中文**'
  assert.equal(editorNodes(nested, 'StrongEmphasis').length, 1)
  assert.equal(editorNodes(nested, 'Emphasis').length, 1)
  assert.match(markdownBlocks(nested)[0].html, /<strong>这是<em>&quot;斜体&quot;<\/em>文字，中文<\/strong>/)
  const link = '中文**"[链接](https://example.com)和内容"**结束'
  assert.equal(editorNodes(link, 'Link').length, 1)
  assert.match(markdownBlocks(link)[0].html, /<strong>&quot;<a href="https:\/\/example.com">链接<\/a>和内容&quot;<\/strong>/)
})

test('escaped markers, whitespace, code spans, code blocks, and mathematical stars remain literal', () => {
  for (const source of ['把\\**"内容"**整理', '把** "内容" **整理', '把`**"内容"**`整理', '把 $2 ** 3 ** 4$ 计算', '把\n\n```\n**"代码"**\n```\n\n整理']) {
    assert.equal(editorNodes(source, 'StrongEmphasis').length, 0, source)
    const html = markdownBlocks(source).map(block => block.html).join('')
    assert.doesNotMatch(html, /<strong>/, source)
  }
  assert.equal(matchCjkQuotedEmphasis('value ** "你好" ** value', 6), null)
})
