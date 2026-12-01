import { namespaceKey } from './repository'

export type ChapterIdentity = { bookId: string; id: string }
export type ReadingProgress = { progress: number; completed: boolean }
type ProgressStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Progress is private to this device and the currently selected repository. */
export function readingProgressKey(repository: string, chapter: ChapterIdentity): string {
  return `${namespaceKey('paper-notes-reading-progress', repository)}:${encodeURIComponent(chapter.bookId)}:${encodeURIComponent(chapter.id)}`
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0
}

export function parseReadingProgress(raw: string | null): ReadingProgress {
  try {
    const value = JSON.parse(raw || 'null')
    if (value?.version !== 1 || typeof value.progress !== 'number' || !Number.isFinite(value.progress) || typeof value.completed !== 'boolean') {
      return { progress: 0, completed: false }
    }
    return { progress: clampPercent(value.progress), completed: value.completed }
  } catch { return { progress: 0, completed: false } }
}

export function loadReadingProgress(storage: ProgressStorage, repository: string, chapter: ChapterIdentity): ReadingProgress {
  try { return parseReadingProgress(storage.getItem(readingProgressKey(repository, chapter))) }
  catch { return { progress: 0, completed: false } }
}

function writeProgress(storage: ProgressStorage, repository: string, chapter: ChapterIdentity, state: ReadingProgress): ReadingProgress {
  // Do not silently report a persisted update when storage is unavailable.
  storage.setItem(readingProgressKey(repository, chapter), JSON.stringify({ version: 1, ...state }))
  return state
}

/** Moving backwards never erases the furthest position that was read. */
export function recordReadingProgress(storage: ProgressStorage, repository: string, chapter: ChapterIdentity, percent: number): ReadingProgress {
  const previous = loadReadingProgress(storage, repository, chapter)
  const progress = Math.max(previous.progress, clampPercent(percent))
  if (progress === previous.progress) return previous
  return writeProgress(storage, repository, chapter, { ...previous, progress })
}

/** Completion is independent of the automatic position and can be undone. */
export function setReadingCompleted(storage: ProgressStorage, repository: string, chapter: ChapterIdentity, completed: boolean): ReadingProgress {
  const previous = loadReadingProgress(storage, repository, chapter)
  if (previous.completed === completed) return previous
  return writeProgress(storage, repository, chapter, { ...previous, completed })
}

export function effectiveReadingProgress(state: ReadingProgress): number {
  return state.completed ? 100 : clampPercent(state.progress)
}

/** Every chapter has equal weight; an empty notebook is 0% read. */
export function bookReadingProgress(states: readonly ReadingProgress[]): number {
  if (!states.length) return 0
  return states.reduce((sum, state) => sum + effectiveReadingProgress(state), 0) / states.length
}

/** The visible end, rather than the top of the viewport, represents read text. */
export function estimateReadingProgress(visibleEndOffset: number, contentLength: number, reachedEnd = false): number {
  if (!Number.isFinite(contentLength) || contentLength <= 0) return 0
  if (reachedEnd) return 100
  return clampPercent((Math.max(0, visibleEndOffset) / contentLength) * 100)
}
