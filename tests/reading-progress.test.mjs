import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/readingProgress.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { readingProgressKey, loadReadingProgress, recordReadingProgress, setReadingCompleted, effectiveReadingProgress, bookReadingProgress, estimateReadingProgress, parseReadingProgress } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

function memoryStorage() {
  const data = new Map()
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
}

test('reading progress is isolated by repository, notebook and chapter', () => {
  const storage = memoryStorage()
  const chapter = { bookId: 'book/a', id: 'chapter:1' }
  const otherBook = { bookId: 'book/b', id: chapter.id }
  const otherChapter = { bookId: chapter.bookId, id: 'chapter:2' }
  recordReadingProgress(storage, 'me/notes', chapter, 30)
  assert.equal(loadReadingProgress(storage, 'me/notes', chapter).progress, 30)
  for (const [repository, identity] of [['other/notes', chapter], ['', chapter], ['me/notes', otherBook], ['me/notes', otherChapter]]) {
    assert.deepEqual(loadReadingProgress(storage, repository, identity), { progress: 0, completed: false })
    assert.notEqual(readingProgressKey(repository, identity), readingProgressKey('me/notes', chapter))
  }
})

test('backwards movement preserves furthest read position and manual completion can be undone', () => {
  const storage = memoryStorage(), chapter = { bookId: 'b', id: 'c' }
  assert.deepEqual(recordReadingProgress(storage, '', chapter, 38.5), { progress: 38.5, completed: false })
  assert.deepEqual(recordReadingProgress(storage, '', chapter, 12), { progress: 38.5, completed: false })
  assert.deepEqual(setReadingCompleted(storage, '', chapter, true), { progress: 38.5, completed: true })
  assert.equal(effectiveReadingProgress(loadReadingProgress(storage, '', chapter)), 100)
  assert.deepEqual(recordReadingProgress(storage, '', chapter, 67), { progress: 67, completed: true })
  assert.deepEqual(setReadingCompleted(storage, '', chapter, false), { progress: 67, completed: false })
  assert.equal(effectiveReadingProgress(loadReadingProgress(storage, '', chapter)), 67)
})

test('book progress equally weights chapters including unread and manually completed chapters', () => {
  assert.equal(bookReadingProgress([]), 0)
  assert.equal(bookReadingProgress([{ progress: 50, completed: false }, { progress: 0, completed: true }, { progress: 0, completed: false }]), 50)
})

test('visible end and document bottom produce bounded progress', () => {
  assert.equal(estimateReadingProgress(250, 1000), 25)
  assert.equal(estimateReadingProgress(750, 1000, true), 100)
  assert.equal(estimateReadingProgress(2000, 1000), 100)
  assert.equal(estimateReadingProgress(-3, 1000), 0)
  assert.equal(estimateReadingProgress(1, 0, true), 0)
  assert.equal(estimateReadingProgress(NaN, 1000), 0)
})

test('invalid saved data is safe and write failures are reported', () => {
  for (const raw of ['{', 'null', '{"version":1,"progress":"50","completed":true}', '{"version":2,"progress":50,"completed":true}']) {
    assert.deepEqual(parseReadingProgress(raw), { progress: 0, completed: false })
  }
  assert.deepEqual(parseReadingProgress('{"version":1,"progress":300,"completed":false}'), { progress: 100, completed: false })
  const storage = { getItem: () => null, setItem: () => { throw new Error('quota') } }
  assert.throws(() => recordReadingProgress(storage, '', { bookId: 'b', id: 'c' }, 50), /quota/)
  assert.throws(() => setReadingCompleted(storage, '', { bookId: 'b', id: 'c' }, true), /quota/)
})
