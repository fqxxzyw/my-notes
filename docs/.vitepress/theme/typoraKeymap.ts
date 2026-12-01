/**
 * Typora-compatible smart Markdown editing helpers:
 * - Smart Enter continuation & empty-item exit for lists, tasks, and blockquotes
 * - Smart Tab / Shift+Tab list nesting
 * - Smart URL paste onto selected text -> [selected](url)
 * - Heading level H1–H6 / Paragraph (Ctrl+0)
 * - Toggleable Typora inline markers: ==highlight==, <u>underline</u>, ~sub~, ^sup^, $math$
 */

import MarkdownIt from 'markdown-it'
import { enableTyporaMarkdown } from './markdownTypora'
import { markdownEditorLanguage } from './editorHighlight.js'

export interface TextEdit {
  from: number
  to: number
  insert: string
  selectionStart: number
  selectionEnd: number
}

function isInsideCodeFence(doc: string, pos: number): boolean {
  const before = doc.slice(0, pos)
  const lines = before.split(/\r?\n/)
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0; i < lines.length - 1; i++) {
    const stripped = lines[i].replace(/^(?: {0,3}>[ \t]?)+/, '')
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(stripped)
    if (inFence) {
      if (match && match[1][0] === fenceChar && match[1].length >= fenceLen && !stripped.slice(match[0].length).trim()) {
        inFence = false
      }
    } else if (match) {
      inFence = true
      fenceChar = match[1][0]
      fenceLen = match[1].length
    }
  }
  return inFence
}

/**
 * Handle Enter on list items, task items, ordered lists, and blockquotes just like Typora.
 * Returns null if normal newline behavior should run.
 */
export function handleTyporaEnter(doc: string, cursor: number): TextEdit | null {
  if (isInsideCodeFence(doc, cursor)) return null
  const lineStart = doc.lastIndexOf('\n', cursor - 1) + 1
  const nextNl = doc.indexOf('\n', cursor)
  const rawLineEnd = nextNl === -1 ? doc.length : nextNl
  const hasCr = rawLineEnd > lineStart && doc[rawLineEnd - 1] === '\r'
  const lineEnd = hasCr ? rawLineEnd - 1 : rawLineEnd
  const newline = doc.includes('\r\n') && !/(^|[^\r])\n/.test(doc) ? '\r\n' : '\n'
  const line = doc.slice(lineStart, lineEnd)

  // Only trigger smart continuation if cursor is after the prefix marker.
  const beforeCursor = doc.slice(lineStart, Math.min(cursor, lineEnd))

  // 1. Task list: `  - [ ] text` or `  - [x] text`
  const taskMatch = /^(\s*)([-*+])(\s+)\[([ xX])\]([ \t]+)(.*)$/.exec(line)
  if (taskMatch) {
    const prefixLen = taskMatch[1].length + taskMatch[2].length + taskMatch[3].length + 3 + taskMatch[5].length
    if (beforeCursor.length < prefixLen) return null
    if (!taskMatch[6].trim() && cursor >= lineStart + prefixLen) {
      // Empty task item -> exit list cleanly
      return { from: lineStart, to: lineEnd, insert: '', selectionStart: lineStart, selectionEnd: lineStart }
    }
    const nextPrefix = `${newline}${taskMatch[1]}${taskMatch[2]} [ ] `
    return { from: cursor, to: cursor, insert: nextPrefix, selectionStart: cursor + nextPrefix.length, selectionEnd: cursor + nextPrefix.length }
  }

  // 2. Unordered list: `  - text`, `  * text`, `  + text`
  const bulletMatch = /^(\s*)([-*+])([ \t]+)(.*)$/.exec(line)
  if (bulletMatch) {
    // Do not mistake thematic break `---` or `* * *` for a list.
    if (/^\s*(?:-\s*-\s*-|\*\s*\*\s*\*)\s*$/.test(line)) return null
    const prefixLen = bulletMatch[1].length + bulletMatch[2].length + bulletMatch[3].length
    if (beforeCursor.length < prefixLen) return null
    if (!bulletMatch[4].trim() && cursor >= lineStart + prefixLen) {
      return { from: lineStart, to: lineEnd, insert: '', selectionStart: lineStart, selectionEnd: lineStart }
    }
    const nextPrefix = `${newline}${bulletMatch[1]}${bulletMatch[2]}${bulletMatch[3]}`
    return { from: cursor, to: cursor, insert: nextPrefix, selectionStart: cursor + nextPrefix.length, selectionEnd: cursor + nextPrefix.length }
  }

  // 3. Ordered list: `  1. text` or `  1) text`
  const orderedMatch = /^(\s*)(\d+)([.)])([ \t]+)(.*)$/.exec(line)
  if (orderedMatch) {
    const prefixLen = orderedMatch[1].length + orderedMatch[2].length + 1 + orderedMatch[4].length
    if (beforeCursor.length < prefixLen) return null
    if (!orderedMatch[5].trim() && cursor >= lineStart + prefixLen) {
      return { from: lineStart, to: lineEnd, insert: '', selectionStart: lineStart, selectionEnd: lineStart }
    }
    const nextNumber = Number(orderedMatch[2]) + 1
    const nextPrefix = `${newline}${orderedMatch[1]}${nextNumber}${orderedMatch[3]}${orderedMatch[4]}`
    return { from: cursor, to: cursor, insert: nextPrefix, selectionStart: cursor + nextPrefix.length, selectionEnd: cursor + nextPrefix.length }
  }

  // 4. Blockquote: `> text` or `> > text` (do not continue callout header `> [!NOTE]` with empty marker issue)
  const quoteMatch = /^((?: {0,3}>[ \t]?)+)(.*)$/.exec(line)
  if (quoteMatch) {
    const prefix = quoteMatch[1]
    if (beforeCursor.length < prefix.length) return null
    if (!quoteMatch[2].trim() && cursor >= lineStart + prefix.length) {
      return { from: lineStart, to: lineEnd, insert: '', selectionStart: lineStart, selectionEnd: lineStart }
    }
    const normalizedPrefix = prefix.endsWith(' ') || prefix.endsWith('\t') ? prefix : `${prefix} `
    const nextPrefix = `${newline}${normalizedPrefix}`
    return { from: cursor, to: cursor, insert: nextPrefix, selectionStart: cursor + nextPrefix.length, selectionEnd: cursor + nextPrefix.length }
  }

  return null
}

/**
 * Smart Tab / Shift+Tab for Markdown list items (indent/outdent by 2 spaces).
 * Returns null if selection is not on a Markdown list item.
 */
export function handleTyporaListIndent(doc: string, from: number, to: number, outdent: boolean): TextEdit | null {
  if (isInsideCodeFence(doc, from)) return null
  const blockStart = doc.lastIndexOf('\n', from - 1) + 1
  const lastPos = to > from && doc[to - 1] === '\n' ? to - 1 : to
  const nextNl = doc.indexOf('\n', lastPos)
  const blockEnd = nextNl === -1 ? doc.length : nextNl
  const slice = doc.slice(blockStart, blockEnd)
  const lines = slice.split('\n')
  const isListLine = (line: string) => /^\s*(?:[-*+]|\d+[.)])[ \t]+/.test(line.replace(/\r$/, ''))
  if (!lines.some(isListLine)) return null

  let firstDelta = 0
  let totalDelta = 0
  const updated = lines.map((line, idx) => {
    if (!outdent) {
      if (idx === 0) firstDelta = 2
      totalDelta += 2
      return `  ${line}`
    }
    const remove = line.startsWith('\t') ? 1 : line.startsWith('  ') ? 2 : line.startsWith(' ') ? 1 : 0
    if (idx === 0) firstDelta = -remove
    totalDelta -= remove
    return line.slice(remove)
  }).join('\n')

  if (updated === slice) return null
  const selectionStart = Math.max(blockStart, from + firstDelta)
  const selectionEnd = Math.max(selectionStart, to + totalDelta)
  return { from: blockStart, to: blockEnd, insert: updated, selectionStart, selectionEnd }
}

/**
 * If text is selected and user pastes an http(s) URL, wrap the selection as `[selected](url)`.
 */
export function smartPasteUrl(doc: string, from: number, to: number, clipboardText: string): TextEdit | null {
  if (from >= to || isInsideCodeFence(doc, from)) return null
  const url = (clipboardText || '').trim()
  if (!/^https?:\/\/[^\s<>]+$/i.test(url)) return null
  const selected = doc.slice(from, to)
  if (!selected.trim() || /[\r\n]/.test(selected) || /^https?:\/\//i.test(selected.trim())) return null
  const escapedLabel = selected.replace(/([\[\]])/g, '\\$1')
  const insert = `[${escapedLabel}](${url})`
  return { from, to, insert, selectionStart: from + insert.length, selectionEnd: from + insert.length }
}

/** Set heading level 1..6 or clear heading back to paragraph (0). */
export function applyHeadingLevel(doc: string, start: number, end: number, level: 0 | 1 | 2 | 3 | 4 | 5 | 6): TextEdit {
  const replaceStart = start === 0 ? 0 : doc.lastIndexOf('\n', start - 1) + 1
  const lastSelected = end > start && doc[end - 1] === '\n' ? end - 1 : end
  const nextLine = doc.indexOf('\n', lastSelected)
  const replaceEnd = nextLine === -1 ? doc.length : nextLine
  const lines = doc.slice(replaceStart, replaceEnd).split('\n')
  const prefix = level === 0 ? '' : `${'#'.repeat(level)} `
  const replacement = lines.map(line => {
    const clean = line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s*)?|\d+\.\s+)/, '')
    return prefix + clean
  }).join('\n')
  const selectionStart = replaceStart + (start === end ? replacement.length : 0)
  return { from: replaceStart, to: replaceEnd, insert: replacement, selectionStart, selectionEnd: replaceStart + replacement.length }
}

export type TyporaInlineKind = 'highlight' | 'underline' | 'sub' | 'sup' | 'inline-math'

const INLINE_PAIRS: Record<TyporaInlineKind, [string, string, string]> = {
  highlight: ['==', '==', '高亮文本'],
  underline: ['<u>', '</u>', '下划线'],
  sub: ['~', '~', '下标'],
  sup: ['^', '^', '上标'],
  'inline-math': ['$', '$', 'E = mc^2']
}

const inlineValidator = new MarkdownIt({ html: false, linkify: true })
enableTyporaMarkdown(inlineValidator, { footnotes: false, toc: false })

function typoraPairRenders(kind: TyporaInlineKind, text: string, body: string): boolean {
  const tokens = inlineValidator.parseInline(text, {})[0]?.children || []
  if (kind === 'highlight') return tokens.some(t => t.type === 'paper_mark_open') && tokens.some(t => t.type === 'paper_mark_close')
  if (kind === 'underline') return tokens.some(t => t.type === 'paper_safe_tag' && t.content === '<u>') && tokens.some(t => t.type === 'paper_safe_tag' && t.content === '</u>')
  if (kind === 'inline-math') return tokens.some(t => t.type === 'paper_math_inline' && t.content === body)
  return tokens.some(t => t.type === (kind === 'sub' ? 'paper_sub' : 'paper_sup') && t.content === body)
}

function customInlineMarks(doc: string): Array<{ from: number; to: number; contentFrom: number; contentTo: number }> {
  const found: Array<{ from: number; to: number; contentFrom: number; contentTo: number }> = []
  const patterns: Array<[RegExp, number]> = [[/==([^\r\n]*?)==/gu, 2], [/(?<!~)~([^\s~]+)~(?!~)/gu, 1], [/\^([^\s^]+)\^/gu, 1], [/(?<!\$)\$([^\r\n$]+)\$(?!\$)/gu, 1]]
  for (const [pattern, width] of patterns) for (const match of doc.matchAll(pattern)) {
    const from = match.index!, to = from + match[0].length
    if (!isEscapedMarker(doc, from)) found.push({ from, to, contentFrom: from + width, contentTo: to - width })
  }
  return found
}

function safeInlineSelection(doc: string, start: number, end: number, kind: TyporaInlineKind): boolean {
  let safe = true
  const tree = markdownEditorLanguage.language.parser.parse(doc)
  tree.iterate({ from: Math.max(0, start - 1), to: Math.min(doc.length, Math.max(end, start + 1)), enter(node: any) {
    if (node.from >= end && start !== end || node.to <= start) return
    if (/^(FencedCode|CodeBlock)$/u.test(node.name)) { safe = false; return }
    if (/^(QuoteMark|ListMark|HeaderMark|TableDelimiter|HTMLTag|Escape)$/u.test(node.name)) { safe = false; return }
    if (node.name === 'InlineCode') {
      if (!((kind === 'highlight' || kind === 'underline') && start <= node.from && end >= node.to)) safe = false
      return
    }
    if (/^(URL|LinkMark|Image)$/u.test(node.name)) {
      let container = node.node
      while (container.parent && !/^(Link|Image)$/u.test(container.name)) container = container.parent
      if (!((kind === 'highlight' || kind === 'underline') && /^(Link|Image)$/u.test(container.name) && start <= container.from && end >= container.to)) safe = false
      return
    }
    if (/^(StrongEmphasis|Emphasis|Strikethrough|Link)$/u.test(node.name)) {
      const startInside = node.from < start && start < node.to
      const endInside = node.from < end && end < node.to
      if (startInside !== endInside) safe = false
      const first = node.node.firstChild, last = node.node.lastChild
      if (first && last && (startInside || endInside) && (start < first.to || end > last.from)) safe = false
    }
  } })
  for (const mark of customInlineMarks(doc)) {
    const crosses = (start < mark.contentFrom && end > mark.from) || (start < mark.to && end > mark.contentTo)
    if (crosses && !(start <= mark.from && end >= mark.to)) safe = false
  }
  return safe
}

function wrapTyporaPart(body: string, kind: TyporaInlineKind): { text: string; from: number; to: number } | null {
  const [open, close] = INLINE_PAIRS[kind]
  const leading = /^\s*/u.exec(body)?.[0] || ''
  const trailing = /\s*$/u.exec(body)?.[0] || ''
  const inner = body.slice(leading.length, body.length - trailing.length)
  if (!inner) return { text: body, from: 0, to: body.length }
  // These formats render their contents literally and cannot preserve nested
  // Markdown constructs. They also reject whitespace or matching delimiters.
  if ((kind === 'sub' || kind === 'sup') && (/\s/u.test(inner) || /[*_`~^$<>\[\]]/u.test(inner))) return null
  if (kind === 'inline-math' && /\$/u.test(inner)) return null
  if (kind === 'highlight' && /==/u.test(inner)) return null
  if (kind === 'underline' && /<\/?u\s*>/iu.test(inner)) return null
  const markup = `${open}${inner}${close}`
  if (!typoraPairRenders(kind, markup, inner)) return null
  return { text: leading + markup + trailing, from: leading.length + open.length, to: leading.length + open.length + inner.length }
}

function isEscapedMarker(doc: string, position: number): boolean {
  let slashes = 0
  while (position > 0 && doc[--position] === '\\') slashes++
  return slashes % 2 === 1
}

/** Toggle safely: formatting must not break a link, code span or other markup. */
export function toggleTyporaInline(doc: string, start: number, end: number, kind: TyporaInlineKind): TextEdit | null {
  const [open, close, placeholder] = INLINE_PAIRS[kind]
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > doc.length) return null
  if (!safeInlineSelection(doc, start, end, kind)) return toggleAcrossInlineBoundaries(doc, start, end, kind)
  const selected = doc.slice(start, end)
  let crossesTable = false
  if (selected.includes('|')) markdownEditorLanguage.language.parser.parse(doc).iterate({ from: start, to: end, enter(node: any) {
    if (node.name === 'TableDelimiter' && node.from < end && node.to > start) crossesTable = true
  } })
  if (/[\r\n]/u.test(selected) || crossesTable) return toggleTyporaBlocks(doc, start, end, kind)
  // Unwrap if outer document already wraps the selection with open..close.
  if (
    start >= open.length &&
    end + close.length <= doc.length &&
    doc.slice(start - open.length, start) === open &&
    doc.slice(end, end + close.length) === close &&
    !isEscapedMarker(doc, start - open.length) &&
    !selected.includes(open) && typoraPairRenders(kind, `${open}${selected}${close}`, selected)
  ) {
    return {
      from: start - open.length,
      to: end + close.length,
      insert: selected,
      selectionStart: start - open.length,
      selectionEnd: end - open.length
    }
  }
  // Unwrap if selection itself starts with open and ends with close.
  if (selected.length >= open.length + close.length && selected.startsWith(open) && selected.endsWith(close) &&
      !isEscapedMarker(doc, start) &&
      !selected.slice(open.length, selected.length - close.length).includes(open) && typoraPairRenders(kind, selected, selected.slice(open.length, selected.length - close.length))) {
    const inner = selected.slice(open.length, selected.length - close.length)
    return {
      from: start,
      to: end,
      insert: inner,
      selectionStart: start,
      selectionEnd: start + inner.length
    }
  }
  // Partial intersections with existing same-type delimiters cannot simply be
  // wrapped: doing so would leave unbalanced markup or change other text.
  const patterns: Record<TyporaInlineKind, RegExp> = {
    highlight: /==([^\r\n]*?)==/gu, underline: /<u>([^\r\n]*?)<\/u>/giu,
    sub: /(?<!~)~([^\s~]+)~(?!~)/gu, sup: /\^([^\s^]+)\^/gu,
    'inline-math': /(?<!\$)\$([^\r\n$]+)\$(?!\$)/gu
  }
  for (const match of doc.matchAll(patterns[kind])) {
    const from = match.index!, to = from + match[0].length
    if (from < end && to > start) {
      if (isEscapedMarker(doc, from)) return null
      const contentStart = from + open.length, contentEnd = to - close.length
      // A cross-block selection may include an opening/closing marker while
      // ending partway through its text. Unwrap only the selected portion;
      // keep the rest of the original span styled, including nested links.
      if ((start === contentStart || (start <= from && /^\s*$/u.test(doc.slice(start, from)))) && end > contentStart && end < contentEnd && typoraPairRenders(kind, match[0], match[1])) {
        const right = wrapTyporaPart(doc.slice(end, contentEnd), kind)
        if (!right) return null
        const middle = doc.slice(contentStart, end)
        return { from, to, insert: middle + right.text, selectionStart: from, selectionEnd: from + middle.length }
      }
      if (start > contentStart && start < contentEnd && (end === contentEnd || (end >= to && /^\s*$/u.test(doc.slice(to, end)))) && typoraPairRenders(kind, match[0], match[1])) {
        const left = wrapTyporaPart(doc.slice(contentStart, start), kind)
        if (!left) return null
        const middle = doc.slice(start, contentEnd)
        return { from, to, insert: left.text + middle, selectionStart: from + left.text.length, selectionEnd: from + left.text.length + middle.length }
      }
      // Split only a simple, correctly parsed same-style span; complex nested
      // delimiters are kept intact unless the complete span was selected.
      if (start >= contentStart && end <= contentEnd && start < end &&
          !/[*_`~^=$<>\[\]]/u.test(match[1]) && typoraPairRenders(kind, match[0], match[1])) {
        const left = wrapTyporaPart(doc.slice(contentStart, start), kind)
        const right = wrapTyporaPart(doc.slice(end, contentEnd), kind)
        if (!left || !right) return null
        const middle = doc.slice(start, end)
        return { from, to, insert: left.text + middle + right.text, selectionStart: from + left.text.length, selectionEnd: from + left.text.length + middle.length }
      }
      return null
    }
  }
  const inner = selected || placeholder
  const wrapped = wrapTyporaPart(inner, kind)
  if (!wrapped) return null
  return {
    from: start,
    to: end,
    insert: wrapped.text,
    selectionStart: start + wrapped.from,
    selectionEnd: start + wrapped.to
  }
}

// A selection crossing the edge of bold, a link, etc. cannot be surrounded by
// one delimiter pair. Format the visible text on each side separately, while
// leaving all original syntax markers and unselected text exactly in place.
function toggleAcrossInlineBoundaries(doc: string, start: number, end: number, kind: TyporaInlineKind): TextEdit | null {
  if (start === end) return null
  const tree = markdownEditorLanguage.language.parser.parse(doc)
  const blocks: Array<{ from: number; to: number }> = []
  const excluded: Array<{ from: number; to: number }> = customInlineMarks(doc).flatMap(mark => [
    { from: mark.from, to: mark.contentFrom }, { from: mark.contentTo, to: mark.to }
  ])
  let unsafe = false
  tree.iterate({ from: start, to: end, enter(node: any) {
    if (/^(FencedCode|CodeBlock|HTMLBlock)$/u.test(node.name)) { unsafe = true; return false }
    if (node.name === 'InlineCode') {
      // A whole inline-code span may be nested in a mark/underline. Cutting a
      // portion of it cannot preserve its original semantics safely.
      if ((kind !== 'highlight' && kind !== 'underline') || start > node.from || end < node.to) unsafe = true
      return false
    }
    if (node.name === 'URL') {
      if (start > node.from || end < node.to) unsafe = true
      excluded.push({ from: node.from, to: node.to }); return false
    }
    if (node.name === 'Paragraph' || node.name === 'TableCell' || /^ATXHeading[1-6]$/u.test(node.name)) blocks.push({ from: node.from, to: node.to })
    if (/^(EmphasisMark|StrikethroughMark|LinkMark|HeaderMark|QuoteMark|ListMark|TableDelimiter|HTMLTag|Escape)$/u.test(node.name)) excluded.push({ from: node.from, to: node.to })
  } })
  if (unsafe) return null
  const changes: TextEdit[] = []
  for (const block of blocks) {
    const from = Math.max(start, block.from), to = Math.min(end, block.to)
    if (from >= to) continue
    const cuts = excluded.filter(range => range.from < to && range.to > from).sort((a, b) => a.from - b.from)
    let cursor = from
    const add = (a: number, b: number) => {
      if (a >= b || !/\S/u.test(doc.slice(a, b))) return true
      const edit = toggleTyporaInline(doc, a, b, kind)
      if (!edit || changes.some(old => edit.from < old.to && edit.to > old.from)) return false
      changes.push(edit); return true
    }
    for (const cut of cuts) {
      if (!add(cursor, Math.min(to, cut.from))) return null
      cursor = Math.max(cursor, cut.to)
    }
    if (!add(cursor, to)) return null
  }
  if (!changes.length) return null
  const from = Math.min(start, ...changes.map(c => c.from)), to = Math.max(end, ...changes.map(c => c.to))
  let insert = doc.slice(from, to)
  for (const c of [...changes].sort((a, b) => b.from - a.from)) insert = insert.slice(0, c.from - from) + c.insert + insert.slice(c.to - from)
  const ordered = [...changes].sort((a, b) => a.from - b.from)
  const map = (position: number, isEnd: boolean) => {
    let shift = 0
    for (const c of ordered) {
      if (position < c.from) break
      if (position <= c.to) return (isEnd ? c.selectionEnd : c.selectionStart) + shift
      shift += c.insert.length - (c.to - c.from)
    }
    return position + shift
  }
  return { from, to, insert, selectionStart: map(start, false), selectionEnd: map(end, true) }
}

function toggleTyporaBlocks(doc: string, start: number, end: number, kind: TyporaInlineKind): TextEdit | null {
  const tree = markdownEditorLanguage.language.parser.parse(doc)
  const blocks: Array<{ from: number; to: number; heading: boolean }> = []
  let protectedCode = false
  tree.iterate({ from: start, to: end, enter(node: any) {
    if (/^(FencedCode|CodeBlock|HTMLBlock)$/u.test(node.name)) protectedCode = true
    if (node.name === 'Paragraph' || node.name === 'TableCell' || /^ATXHeading[1-6]$/u.test(node.name)) blocks.push({ from: node.from, to: node.to, heading: /^ATXHeading/u.test(node.name) })
  } })
  if (protectedCode) return null
  const changes: TextEdit[] = []
  for (const block of blocks) {
    let a = Math.max(start, block.from)
    const blockEnd = Math.min(end, block.to)
    while (a < blockEnd) {
      let b = a
      while (b < blockEnd && doc[b] !== '\r' && doc[b] !== '\n') b++
      let contentStart = a
      if (a === 0 || doc[a - 1] === '\n' || doc[a - 1] === '\r') {
        const quote = /^(?:[ \t]*>[ \t]?)+/u.exec(doc.slice(a, b))
        if (quote) contentStart += quote[0].length
        if (block.heading && contentStart === block.from) {
          const heading = /^#{1,6}[ \t]+/u.exec(doc.slice(contentStart, b))
          if (heading) contentStart += heading[0].length
        }
      }
      if (contentStart < b && /\S/u.test(doc.slice(contentStart, b))) {
        const edit = toggleTyporaInline(doc, contentStart, b, kind)
        if (!edit || changes.some(old => edit.from < old.to && edit.to > old.from)) return null
        changes.push(edit)
      }
      a = b
      if (doc[a] === '\r') a++
      if (doc[a] === '\n') a++
    }
  }
  if (!changes.length) return null
  const from = Math.min(start, ...changes.map(c => c.from)), to = Math.max(end, ...changes.map(c => c.to))
  let insert = doc.slice(from, to)
  for (const c of [...changes].sort((x, y) => y.from - x.from)) insert = insert.slice(0, c.from - from) + c.insert + insert.slice(c.to - from)
  const ordered = [...changes].sort((x, y) => x.from - y.from)
  const map = (position: number, isEnd: boolean) => {
    let shift = 0
    for (const c of ordered) {
      if (position < c.from) break
      if (position <= c.to) return (isEnd ? c.selectionEnd : c.selectionStart) + shift
      shift += c.insert.length - (c.to - c.from)
    }
    return position + shift
  }
  return { from, to, insert, selectionStart: map(start, false), selectionEnd: map(end, true) }
}
