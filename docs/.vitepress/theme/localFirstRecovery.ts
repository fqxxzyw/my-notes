import type { Chapter, Notebook } from './notebookStore'
import { normalizeFileExt } from './documentFiles'

/** Recreate only selected notebooks and chapters whose remote files are absent. */
export async function planLocalFirstRecovery(
  books: Notebook[],
  chapters: Chapter[],
  readIndex: (id: string) => Promise<{ current: string }>,
  readFiles: (paths: readonly string[]) => Promise<Record<string, string | null>>
): Promise<{ books: Notebook[]; chapters: Chapter[] }> {
  const missing = new Set<string>()
  const recovered: Notebook[] = []
  for (const book of books) {
    if (!book.sha || missing.has(book.id)) continue
    if (!(await readIndex(book.id)).current) {
      missing.add(book.id)
      recovered.push({ ...book, sha: '' })
    }
  }
  const chapterPath = (chapter: Chapter) => `docs/notebooks/${chapter.bookId}/${chapter.id}.${normalizeFileExt(chapter.ext)}`
  const paths = chapters.filter(chapter => missing.has(chapter.bookId) && chapter.sha).map(chapterPath)
  const identities = paths.length ? await readFiles(paths) : {}
  return {
    books: recovered,
    // Only a verified absent file gets an empty baseline. Existing files keep
    // their original baseline and must still pass the normal conflict check.
    chapters: chapters.map(chapter => missing.has(chapter.bookId) && chapter.sha && identities[chapterPath(chapter)] === null
      ? { ...chapter, sha: '' }
      : { ...chapter })
  }
}
