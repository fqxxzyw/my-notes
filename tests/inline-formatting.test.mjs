import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { history, isolateHistory, undo } from '@codemirror/commands'
import { markdownEditorLanguage } from '../docs/.vitepress/theme/editorHighlight.js'
import { toggleInlineFormat } from '../docs/.vitepress/theme/inlineFormatting.js'

function apply(source, start, end, kind) {
  const change = toggleInlineFormat(source, start, end, kind)
  assert.ok(change, 'format operation must be available')
  return { source: source.slice(0, change.from) + change.text + source.slice(change.to), start: change.selectionStart, end: change.selectionEnd }
}
function tree(source) {
  return syntaxTree(EditorState.create({ doc: source, extensions: [markdownEditorLanguage] })).toString()
}

test('bold toggles without accumulating markers and preserves whitespace', () => {
  const input = '在这里  实时天气: location 必选  后面'
  const first = apply(input, 3, input.length - 2, 'bold')
  assert.match(first.source, /\*\*实时天气: location 必选\*\*/)
  assert.match(tree(first.source), /StrongEmphasis/)
  assert.equal(first.source.slice(first.start, first.end), '实时天气: location 必选')
  const second = apply(first.source, first.start, first.end, 'bold')
  assert.equal(second.source, input)
  const third = apply(second.source, second.start, second.end, 'bold')
  assert.equal(third.source, first.source)
})

test('accepts fully selected delimiters and underscores, preserving nested styles', () => {
  assert.equal(apply('__测试__', 0, 6, 'bold').source, '测试')
  assert.equal(apply(' **测试** ', 0, 8, 'bold').source, ' 测试 ')
  assert.equal(apply('***文本***', 3, 5, 'bold').source, '*文本*')
  assert.equal(apply('***文本***', 3, 5, 'italic').source, '**文本**')
  assert.equal(apply('~~测试~~', 2, 4, 'strike').source, '测试')
  assert.equal(apply('`测试`', 1, 3, 'inline-code').source, '测试')
})

test('partially unbolding plain text retains formatting on either side', () => {
  const source = '**one two three**'
  const result = apply(source, 6, 9, 'bold')
  assert.equal(result.source, '**one** two **three**')
  assert.equal(result.source.slice(result.start, result.end), 'two')
  const nested = '**one *two* three**'
  const first = apply(nested, 2, 5, 'bold')
  assert.equal(first.source, 'one ***two* three**')
  assert.match(tree(first.source), /StrongEmphasis\(EmphasisMark,Emphasis/)
  const inner = apply(nested, 7, 10, 'bold')
  assert.equal(inner.source, '**one** *two* **three**')
  assert.equal(inner.source.slice(inner.start, inner.end), 'two')
  // A partial cut through an inner italic span remains protected.
  assert.equal(toggleInlineFormat(nested, 7, 9, 'bold'), null)
})

test('selecting mixed strong and plain text creates one valid strong span', () => {
  const source = '**甲** 和 乙'
  const result = apply(source, 0, source.length, 'bold')
  assert.equal(result.source, '**甲 和 乙**')
  assert.match(tree(result.source), /StrongEmphasis/)
})

test('inline code chooses a safe delimiter for selected backticks', () => {
  const source = '`example`'
  const result = apply(source, 0, source.length, 'inline-code')
  // The exact existing span toggles off.
  assert.equal(result.source, 'example')
  const raw = 'before `a` after'
  const change = apply(raw, 7, raw.length, 'inline-code')
  assert.match(tree(change.source), /InlineCode/)
  assert.equal(change.source.slice(change.start, change.end), '`a` after')
  assert.equal(apply(change.source, change.start, change.end, 'inline-code').source, raw)
})

test('multiline content and empty/whitespace selections never lose bytes', () => {
  const source = '甲\n乙'
  const result = apply(source, 0, source.length, 'bold')
  assert.equal(apply(result.source, result.start, result.end, 'bold').source, source)
  assert.equal(apply('   ', 0, 3, 'bold').source, '   ')
  assert.equal(apply('甲', 1, 1, 'bold').source, '甲**文字**')
})

test('merges partial strong spans safely and protects code blocks', () => {
  const source = '开始 **bold** 结束'
  const partial = apply(source, 0, 7, 'bold')
  assert.equal(partial.source, '**开始 bold** 结束')
  assert.equal(partial.source.slice(partial.start, partial.end), '开始 bo')
  assert.match(tree(partial.source), /StrongEmphasis/)
  const fenced = '```python\n**foo**\n```'
  const start = fenced.indexOf('**foo**')
  assert.equal(toggleInlineFormat(fenced, start, start + 7, 'bold'), null)
  const paragraphs = '第一段\n\n第二段'
  const formatted = apply(paragraphs, 0, paragraphs.length, 'bold')
  assert.equal(formatted.source, '**第一段**\n\n**第二段**')
  assert.equal(apply(formatted.source, formatted.start, formatted.end, 'bold').source, paragraphs)
})

test('formatting across list and quote lines preserves prefixes, links and untouched code', () => {
  const source = '> 一 [链接](https://example.com)\n> 二 `code`\n\n- 三\n- 四'
  const result = apply(source, 0, source.length, 'bold')
  assert.equal(result.source, '> **一 [链接](https://example.com)**\n> **二 `code`**\n\n- **三**\n- **四**')
  assert.match(tree(result.source), /Link\(/)
  assert.match(tree(result.source), /InlineCode\(/)
  assert.equal(apply(result.source, result.start, result.end, 'bold').source, source)
})

test('formatting a nested quote, list and table preserves structure and unselected content', () => {
  const source = '> 引言 **强调**\n> - 列表一 📝\n> - 列表二\n\n| 列 | 值 |\n| --- | --- |\n| 甲 | 乙 |\n\n结尾'
  const formatted = apply(source, 0, source.length, 'bold')
  assert.equal(formatted.source, '> **引言 强调**\n> - **列表一 📝**\n> - **列表二**\n\n| **列** | **值** |\n| --- | --- |\n| **甲** | **乙** |\n\n**结尾**')
  const parsed = tree(formatted.source)
  assert.match(parsed, /Blockquote/)
  assert.match(parsed, /BulletList/)
  assert.match(parsed, /Table/)
})

test('partial link and inline-code syntax never changes URLs, delimiters or unselected text', () => {
  const link = '[链接](https://example.com) 后面'
  assert.equal(toggleInlineFormat(link, 1, 12, 'bold'), null)
  const label = apply(link, 1, 3, 'bold')
  assert.equal(label.source, '[**链接**](https://example.com) 后面')
  const code = '前 `x_y` 后'
  assert.equal(toggleInlineFormat(code, 0, 5, 'bold'), null)
  const all = apply(code, 0, code.length, 'bold')
  assert.equal(all.source, '**前 `x_y` 后**')
})

test('CJK, quotes and emoji in a nested quote can be toggled without damaging neighbours', () => {
  const source = '> 前面 📝 把**"什么代码放在哪里"**一次性理清。'
  const start = source.indexOf('"'), end = source.lastIndexOf('"') + 1
  const result = apply(source, start, end, 'bold')
  assert.equal(result.source, '> 前面 📝 把"什么代码放在哪里"一次性理清。')
  assert.equal(result.source.slice(result.start, result.end), '"什么代码放在哪里"')
})

test('multi-paragraph changes form one undoable edit without affecting surrounding content', () => {
  const source = '保留\n\n第一段\n\n第二段\n\n末尾'
  const start = source.indexOf('第一段'), end = source.indexOf('\n\n末尾')
  const change = toggleInlineFormat(source, start, end, 'bold')
  assert.ok(change)
  let state = EditorState.create({ doc: source, extensions: [history(), markdownEditorLanguage] })
  state = state.update({ changes: { from: change.from, to: change.to, insert: change.text }, selection: { anchor: change.selectionStart, head: change.selectionEnd }, annotations: isolateHistory.of('full') }).state
  assert.equal(state.doc.toString(), '保留\n\n**第一段**\n\n**第二段**\n\n末尾')
  const target = { state, dispatch: transaction => { target.state = transaction.state } }
  assert.equal(undo(target), true)
  assert.equal(target.state.doc.toString(), source)
})

test('cross-paragraph partial bold removal preserves unselected nested links and code', () => {
  const source = '> **粗体中包含 *斜体* 与 `代码`**。\n\n- **列表中的 [链接](https://example.com) 和 `代码`**'
  const start = source.indexOf('粗体'), end = source.indexOf('列表中的') + '列表中的'.length
  const result = apply(source, start, end, 'bold')
  assert.match(result.source, /- 列表中的 \*\*\[链接\]\(https:\/\/example.com\) 和 `代码`\*\*$/)
  assert.match(tree(result.source), /StrongEmphasis\(EmphasisMark,Link/)
  const other = '**前面 *斜体* 和 `代码` 后面**'
  const suffixStart = other.indexOf('后面')
  const suffix = apply(other, suffixStart, other.length, 'bold')
  assert.equal(suffix.source, '**前面 *斜体* 和 `代码`** 后面')
})

test('cross-block partial italic and strike removal retains the unselected style', () => {
  for (const [kind, marker] of [['bold', '**'], ['italic', '*'], ['strike', '~~']]) {
    const source = `> 前言\n\n- ${marker}列表中的 [链接](https://example.com) 和 \`代码\`${marker}`
    const start = source.indexOf('前言'), end = source.indexOf('列表中的') + '列表中的'.length
    const result = apply(source, start, end, kind)
    assert.ok(result.source.includes(`- 列表中的 ${marker}[链接](https://example.com) 和 \`代码\`${marker}`), `${kind} must keep style on unselected link and code`)
  }
})

test('format and unformat text near the end of a long note without changing earlier content', () => {
  // Exceeds the editor state initial parse viewport; every line before the
  // selection must remain byte-for-byte unchanged, including CRLF and emoji.
  const prefix = '正文 📝 和示例 **保留**。\r\n\r\n'.repeat(2500)
  for (const kind of ['bold', 'italic', 'strike', 'inline-code']) {
    const original = `${prefix}末尾需要格式化的文字`
    const first = apply(original, prefix.length, original.length, kind)
    assert.equal(first.source.slice(0, prefix.length), prefix, `${kind}: prefix was changed`)
    assert.equal(first.source.slice(first.start, first.end), '末尾需要格式化的文字')
    const second = apply(first.source, first.start, first.end, kind)
    assert.equal(second.source, original, `${kind}: toggle did not restore original`)
  }
})

test('formatting a long note is a single undoable edit and fenced text is protected', () => {
  const prefix = '一段比较长的正文。\n\n'.repeat(1000)
  const source = `${prefix}最后一段`
  const change = toggleInlineFormat(source, prefix.length, source.length, 'bold')
  assert.ok(change)
  let state = EditorState.create({ doc: source, extensions: [history(), EditorState.lineSeparator.of('\n'), markdownEditorLanguage] })
  state = state.update({ changes: { from: change.from, to: change.to, insert: change.text }, selection: { anchor: change.selectionStart, head: change.selectionEnd }, annotations: isolateHistory.of('full') }).state
  assert.equal(state.doc.toString(), `${prefix}**最后一段**`)
  const target = { state, dispatch: transaction => { target.state = transaction.state } }
  assert.equal(undo(target), true)
  assert.equal(target.state.doc.toString(), source)
  const fenced = `${prefix}\`\`\`md\n不要加粗\n\`\`\``
  const start = fenced.indexOf('不要加粗')
  assert.equal(toggleInlineFormat(fenced, start, start + '不要加粗'.length, 'bold'), null)
})
