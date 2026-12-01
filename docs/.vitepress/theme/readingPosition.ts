import { namespaceKey } from './repository'

export type ReadingAnchor = { offset: number; viewportTop: number }

export function readingPositionKey(repository: string, chapter: { bookId: string; id: string }): string {
  return `${namespaceKey('paper-notes-reading-position', repository)}:${encodeURIComponent(chapter.bookId)}:${encodeURIComponent(chapter.id)}`
}

export function parseReadingPosition(raw: string | null, contentLength: number, viewportHeight: number): ReadingAnchor | null {
  try {
    const value = JSON.parse(raw || 'null')
    if (value?.version !== 1 || !Number.isFinite(value.offset) || !Number.isFinite(value.viewportTop) || value.offset < 0) return null
    return { offset: Math.min(contentLength, Math.floor(value.offset)), viewportTop: Math.max(0, Math.min(Math.max(0, viewportHeight - 30), value.viewportTop)) }
  } catch { return null }
}

export function readingLineOffsets(source: string, prefix: number): number[] {
  const offsets = [prefix]
  const newline = /\r\n|\r|\n/g
  newline.lastIndex = prefix
  for (let match = newline.exec(source); match; match = newline.exec(source)) offsets.push(newline.lastIndex)
  return offsets
}
