import type { Chapter } from './notebookStore'

export type SyncedCopy = {
  chapter: Chapter
  baseSha: string | null
  snapshotVersion: string
  /** The body is stored once in the local chapter collection. */
  sharedLocal?: boolean
}

function chapterKey(chapter: Pick<Chapter, 'bookId' | 'id'>): string {
  return `${chapter.bookId}/${chapter.id}`
}

/** Do not serialize the same chapter body twice. The local chapter remains the
 * canonical copy; baseSha and snapshot metadata stay on the synced copy. */
export function compactSyncedCopies(
  copies: Readonly<Record<string, SyncedCopy>>,
  localChapters: readonly Chapter[]
): Record<string, SyncedCopy> {
  const localByKey = new Map(localChapters.map(chapter => [chapterKey(chapter), chapter]))
  const result: Record<string, SyncedCopy> = {}
  for (const [key, copy] of Object.entries(copies)) {
    const local = localByKey.get(key)
    if (local && local.sha === copy.chapter.sha && local.content === copy.chapter.content && !copy.chapter.binaryBytes) {
      result[key] = { ...copy, sharedLocal: true, chapter: { ...copy.chapter, content: '' } }
    } else {
      result[key] = copy
    }
  }
  return result
}

/** Restore the body from the local chapter. A stale shared reference without a
 * matching local chapter is dropped rather than leaving an empty document. */
export function rehydrateSyncedCopies(
  copies: Readonly<Record<string, SyncedCopy>>,
  localChapters: readonly Chapter[]
): Record<string, SyncedCopy> {
  const localByKey = new Map(localChapters.map(chapter => [chapterKey(chapter), chapter]))
  const result: Record<string, SyncedCopy> = {}
  for (const [key, copy] of Object.entries(copies)) {
    if (!copy.sharedLocal) { result[key] = copy; continue }
    const local = localByKey.get(key)
    if (!local) continue
    result[key] = {
      ...copy,
      sharedLocal: false,
      chapter: {
        ...copy.chapter,
        content: local.content,
        ...(local.filePath ? { filePath: local.filePath } : {}),
        ...(local.fileName ? { fileName: local.fileName } : {}),
        ...(local.fileSize !== undefined ? { fileSize: local.fileSize } : {})
      }
    }
  }
  return result
}
