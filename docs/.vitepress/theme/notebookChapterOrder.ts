/** A notebook's ordering lives in its index; chapter Markdown files are never renamed. */
const KEY = '<!-- paper-notes-chapter-order:'
const GROUP_KEY = '<!-- paper-notes-chapter-groups:'
const ID = /^[a-zA-Z0-9_-]+$/
const GROUP_MARKER = /^<!-- paper-notes-chapter-groups:(.*?) -->$/

export interface ChapterGroupMeta {
  /** Chapter path prefix (the top-level folder name inside the notebook). */
  path: string
  /** Display title; may differ after the user renames a folder. */
  title: string
}
const ENCODED_CHAPTER_ID = /^c_[a-f0-9]{32}_([A-Za-z0-9_-]+)$/
const OVERVIEW_NAME = /^(?:readme|index)$/i
const NUMERIC_PREFIX = /^\d+/
const IMPORTED_EXT = /\.(?:md|txt|pdf|docx?|pptx?|xlsx?|csv|rtf)$/i

const zhCollator = typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
  ? new Intl.Collator('zh-CN', { sensitivity: 'base' })
  : null

/** Decode the original relative path embedded in an imported chapter ID (`c_<uuid>_<base64url>`). */
export function decodeEncodedChapterPath(id: string): string | null {
  const match = ENCODED_CHAPTER_ID.exec(id)
  if (!match) return null
  try {
    const base64 = match[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    let bytes: Uint8Array
    if (typeof atob === 'function') {
      const binary = atob(padded)
      bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    } else {
      return null
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\\/g, '/').trim()
    return decoded && !/[\r\n]/.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/** Return the nested folder label (e.g. `3-异步编程`) for chapters imported from subfolders, or empty string for flat chapters. */
export function chapterFolderPath(id: string): string {
  const decoded = decodeEncodedChapterPath(id)
  if (!decoded || !decoded.includes('/')) return ''
  return decoded.slice(0, decoded.lastIndexOf('/'))
}

export interface ChapterDisplayInfo {
  /** Whether the chapter was imported with an encoded filename/path (`c_<uuid>_<base64>`). */
  isImported: boolean
  /** Top-level folder inside the notebook (章), or empty string if flat. */
  groupName: string
  /** Extra subfolder path for 4+ level nesting (e.g. `sub/deep`), or empty string. */
  nestedSubpath: string
  /** Primary display title: filename (without ext) for imported files, else cleaned title. */
  primaryTitle: string
  /** Secondary summary line: cleaned H1 heading when different from primaryTitle. */
  summaryTitle: string
}

/**
 * Derive display hierarchy for a chapter:
 * - Level 3 (1st subfolder inside notebook) -> collapsible group (`groupName`, 章)
 * - Level 4+ (deeper subfolders) -> flattened inside that group as `子文件夹/文档名`
 * - Imported files prioritize filename as `primaryTitle` and show the H1 heading as `summaryTitle`.
 */
export function chapterDisplayInfo(
  chapter: { id: string; title: string },
  cleanedTitle?: string
): ChapterDisplayInfo {
  const decoded = decodeEncodedChapterPath(chapter.id)
  const effectiveTitle = (cleanedTitle ?? chapter.title).trim() || chapter.title
  if (!decoded) {
    return {
      isImported: false,
      groupName: '',
      nestedSubpath: '',
      primaryTitle: effectiveTitle,
      summaryTitle: ''
    }
  }
  const parts = decoded.split('/').filter(Boolean)
  const rawFile = parts[parts.length - 1] || decoded
  const fileStem = rawFile.replace(IMPORTED_EXT, '').trim() || rawFile
  const groupName = parts.length >= 2 ? parts[0] : ''
  const nestedSubpath = parts.length >= 3 ? parts.slice(1, -1).join('/') : ''
  const primaryTitle = nestedSubpath ? `${nestedSubpath}/${fileStem}` : fileStem
  const normPrimary = fileStem.toLowerCase().replace(/\s+/g, '')
  const normHeading = effectiveTitle.toLowerCase().replace(/\s+/g, '')
  const summaryTitle = effectiveTitle && normHeading !== normPrimary ? effectiveTitle : ''
  return {
    isImported: true,
    groupName,
    nestedSubpath,
    primaryTitle,
    summaryTitle
  }
}

export interface ChapterDirectoryGroup<T> {
  key: string
  groupName: string
  /** Visible heading after an optional group rename. */
  displayName: string
  /** Top-level folder path for named groups. */
  path?: string
  items: T[]
}

export function validateChapterGroups(value: unknown): ChapterGroupMeta[] {
  if (!Array.isArray(value) || value.length > 999) throw new Error('章节分组数据无效，请检查笔记本索引。')
  const seen = new Set<string>()
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('章节分组数据无效，请检查笔记本索引。')
    const item = entry as Record<string, unknown>
    const path = typeof item.path === 'string' ? item.path.trim() : ''
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!path || path.length > 120 || /[\\/\r\n\u0000-\u001f\u007f]/.test(path) || path === '.' || path === '..' || seen.has(path)) {
      throw new Error('章节分组名称无效或重复，请检查笔记本索引。')
    }
    if (!title || title.length > 120 || /[\r\n\u0000-\u001f\u007f]/.test(title)) throw new Error('章节分组标题无效，请检查笔记本索引。')
    seen.add(path)
    return { path, title }
  })
}

function cleanTailLines(content: string): { lines: string[]; newline: string } {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return { lines, newline }
}

/** Group metadata is the app-owned line immediately before chapter order. */
export function readNotebookChapterGroups(content: string): ChapterGroupMeta[] | undefined {
  const { lines } = cleanTailLines(content)
  if (lines.length && /^<!-- paper-notes-description:.* -->$/.test(lines[lines.length - 1])) lines.pop()
  if (lines.length && /^<!-- paper-notes-chapter-order:.* -->$/.test(lines[lines.length - 1])) lines.pop()
  const last = lines[lines.length - 1]
  if (!last) return undefined
  const marker = GROUP_MARKER.exec(last)
  if (!marker) return undefined
  try {
    return validateChapterGroups(JSON.parse(marker[1]))
  } catch (error) {
    if (error instanceof Error) throw new Error('章节分组标记损坏，请先检查笔记本索引。')
    throw error
  }
}

function groupMarkerLine(value: readonly ChapterGroupMeta[]): string {
  return `${GROUP_KEY}${JSON.stringify(validateChapterGroups(value)).replace(/-/g, '\\u002d')} -->`
}

/** Undefined keeps every existing byte untouched; an empty list removes the marker. */
export function writeNotebookChapterGroups(content: string, value?: readonly ChapterGroupMeta[]): string {
  if (value === undefined) return content
  const groups = validateChapterGroups(value)
  const { lines, newline } = cleanTailLines(content)
  let removed = false
  let descriptionIndex = lines.length
  if (lines.length && /^<!-- paper-notes-description:.* -->$/.test(lines[lines.length - 1])) descriptionIndex = lines.length - 1
  let orderIndex = descriptionIndex
  if (orderIndex > 0 && /^<!-- paper-notes-chapter-order:.* -->$/.test(lines[orderIndex - 1])) orderIndex--
  // Remove only the final controlled group line, never a user's example line.
  if (orderIndex > 0 && GROUP_MARKER.test(lines[orderIndex - 1])) { lines.splice(orderIndex - 1, 1); orderIndex--; descriptionIndex--; removed = true }
  else if (descriptionIndex === lines.length && lines.length && GROUP_MARKER.test(lines[lines.length - 1])) { lines.pop(); removed = true }
  if (!groups.length) {
    if (!removed) return content
    return lines.join(newline) + (content.endsWith('\n') ? newline : '')
  }
  let insertAt = orderIndex <= lines.length ? orderIndex : lines.length
  if (orderIndex > 0 && GROUP_MARKER.test(lines[orderIndex - 1])) insertAt = orderIndex - 1
  insertAt = Math.min(insertAt, lines.length)
  lines.splice(insertAt, 0, groupMarkerLine(groups))
  return lines.join(newline) + newline
}

/**
 * Group chapters into ordered directory sections:
 * - Consecutive chapters sharing the same top-level folder (`groupName`) form a collapsible 章 group.
 * - Flat chapters (no subfolder) appear directly without a folder wrapper.
 * - Empty user-created folders are appended using the notebook's group metadata.
 */
export function groupChaptersForDirectory<T extends { id: string; title: string }>(
  chapters: readonly T[],
  groupsMeta: readonly ChapterGroupMeta[] = []
): ChapterDirectoryGroup<T>[] {
  const metaByPath = new Map(groupsMeta.map(group => [group.path, group]))
  const groups: ChapterDirectoryGroup<T>[] = []
  for (const chapter of chapters) {
    const info = chapterDisplayInfo(chapter)
    const key = info.groupName ? `dir:${info.groupName}` : `flat:${chapter.id}`
    const prev = groups[groups.length - 1]
    if (info.groupName && prev && prev.key === key) {
      prev.items.push(chapter)
    } else {
      groups.push({
        key,
        groupName: info.groupName,
        displayName: info.groupName ? (metaByPath.get(info.groupName)?.title || info.groupName) : '',
        ...(info.groupName ? { path: info.groupName } : {}),
        items: [chapter]
      })
    }
  }
  const present = new Set(groups.filter(group => group.groupName).map(group => group.groupName))
  for (const meta of groupsMeta) {
    if (present.has(meta.path)) continue
    present.add(meta.path)
    groups.push({ key: `dir:${meta.path}`, groupName: meta.path, displayName: meta.title || meta.path, path: meta.path, items: [] })
  }
  return groups
}

function compareTextRun(a: string, b: string): number {
  if (a === b) return 0
  if (zhCollator) {
    const cmp = zhCollator.compare(a, b)
    if (cmp !== 0) return cmp
  } else {
    const lowerA = a.toLowerCase(), lowerB = b.toLowerCase()
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1
  }
  return a < b ? -1 : 1
}

function compareDigitRun(a: string, b: string): number {
  const normA = a.replace(/^0+/, '') || '0'
  const normB = b.replace(/^0+/, '') || '0'
  if (normA.length !== normB.length) return normA.length - normB.length
  if (normA !== normB) return normA < normB ? -1 : 1
  if (a.length !== b.length) return a.length - b.length
  return 0
}

/** Natural alphanumeric + zh-CN comparator (1 < 2 < 10, deterministic strict weak ordering). */
export function compareNatural(a: string, b: string): number {
  if (a === b) return 0
  const partsA = a.match(/\d+|\D+/g) || []
  const partsB = b.match(/\d+|\D+/g) || []
  const limit = Math.min(partsA.length, partsB.length)
  for (let i = 0; i < limit; i++) {
    const segA = partsA[i], segB = partsB[i]
    if (segA === segB) continue
    const numA = segA.charCodeAt(0) >= 48 && segA.charCodeAt(0) <= 57
    const numB = segB.charCodeAt(0) >= 48 && segB.charCodeAt(0) <= 57
    if (numA && numB) {
      const cmp = compareDigitRun(segA, segB)
      if (cmp !== 0) return cmp
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else {
      const cmp = compareTextRun(segA, segB)
      if (cmp !== 0) return cmp
    }
  }
  if (partsA.length !== partsB.length) return partsA.length - partsB.length
  return a < b ? -1 : 1
}

function segmentBucket(stem: string, isDir: boolean): number {
  if (!isDir && OVERVIEW_NAME.test(stem)) return 0
  if (NUMERIC_PREFIX.test(stem)) return 1
  return isDir ? 3 : 2
}

/**
 * Strictly transitive hierarchical path comparator for flattened nested folders.
 * At each directory level:
 *   0. Overview files (`README`, `index`) first
 *   1. Explicitly numbered files/folders (`00-...`, `1-...`, `2-...`, `10-...`) in natural numeric order (file before dir on tie)
 *   2. Unnumbered direct files in natural order
 *   3. Unnumbered subdirectories in natural order
 */
export function compareImportedPaths(pathA: string, pathB: string): number {
  const normA = (pathA || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const normB = (pathB || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (normA === normB) return 0
  const segsA = normA ? normA.split('/') : []
  const segsB = normB ? normB.split('/') : []
  const limit = Math.min(segsA.length, segsB.length)
  for (let i = 0; i < limit; i++) {
    const rawA = segsA[i], rawB = segsB[i]
    const isDirA = i < segsA.length - 1
    const isDirB = i < segsB.length - 1
    const stemA = isDirA ? rawA : rawA.replace(IMPORTED_EXT, '')
    const stemB = isDirB ? rawB : rawB.replace(IMPORTED_EXT, '')
    if (stemA === stemB && isDirA === isDirB && rawA === rawB) continue

    const bucketA = segmentBucket(stemA, isDirA)
    const bucketB = segmentBucket(stemB, isDirB)
    if (bucketA !== bucketB) return bucketA - bucketB

    const cmpStem = compareNatural(stemA, stemB)
    if (cmpStem !== 0) return cmpStem

    if (isDirA !== isDirB) return isDirA ? 1 : -1

    const cmpRaw = compareNatural(rawA, rawB)
    if (cmpRaw !== 0) return cmpRaw
  }
  if (segsA.length !== segsB.length) return segsA.length - segsB.length
  return normA < normB ? -1 : 1
}

function checkedOrder(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 999) throw new Error('章节顺序数据无效，请检查笔记本索引。')
  const seen = new Set<string>()
  return value.map(id => {
    if (typeof id !== 'string' || id.length > 251 || !ID.test(id) || id.toLowerCase() === 'index' || seen.has(id)) {
      throw new Error('章节顺序数据无效，请检查笔记本索引。')
    }
    seen.add(id)
    return id
  })
}

export function validateChapterOrder(value: unknown): string[] { return checkedOrder(value) }

/** The description must remain the last line for older versions of 纸间. */
function splitDescription(content: string): [string, string] {
  const match = /(?:^|\n)<!-- paper-notes-description:.*? -->(?:\r?\n)?$/.exec(content)
  if (!match) return [content, '']
  const start = match.index + (match[0].startsWith('\n') ? 1 : 0)
  return [content.slice(0, start), content.slice(start)]
}

function splitOrder(content: string): { before: string; after: string; order?: string[] } {
  const [prefix, description] = splitDescription(content)
  // If prefix ends in a newline, inspect the preceding line rather than the
  // empty string after it; do not touch similar comments in user-written text.
  const end = prefix.endsWith('\n') ? prefix.length - 1 : prefix.length
  const start = prefix.lastIndexOf('\n', end - 1) + 1
  const tail = prefix.slice(start, end).replace(/\r$/, '')
  if (!tail.startsWith(KEY)) return { before: prefix, after: description }
  const marker = /^<!-- paper-notes-chapter-order:(.*?) -->$/.exec(tail)
  if (!marker) throw new Error('章节顺序标记损坏，请先检查笔记本索引。')
  let order: string[]
  try { order = checkedOrder(JSON.parse(marker[1])) }
  catch { throw new Error('章节顺序标记损坏，请先检查笔记本索引。') }
  // Two adjacent controlled markers are ambiguous; never silently discard one.
  const before = prefix.slice(0, start)
  const prior = before.replace(/\r?\n$/, '').split('\n').pop() || ''
  if (prior.startsWith(KEY)) throw new Error('章节顺序标记重复，请先检查笔记本索引。')
  return { before, after: description, order }
}

/** Undefined means no order metadata exists; a malformed controlled marker errors. */
export function readNotebookChapterOrder(content: string): string[] | undefined {
  return splitOrder(content).order
}

/** Undefined keeps existing index bytes exactly as they are. */
export function writeNotebookChapterOrder(content: string, value?: string[]): string {
  if (value === undefined) return content
  const order = checkedOrder(value)
  const { before, after, order: previous } = splitOrder(content)
  if (previous && previous.length === order.length && previous.every((id, index) => id === order[index])) return content
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const separator = before && !before.endsWith('\n') ? newline : ''
  const marker = `${KEY}${JSON.stringify(order).replace(/-/g, '\\u002d')} -->`
  return before + separator + marker + newline + after
}

/**
 * Existing listed IDs lead in exact saved order; missing IDs are ignored.
 * Unlisted (or unordered) chapters imported with encoded relative paths sort
 * deterministically by hierarchical natural path order instead of random UUID hex,
 * while non-encoded chapter IDs keep their exact input stability.
 */
export function sortChapters<T extends { id: string }>(chapters: readonly T[], order?: readonly string[]): T[] {
  const rank = order?.length ? new Map(order.map((id, index) => [id, index])) : null
  const items = chapters.map((chapter, index) => {
    const explicitRank = rank?.get(chapter.id)
    const encodedPath = explicitRank === undefined ? decodeEncodedChapterPath(chapter.id) : null
    return { chapter, index, explicitRank, encodedPath }
  })
  if (!rank && !items.some(item => item.encodedPath !== null)) {
    return [...chapters]
  }
  return items
    .sort((a, b) => {
      const rankA = a.explicitRank ?? Number.MAX_SAFE_INTEGER
      const rankB = b.explicitRank ?? Number.MAX_SAFE_INTEGER
      if (rankA !== rankB) return rankA - rankB
      if (a.encodedPath !== null && b.encodedPath !== null) {
        const cmp = compareImportedPaths(a.encodedPath, b.encodedPath)
        if (cmp !== 0) return cmp
      } else if (a.encodedPath !== null || b.encodedPath !== null) {
        return a.encodedPath !== null ? -1 : 1
      }
      return a.index - b.index
    })
    .map(item => item.chapter)
}
