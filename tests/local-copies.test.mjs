import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/localCopies.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { compactSyncedCopies, rehydrateSyncedCopies } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

test('identical synced bodies are stored once and rehydrated for offline use', () => {
  const local = [{ bookId: 'book', id: 'chapter', title: '章节', content: '# 正文\n\n内容。', sha: 'a'.repeat(40) }]
  const copies = {
    'book/chapter': { chapter: { ...local[0] }, baseSha: null, snapshotVersion: 'snapshot' }
  }
  const compact = compactSyncedCopies(copies, local)
  assert.equal(compact['book/chapter'].chapter.content, '')
  assert.equal(compact['book/chapter'].sharedLocal, true)
  assert.equal(compact['book/chapter'].baseSha, null)
  const restored = rehydrateSyncedCopies(compact, local)
  assert.equal(restored['book/chapter'].chapter.content, local[0].content)
  assert.equal(restored['book/chapter'].sharedLocal, false)
  assert.equal(copies['book/chapter'].chapter.content, local[0].content, 'in-memory copy is not mutated')
})

test('different bodies and missing local chapters are preserved or dropped safely', () => {
  const local = [{ bookId: 'book', id: 'chapter', title: '章节', content: '本地正文', sha: 'b'.repeat(40) }]
  const different = { chapter: { ...local[0], content: '远端正文' }, baseSha: null, snapshotVersion: 's' }
  const compact = compactSyncedCopies({ 'book/chapter': different }, local)
  assert.equal(compact['book/chapter'].chapter.content, '远端正文')
  assert.equal(compact['book/chapter'].sharedLocal, undefined)
  const missing = rehydrateSyncedCopies({ 'book/missing': { chapter: { ...local[0], id: 'missing', content: '' }, baseSha: null, snapshotVersion: 's', sharedLocal: true } }, local)
  assert.deepEqual(missing, {})
})
