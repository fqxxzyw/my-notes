// CommonMark treats ASCII punctuation immediately inside emphasis as a
// delimiter boundary. In Chinese prose, `把**"内容"**整理` is commonly
// intended as emphasis, but neither delimiter is recognised. Limit this
// compatibility rule to quoted/bracketed CJK text adjacent to CJK prose;
// ordinary asterisks, maths, escaped syntax and English text remain literal.
const pairs = new Map([['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['《', '》'], ['〈', '〉']])
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function matchCjkQuotedEmphasis(source, from, limit = source.length) {
  const marker = source[from]
  if ((marker !== '*' && marker !== '_') || from > 0 && source[from - 1] === marker) return null
  let escapes = 0
  for (let p = from - 1; p >= 0 && source[p] === '\\'; p--) escapes++
  if (escapes % 2) return null
  const size = source[from + 1] === marker ? 2 : 1
  if (source[from + size] === marker) return null
  const quote = source[from + size]
  const closeQuote = pairs.get(quote)
  if (!closeQuote) return null
  let codeDelimiter = 0
  for (let i = from + size + 1; i < limit; i++) {
    const ch = source[i]
    if (ch === '\n' || ch === '\r') return null
    if (ch === '\\') { i++; continue }
    if (ch === '`') {
      let run = 1
      while (i + run < limit && source[i + run] === '`') run++
      if (!codeDelimiter) codeDelimiter = run
      else if (run === codeDelimiter) codeDelimiter = 0
      i += run - 1
      continue
    }
    if (codeDelimiter || ch !== closeQuote || i <= from + size + 1) continue
    const end = i + 1 + size
    if (end > limit || source.slice(i + 1, end) !== marker.repeat(size) || source[end] === marker) continue
    const inside = source.slice(from + size + 1, i)
    const previous = Array.from(source.slice(Math.max(0, from - 2), from)).pop() || ''
    const next = end < source.length ? String.fromCodePoint(source.codePointAt(end)) : ''
    if (!cjk.test(inside) || !(cjk.test(previous) || cjk.test(next))) continue
    return { from, to: end, size, contentFrom: from + size, contentTo: i + 1 }
  }
  return null
}
