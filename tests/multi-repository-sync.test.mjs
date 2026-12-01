import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: ['docs/.vitepress/theme/multiRepositorySync.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { computeMirrorReconciliation, createMultiRepositorySyncJournal, createIndexedDBMirrorStorage, mirrorBlobSha } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)
function storage() {
  const data = new Map()
  return { getItem: async key => data.get(key) ?? null, setItem: async (key, value) => data.set(key, value), data }
}
function locks() {
  const held = new Set()
  return { async request(name, _options, callback) {
    if (held.has(name)) return callback(null)
    held.add(name)
    try { return await callback({ name }) } finally { held.delete(name) }
  } }
}
function remotes() {
  const repositories = new Map(), bodies = new Map()
  let commits = 0
  function files(repo) { if (!repositories.has(repo)) repositories.set(repo, new Map()); return repositories.get(repo) }
  return {
    files, bodies, commits: () => commits,
    async readCurrent(repo, paths) { return Object.fromEntries(paths.map(path => [path, files(repo).get(path) || ''])) },
    async loadAttachment(ref) { return bodies.get(ref) || null },
    async commit(repo, changes, expected) {
      for (const change of changes) assert.equal(files(repo).get(change.path) || '', expected[change.path], 'remote changed before commit')
      commits++
      for (const change of changes) change.kind === 'delete' ? files(repo).delete(change.path) : files(repo).set(change.path, change.desiredSha)
    }
  }
}
const path = 'docs/notebooks/book/chapter.md'
const attachment = `docs/notebooks/book/assets/${'a'.repeat(32)}.png`
const repoA = 'alice/notes', repoB = 'gitee:bob/notes'

test('primary changes from another device reconcile per-target without deleting shared assets or catalog', async () => {
  const old = await mirrorBlobSha(new TextEncoder().encode('old'))
  const other = 'docs/notebooks/book/other.md'
  const catalog = 'docs/cabinets.json'
  const current = [{ path, kind: 'text', content: 'new' }]
  const changes = await computeMirrorReconciliation(current, { [path]: old, [other]: old, [attachment]: old, [catalog]: old })
  assert.deepEqual(changes, [{ path, kind: 'text', content: 'new' }, { path: other, kind: 'delete' }])
  const newSha = await mirrorBlobSha(new TextEncoder().encode('new'))
  assert.deepEqual(await computeMirrorReconciliation(current, { [path]: newSha }), [])
  await assert.rejects(computeMirrorReconciliation(current, { [path]: 'bad' }), /基线无效/)
})

test('a full reconciliation notices an independently edited target even when primary is unchanged', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const snapshot = [{ path, kind: 'text', content: 'original' }]
  const first = await journal.enqueue(snapshot, [repoB])
  assert.equal((await journal.run(first, remote)).targets[repoB].status, 'complete')
  await journal.clearCompleted(first)
  remote.files(repoB).set(path, 'a'.repeat(40))
  const verify = await journal.enqueue(snapshot, [repoB])
  assert.equal((await journal.run(verify, remote)).targets[repoB].status, 'conflict')
  assert.equal(remote.files(repoB).get(path), 'a'.repeat(40))
})

test('primary confirmation gates mirrors and remains confirmed across later primary edits', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const id = await journal.enqueue([{ path, kind: 'text', content: '快照' }], [repoB], { gateRepository: repoA, fullSnapshot: true })
  assert.equal((await journal.run(id, remote)).gate.confirmed, false)
  assert.equal(remote.commits(), 0)
  const desired = await mirrorBlobSha(new TextEncoder().encode('快照'))
  remote.files(repoA).set(path, desired)
  const fail = { ...remote, async commit() { throw new Error('offline') } }
  const failed = await journal.run(id, fail)
  assert.equal(failed.gate.confirmed, true)
  assert.equal(failed.targets[repoB].status, 'failed')
  remote.files(repoA).set(path, await mirrorBlobSha(new TextEncoder().encode('后续修改')))
  assert.equal((await journal.run(id, remote)).targets[repoB].status, 'complete')
  assert.equal(remote.files(repoB).get(path), desired)
  assert.equal(await journal.needsBootstrap(repoB), false)
  await journal.clearCompleted(id)
  assert.equal(await journal.needsBootstrap(repoB), false)
})

test('empty bootstrap never authorizes replacing a pre-existing target file', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  await journal.markEmptyBootstrap(repoB)
  assert.equal(await journal.needsBootstrap(repoB), false)
  remote.files(repoB).set(path, 'a'.repeat(40))
  const id = await journal.enqueue([{ path, kind: 'text', content: 'new' }], [repoB])
  assert.equal((await journal.run(id, remote)).targets[repoB].status, 'conflict')
  assert.equal(remote.files(repoB).get(path), 'a'.repeat(40))
})

test('snapshots are immutable, per-target completion survives failure and retry is idempotent', async () => {
  const mem = storage(), remote = remotes()
  const journal = createMultiRepositorySyncJournal(mem, repoA, locks())
  const input = [{ path, kind: 'text', content: '原来的正文' }]
  const id = await journal.enqueue(input, [repoA, repoB])
  input[0].content = '之后编辑的正文'
  let failed = false
  const transport = { ...remote, async commit(repo, changes, expected) { if (repo === repoB && !failed) { failed = true; throw new Error('token=secret') }; return remote.commit(repo, changes, expected) } }
  let job = await journal.run(id, transport)
  assert.equal(job.targets[repoA].status, 'complete')
  assert.equal(job.targets[repoB].status, 'failed')
  assert.equal(await journal.pendingFor(repoA), 0)
  assert.equal(await journal.pendingFor(repoB), 1)
  assert.ok(!JSON.stringify([...mem.data]).includes('secret'))
  await assert.rejects(journal.clearCompleted(id))
  const expectedSha = await mirrorBlobSha(new TextEncoder().encode('原来的正文'))
  assert.equal(remote.files(repoA).get(path), expectedSha)
  job = await journal.run(id, transport)
  assert.equal(job.targets[repoB].status, 'complete')
  assert.equal(remote.files(repoB).get(path), expectedSha)
  assert.equal(remote.commits(), 2)
  await journal.clearCompleted(id)
  assert.equal((await journal.list()).length, 0)
})

test('an existing different file on a new target conflicts; identical content is idempotent', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const desired = await mirrorBlobSha(new TextEncoder().encode('新内容'))
  remote.files(repoA).set(path, 'a'.repeat(40))
  remote.files(repoB).set(path, desired)
  const id = await journal.enqueue([{ path, kind: 'text', content: '新内容' }], [repoA, repoB])
  const result = await journal.run(id, remote)
  assert.equal(result.targets[repoA].status, 'conflict')
  assert.equal(result.targets[repoB].status, 'complete')
  assert.equal(remote.files(repoA).get(path), 'a'.repeat(40))
  assert.equal(remote.commits(), 0)
})

test('each target retains independent baselines and later remote edits are not overwritten', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const first = await journal.enqueue([{ path, kind: 'text', content: 'first' }], [repoA, repoB])
  await journal.run(first, remote)
  remote.files(repoB).set(path, 'b'.repeat(40))
  const second = await journal.enqueue([{ path, kind: 'text', content: 'second' }], [repoA, repoB])
  const result = await journal.run(second, remote)
  assert.equal(result.targets[repoA].status, 'complete')
  assert.equal(result.targets[repoB].status, 'conflict')
  assert.equal(remote.files(repoB).get(path), 'b'.repeat(40))
  assert.equal(remote.files(repoA).get(path), await mirrorBlobSha(new TextEncoder().encode('second')))
})

test('deletions require their own target baseline; retries do not erase changed files', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const oldSha = await mirrorBlobSha(new TextEncoder().encode('old'))
  remote.files(repoA).set(path, oldSha); remote.files(repoB).set(path, 'c'.repeat(40))
  await journal.seedBaseline(repoA, { [path]: oldSha })
  await journal.seedBaseline(repoB, { [path]: oldSha })
  const id = await journal.enqueue([{ path, kind: 'delete' }], [repoA, repoB])
  const result = await journal.run(id, remote)
  assert.equal(result.targets[repoA].status, 'complete')
  assert.equal(result.targets[repoB].status, 'conflict')
  assert.equal(remote.files(repoA).has(path), false)
  assert.equal(remote.files(repoB).get(path), 'c'.repeat(40))
  await assert.rejects(journal.seedBaseline(repoB, { [path]: 'c'.repeat(40) }))
})

test('queued operations are processed per-target in order and an inaccessible attachment never writes', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const bytes = new Uint8Array([1, 2, 3]), sha = await mirrorBlobSha(bytes)
  const first = await journal.enqueue([{ path: attachment, kind: 'attachment', reference: attachment, sha }], [repoA])
  const second = await journal.enqueue([{ path, kind: 'text', content: 'later' }], [repoA])
  assert.equal((await journal.run(second, remote)).targets[repoA].status, 'pending')
  assert.equal((await journal.run(first, remote)).targets[repoA].status, 'failed')
  assert.equal(remote.commits(), 0)
  remote.bodies.set(attachment, new Uint8Array([4]))
  assert.equal((await journal.run(first, remote)).targets[repoA].status, 'failed')
  assert.equal(remote.commits(), 0)
  remote.bodies.set(attachment, bytes)
  assert.equal((await journal.run(first, remote)).targets[repoA].status, 'complete')
  assert.equal((await journal.run(second, remote)).targets[repoA].status, 'complete')
})

test('failure to persist the outbox happens before remote writes; corrupt records are never treated as empty', async () => {
  const remote = remotes()
  const failing = { getItem: () => null, setItem: () => { throw new Error('quota') } }
  const journal = createMultiRepositorySyncJournal(failing, repoA, locks())
  await assert.rejects(journal.enqueue([{ path, kind: 'text', content: 'data' }], [repoA]), /quota/)
  assert.equal(remote.commits(), 0)
  const corrupt = createMultiRepositorySyncJournal({ getItem: () => '{broken', setItem: () => {} }, repoA)
  await assert.rejects(corrupt.list(), /损坏/)
})

test('a successful remote write followed by local storage failure is retried without a duplicate write', async () => {
  const base = storage(), remote = remotes()
  let fail = false
  const flaky = { getItem: base.getItem, async setItem(key, value) { if (fail) { fail = false; throw new Error('quota') }; await base.setItem(key, value) } }
  const journal = createMultiRepositorySyncJournal(flaky, repoA, locks())
  const id = await journal.enqueue([{ path, kind: 'text', content: 'safe' }], [repoA])
  const transport = { ...remote, async commit(...args) { await remote.commit(...args); fail = true } }
  const result = await journal.run(id, transport)
  assert.equal(result.targets[repoA].status, 'failed')
  assert.equal(remote.commits(), 1)
  assert.equal((await journal.run(id, remote)).targets[repoA].status, 'complete')
  assert.equal(remote.commits(), 1)
})

test('separate window instances use a shared exclusive lock and refuse operation without it', async () => {
  const mem = storage(), lockManager = locks(), remote = remotes()
  const firstWindow = createMultiRepositorySyncJournal(mem, repoA, lockManager)
  const secondWindow = createMultiRepositorySyncJournal(mem, repoA, lockManager)
  const noLocks = createMultiRepositorySyncJournal(mem, repoA, null)
  await assert.rejects(noLocks.enqueue([{ path, kind: 'text', content: 'blocked' }], [repoA]), /跨窗口同步锁/)
  const id = await firstWindow.enqueue([{ path, kind: 'text', content: 'one' }], [repoA])
  let finish
  let entered
  let firstRead = true
  const began = new Promise(resolve => { entered = resolve })
  const stalled = { ...remote, async readCurrent(repo, paths) { if (firstRead) { firstRead = false; entered(); await new Promise(resolve => { finish = resolve }) }; return remote.readCurrent(repo, paths) } }
  const running = firstWindow.run(id, stalled)
  await began
  await assert.rejects(secondWindow.enqueue([{ path, kind: 'text', content: 'two' }], [repoA]), /其他窗口/)
  await assert.rejects(secondWindow.run(id, remote), /其他窗口/)
  finish()
  assert.equal((await running).targets[repoA].status, 'complete')
  assert.equal((await firstWindow.list()).length, 1)
})

test('only notebook content and managed assets are eligible for the outbox', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks())
  for (const bad of ['README.md', 'docs/guide.md', 'docs/.vitepress/config.js', 'docs/notebooks/book/../../secret.md', 'docs/pages/secret.exe', 'docs/notebooks/book/assets/random.png']) {
    await assert.rejects(journal.enqueue([{ path: bad, kind: 'text', content: 'x' }], [repoA]), /路径无效/)
  }
  await journal.enqueue([{ path: 'docs/cabinets.json', kind: 'text', content: '{}' }], [repoA])
  await journal.enqueue([{ path: 'docs/pages/page.md', kind: 'text', content: '#' }], [repoA])
  assert.equal((await journal.list()).length, 2)
})

test('corrupt queued text is rejected before contacting or changing any remote', async () => {
  const mem = storage(), journal = createMultiRepositorySyncJournal(mem, repoA, locks()), remote = remotes()
  const id = await journal.enqueue([{ path, kind: 'text', content: 'safe' }], [repoA])
  const key = [...mem.data.keys()][0]
  const state = JSON.parse(mem.data.get(key))
  state.jobs[0].changes[0].content = 'changed'
  mem.data.set(key, JSON.stringify(state))
  await assert.rejects(journal.run(id, remote), /校验失败/)
  assert.equal(remote.commits(), 0)
})

test('missing or inaccessible IndexedDB prevents queueing rather than using localStorage', async () => {
  const missing = createIndexedDBMirrorStorage(null)
  const journal = createMultiRepositorySyncJournal(missing, repoA, locks())
  await assert.rejects(journal.enqueue([{ path, kind: 'text', content: 'large note' }], [repoA]), /IndexedDB/)
  const denied = createIndexedDBMirrorStorage({ open() { throw new Error('denied') } })
  await assert.rejects(denied.getItem('x'), /权限/)
})


test('only explicitly selected, unconfirmed snapshots can be discarded', async () => {
  const journal = createMultiRepositorySyncJournal(storage(), repoA, locks()), remote = remotes()
  const id = await journal.enqueue([{ path, kind: 'text', content: 'draft' }], [repoB], { gateRepository: repoA })
  const plain = await journal.enqueue([{ path, kind: 'text', content: 'other' }], [repoB])
  await assert.rejects(journal.discardUnconfirmed([id, plain]), /状态已变化/)
  assert.equal((await journal.list()).length, 2)
  await journal.discardUnconfirmed([id])
  assert.deepEqual((await journal.list()).map(job => job.id), [plain])
  assert.equal(remote.commits(), 0)
})
