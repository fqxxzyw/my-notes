import { markdownEditorLanguage } from './editorHighlight.js'

const formats = {
  bold: { node: 'StrongEmphasis', marker: '**' },
  italic: { node: 'Emphasis', marker: '*' },
  strike: { node: 'Strikethrough', marker: '~~' },
  'inline-code': { node: 'InlineCode', marker: '`' }
}

// CommonMark requires non-whitespace next to formatting delimiters. Keeping
// selected edge whitespace outside the delimiters makes the result render.
function wrap(source, marker, isCode = false) {
  const leading = /^\s*/u.exec(source)[0]
  const trailing = /\s*$/u.exec(source)[0]
  const body = source.slice(leading.length, source.length - trailing.length)
  if (!body) return { text: source, from: 0, to: source.length }
  // CommonMark code spans need a separating space when the contents begin or
  // end with a backtick, otherwise the delimiter merges with the contents.
  const padding = isCode && (/^`|`$/u.test(body)) ? ' ' : ''
  return { text: `${leading}${marker}${padding}${body}${padding}${marker}${trailing}`, from: leading.length + marker.length + padding.length, to: leading.length + marker.length + padding.length + body.length }
}

/** Compute an undoable single edit, based on Markdown syntax, not raw stars. */
function toggleSingle(source, start, end, kind) {
  const format = formats[kind]
  if (!format || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) return null
  const selection = source.slice(start, end)
  if (start === end) {
    const placeholder = kind === 'inline-code' ? '代码' : '文字'
    const text = `${format.marker}${placeholder}${format.marker}`
    return { from: start, to: end, text, selectionStart: start + format.marker.length, selectionEnd: start + format.marker.length + placeholder.length }
  }
  // An EditorState's syntaxTree can be only partially parsed immediately
  // after creation. Formatting is synchronous and must inspect the entire
  // note, including selections beyond CodeMirror's initial parse viewport.
  const tree = markdownEditorLanguage.language.parser.parse(source)
  const candidates = []
  let crossesBoundary = false
  tree.iterate({ from: start, to: end, enter(node) {
    if (node.name !== format.node) return
    const first = node.node.firstChild, last = node.node.lastChild
    if (!first || !last || first === last || first.to > last.from) return
    const inside = start >= first.to && end <= last.from
    const all = start <= node.from && end >= node.to && /^\s*$/u.test(source.slice(start, node.from)) && /^\s*$/u.test(source.slice(node.to, end))
    const entirelyIncluded = start <= node.from && end >= node.to
    if (inside || all) candidates.push({ from: node.from, to: node.to, first, last, inside, all })
    else if (!entirelyIncluded && start < node.to && end > node.from) crossesBoundary = true
  } })
  candidates.sort((a, b) => (a.to - a.from) - (b.to - b.from))
  const node = candidates[0]
  if (node) {
    const content = source.slice(node.first.to, node.last.from)
    if (kind === 'inline-code' && content.startsWith(' ') && content.endsWith(' ') && /\S/u.test(content) &&
        (!node.inside || (start === node.first.to + 1 && end === node.last.from - 1))) {
      const unpadded = content.slice(1, -1)
      return { from: node.from, to: node.to, text: unpadded, selectionStart: node.from, selectionEnd: node.from + unpadded.length }
    }
    const selectedStart = node.inside ? start - node.first.to : 0
    const selectedEnd = node.inside ? end - node.first.to : content.length
    if (selectedStart === 0 && selectedEnd === content.length) {
      const before = node.all ? source.slice(start, node.from) : ''
      const after = node.all ? source.slice(node.to, end) : ''
      const from = node.all ? start : node.from
      return { from, to: node.all ? end : node.to, text: before + content + after, selectionStart: from + before.length, selectionEnd: from + before.length + content.length }
    }
    // Selecting the whole visible inner text of a nested strong/emphasis span
    // should remove the outer style without stripping the inner markers.
    const prefix = content.slice(0, selectedStart), suffix = content.slice(selectedEnd)
    if (['**', '__', '*', '_', '~~'].some(mark => prefix === mark && suffix === mark)) {
      return { from: node.from, to: node.to, text: content, selectionStart: node.from + selectedStart, selectionEnd: node.from + selectedEnd }
    }
    // Splitting across nested syntax may invalidate it. Leave complex markup
    // untouched instead of damaging formatting outside the selection.
    if (/[*_`~\r\n]/u.test(content)) return null
    const marker = source.slice(node.first.from, node.first.to)
    const left = wrap(content.slice(0, selectedStart), marker).text
    const middle = content.slice(selectedStart, selectedEnd)
    const right = wrap(content.slice(selectedEnd), marker).text
    return { from: node.from, to: node.to, text: left + middle + right, selectionStart: node.from + left.length, selectionEnd: node.from + left.length + middle.length }
  }
  if (crossesBoundary) return null
  // Remove complete same-style spans within the selection first; wrapping
  // them again would produce ambiguous sequences such as ****text**.
  const marks = []
  if (kind !== 'inline-code') tree.iterate({ from: start, to: end, enter(node) {
    if (node.name !== format.node || node.from < start || node.to > end) return
    const first = node.node.firstChild, last = node.node.lastChild
    if (!first || !last || first === last) return
    marks.push([first.from - start, first.to - start], [last.from - start, last.to - start])
  } })
  let selected = selection
  for (const [from, to] of marks.sort((a, b) => b[0] - a[0])) selected = selected.slice(0, from) + selected.slice(to)
  const marker = kind === 'inline-code' ? '`'.repeat(Math.max(1, ...Array.from(selected.matchAll(/`+/g), match => match[0].length + 1))) : format.marker
  const result = wrap(selected, marker, kind === 'inline-code')
  if (result.text !== selected) {
    const nextSource = source.slice(0, start) + result.text + source.slice(end)
    const nextTree = markdownEditorLanguage.language.parser.parse(nextSource)
    const selectedFrom = start + result.from, selectedTo = start + result.to
    let rendered = false
    nextTree.iterate({ from: selectedFrom, to: selectedTo, enter(node) {
      if (node.name !== format.node) return
      const first = node.node.firstChild, last = node.node.lastChild
      if (first && last && selectedFrom >= first.to && selectedTo <= last.from) rendered = true
    } })
    // A blank paragraph, fenced code, or another block boundary can make an
    // apparent pair of markers invalid. Do not insert markup that cannot render.
    if (!rendered) return null
  }
  return { from: start, to: end, text: result.text, selectionStart: start + result.from, selectionEnd: start + result.to }
}

// A selection can begin outside a styled span and finish inside it (or the
// reverse). Extend the replacement over the already-styled part, then merge
// those delimiters into the new span. Only text which already had the style is
// included beyond the selection; its appearance must therefore stay intact.
function mergePartialSpans(source, start, end, kind) {
  if (kind === 'inline-code') return null
  const target = formats[kind].node
  const tree = markdownEditorLanguage.language.parser.parse(source)
  const spans = []
  tree.iterate({ enter(node) {
    if (node.name !== target) return
    const first = node.node.firstChild, last = node.node.lastChild
    if (first && last && first !== last) spans.push({ from: node.from, to: node.to, first, last })
  } })
  // A selection may include the opening marker but only part of an already
  // formatted span (common when selecting from a preceding paragraph). This
  // is an unformat operation on that portion, not a request to unwrap the
  // entire node. Preserve the style on the unselected remainder.
  for (const span of spans) {
    if (start <= span.from && end > span.first.to && end <= span.last.from && /^\s*$/u.test(source.slice(start, span.from))) {
      return toggleSingle(source, span.first.to, end, kind) || splitNestedSpan(source, span.first.to, end, kind)
    }
    if (start >= span.first.to && start < span.last.from && end >= span.to && /^\s*$/u.test(source.slice(span.to, end))) {
      return toggleSingle(source, start, span.last.from, kind) || splitNestedSpan(source, start, span.last.from, kind)
    }
  }
  let from = start, to = end
  let changed = true
  while (changed) {
    changed = false
    for (const span of spans) {
      if (span.from < from && from < span.to && to >= span.to) { from = span.from; changed = true }
      if (from <= span.from && to > span.from && to < span.to) { to = span.to; changed = true }
    }
  }
  if (from === start && to === end) return null
  // Never join through a paragraph, code block, or arbitrary syntax. The
  // normal formatter checks the resulting single span really parses.
  if (/\r|\n/u.test(source.slice(from, to))) return null
  const result = toggleSingle(source, from, to, kind)
  if (!result || result.from !== from || result.to !== to) return null
  // Map the original selection through removed delimiters and the new marker.
  const removed = []
  for (const span of spans) if (span.from >= from && span.to <= to) {
    removed.push([span.first.from, span.first.to], [span.last.from, span.last.to])
  }
  const map = position => {
    let n = position - from
    for (const [a, b] of removed) n -= Math.max(0, Math.min(position, b) - Math.max(from, a))
    return result.selectionStart + Math.max(0, n)
  }
  return { ...result, selectionStart: Math.min(result.selectionEnd, map(start)), selectionEnd: Math.min(result.selectionEnd, map(end)) }
}

function splitNestedSpan(source, start, end, kind) {
  if (kind === 'inline-code') return null
  const target = formats[kind].node
  const tree = markdownEditorLanguage.language.parser.parse(source)
  const candidates = []
  tree.iterate({ from: start, to: end, enter(node) {
    if (node.name !== target) return
    const first = node.node.firstChild, last = node.node.lastChild
    if (first && last && first !== last && start >= first.to && end <= last.from && (start > first.to || end < last.from)) candidates.push({ from: node.from, to: node.to, first, last })
  } })
  candidates.sort((a, b) => a.to - a.from - (b.to - b.from))
  const node = candidates[0]
  if (!node) return null
  const nested = []
  tree.iterate({ from: node.first.to, to: node.last.from, enter(child) {
    if (!/^(StrongEmphasis|Emphasis|Strikethrough|InlineCode|Link|Image|Autolink)$/u.test(child.name) || (child.from === node.from && child.to === node.to)) return
    if (child.from <= node.first.to && child.to >= node.last.from) return
    nested.push({ from: child.from, to: child.to, name: child.name, text: source.slice(child.from, child.to), first: child.node.firstChild, last: child.node.lastChild })
  } })
  let splitStart = start, splitEnd = end
  // When the visible text of an inner format is fully selected, its opening
  // and closing delimiters can move with that text as one indivisible unit.
  // This permits e.g. removing bold from the italic word in **a *word* b**.
  let expanded = true
  while (expanded) {
    expanded = false
    for (const child of nested) {
      if (!child.first || !child.last || child.first === child.last) continue
      if (splitStart === child.first.to && splitEnd === child.last.from) {
        splitStart = child.from; splitEnd = child.to; expanded = true
      }
    }
  }
  // A boundary inside another format/link would cut its delimiters. Keep the
  // old protective behavior for that case rather than corrupting the note.
  if (nested.some(child => (child.from < splitStart && splitStart < child.to) || (child.from < splitEnd && splitEnd < child.to))) return null
  const marker = source.slice(node.first.from, node.first.to)
  const left = wrap(source.slice(node.first.to, splitStart), marker).text
  const middle = source.slice(splitStart, splitEnd)
  const right = wrap(source.slice(splitEnd, node.last.from), marker).text
  const text = left + middle + right
  const next = source.slice(0, node.from) + text + source.slice(node.to)
  const after = []
  markdownEditorLanguage.language.parser.parse(next).iterate({ from: node.from, to: node.from + text.length, enter(child) {
    if (/^(StrongEmphasis|Emphasis|Strikethrough|InlineCode|Link|Image|Autolink)$/u.test(child.name) && child.name !== target) after.push({ name: child.name, text: next.slice(child.from, child.to) })
  } })
  if (nested.filter(child => child.name !== target).some(child => !after.some(item => item.name === child.name && item.text === child.text))) return null
  // Each nonempty retained fragment must actually retain the target style.
  let styledSides = 0
  markdownEditorLanguage.language.parser.parse(next).iterate({ from: node.from, to: node.from + text.length, enter(child) { if (child.name === target) styledSides++ } })
  const expectedSides = Number(/\S/u.test(source.slice(node.first.to, splitStart))) + Number(/\S/u.test(source.slice(splitEnd, node.last.from)))
  if (styledSides < expectedSides) return null
  return { from: node.from, to: node.to, text, selectionStart: node.from + left.length + start - splitStart, selectionEnd: node.from + left.length + end - splitStart }
}

// Paragraphs, list items and quoted lines need their own delimiters: one pair
// cannot span blank paragraphs or structural list/quote prefixes. Apply all
// edits as one replacement so the editor creates a single undo history entry.
function formatSeparateBlocks(source, start, end, kind, includeTable = false) {
  if (start === end || (!includeTable && !/[\r\n]/u.test(source.slice(start, end)))) return null
  const tree = markdownEditorLanguage.language.parser.parse(source)
  const blocks = []
  let protectedCode = false
  tree.iterate({ from: start, to: end, enter(node) {
    if (/^(FencedCode|CodeBlock|HTMLBlock)$/u.test(node.name)) protectedCode = true
    if (node.name === 'Paragraph' || node.name === 'TableCell' || /^ATXHeading[1-6]$/u.test(node.name)) blocks.push({ from: node.from, to: node.to, heading: /^ATXHeading/u.test(node.name) })
  } })
  if (protectedCode) return null
  const changes = []
  for (const block of blocks) {
    const partStart = Math.max(start, block.from), partEnd = Math.min(end, block.to)
    if (partStart >= partEnd) continue
    let lineStart = partStart
    while (lineStart < partEnd) {
      let lineEnd = lineStart
      while (lineEnd < partEnd && source[lineEnd] !== '\r' && source[lineEnd] !== '\n') lineEnd++
      let a = lineStart
      // The parser includes continuation quote markers in a paragraph node.
      if (a === 0 || source[a - 1] === '\n' || source[a - 1] === '\r') {
        const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(source.slice(a, lineEnd))
        if (prefix) a += prefix[0].length
        if (block.heading && a === block.from) {
          const header = /^#{1,6}[ \t]+/u.exec(source.slice(a, lineEnd))
          if (header) a += header[0].length
        }
      }
      if (a < lineEnd && /\S/u.test(source.slice(a, lineEnd))) {
        const edit = toggleSingle(source, a, lineEnd, kind) || mergePartialSpans(source, a, lineEnd, kind)
        if (!edit || changes.some(old => edit.from < old.to && edit.to > old.from)) return null
        changes.push(edit)
      }
      lineStart = lineEnd
      if (source[lineStart] === '\r') lineStart++
      if (source[lineStart] === '\n') lineStart++
    }
  }
  if (!changes.length) return null
  const from = Math.min(start, ...changes.map(c => c.from)), to = Math.max(end, ...changes.map(c => c.to))
  let text = source.slice(from, to)
  for (const c of [...changes].sort((a, b) => b.from - a.from)) text = text.slice(0, c.from - from) + c.text + text.slice(c.to - from)
  const ordered = [...changes].sort((a, b) => a.from - b.from)
  const mapBoundary = (position, isEnd) => {
    let delta = 0
    for (const c of ordered) {
      if (position < c.from) break
      if (position <= c.to) return (isEnd ? c.selectionEnd : c.selectionStart) + delta
      delta += c.text.length - (c.to - c.from)
    }
    return position + delta
  }
  const selectionStart = mapBoundary(start, false), selectionEnd = mapBoundary(end, true)
  return { from, to, text, selectionStart, selectionEnd }
}

/** Compute one undoable edit, including safe multi-block and partial spans. */
export function toggleInlineFormat(source, start, end, kind) {
  if (!formats[kind] || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) return null
  // Do not wrap a table separator into inline syntax. Each selected cell is
  // an independent inline context, including when all cells share one line.
  let crossesTable = false
  if (source.slice(start, end).includes('|')) {
    markdownEditorLanguage.language.parser.parse(source).iterate({ from: start, to: end, enter(node) {
      if (node.name === 'TableDelimiter' && node.from < end && node.to > start) crossesTable = true
    } })
  }
  if (crossesTable) return formatSeparateBlocks(source, start, end, kind, true)
  return toggleSingle(source, start, end, kind) || splitNestedSpan(source, start, end, kind) || mergePartialSpans(source, start, end, kind) || formatSeparateBlocks(source, start, end, kind)
}
