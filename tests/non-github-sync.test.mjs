import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash, webcrypto } from 'node:crypto'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/notebookStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'empty-snapshot', setup(build) { build.onLoad({ filter: /notebookStore\.ts$/ }, async ({ path }) => {
    const contents = (await readFile(path, 'utf8')).replace(/const snapshotFiles = import\.meta\.glob<string>\([\s\S]*?\n\}\)/, 'const snapshotFiles: Record<string, string> = {}')
    return { contents, loader: 'ts', resolveDir: path.replace(/[\\/][^\\/]+$/, '') }
  }) } }] })
const { createNotebookStore } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)
globalThis.crypto ??= webcrypto

const h = char => char.repeat(40)
const blob = value => { const body = Buffer.from(value); return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex') }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const page = (content, sha = '', id = 'one') => ({ id, title: id, content, sha })

test('GitLab reads an optional catalog as a file and treats a missing catalog as empty', async () => {
  const content = JSON.stringify({ schemaVersion: 2, cabinets: [{ id: 'general', title: '默认书柜' }], assignments: {} })
  let missing = false
  globalThis.fetch = async input => {
    const url = new URL(input)
    assert.match(url.pathname, /\/repository\/files\//)
    assert.equal(decodeURIComponent(url.pathname.split('/repository/files/')[1]), 'docs/cabinets.json')
    return missing ? json({}, 404) : json({ file_name: 'cabinets.json', file_path: 'docs/cabinets.json', blob_id: blob(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
  }
  const store = createNotebookStore('gitlab:alice/notes'); store.setToken('test-only')
  assert.equal((await store.readCatalog(false)).sha, blob(content))
  missing = true
  assert.equal((await store.readCatalog(false)).sha, '')
})

function mockProvider(provider, initialFiles, onWrite) {
  const files = new Map(Object.entries(initialFiles))
  const writes = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    if (url.pathname.endsWith('/branches/main')) return json({ commit: { sha: h('a'), id: h('a') } })
    if (provider === 'gitlab' && url.pathname.endsWith('/repository/commits') && method === 'POST') {
      const body = JSON.parse(options.body); writes.push(body)
      if (onWrite) return onWrite(body, files)
      return json({ id: h('b') })
    }
    const marker = provider === 'gitlab' ? '/repository/files/' : '/contents/'
    const at = url.pathname.indexOf(marker)
    if (at < 0) throw new Error(`unexpected request ${method} ${url.pathname}`)
    const path = decodeURIComponent(url.pathname.slice(at + marker.length))
    if (method === 'GET') {
      const file = files.get(path)
      if (!file) return json({}, 404)
      return json(provider === 'gitlab' ? { blob_id: file.sha, last_commit_id: file.lastCommit ?? h('c') } : { type: 'file', sha: file.sha })
    }
    const body = method === 'DELETE' ? { sha: url.searchParams.get('sha') } : JSON.parse(options.body)
    writes.push({ method, path, ...body })
    if (onWrite) return onWrite({ method, path, ...body }, files)
    return json({ commit: { sha: h('b') } })
  }
  const store = createNotebookStore(`${provider}:alice/notes`)
  store.setToken('test-only')
  return { store, writes, files }
}

for (const provider of ['gitee', 'gitcode', 'gitlab']) {
  test(`${provider}: a missing baseline cannot overwrite a different existing file`, async () => {
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha: blob('远端') } })
    await assert.rejects(store.syncBatch([], [], undefined, [page('本机')]), error => error.code === 'conflict')
    assert.equal(writes.length, 0)
  })

  test(`${provider}: an unchanged desired file is an idempotent retry`, async () => {
    const content = '# 你好\n'
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha: blob(content) } })
    const result = await store.syncBatch([], [], undefined, [page(content)])
    assert.equal(result.pages[0].sha, blob(content))
    assert.equal(writes.length, 0)
  })

  test(`${provider}: preflight checks every file before writing`, async () => {
    const { store, writes } = mockProvider(provider, { 'docs/pages/two.md': { sha: blob('旧远端') } })
    await assert.rejects(store.syncBatch([], [], undefined, [page('first'), page('second', '', 'two')]), error => error.code === 'conflict')
    assert.equal(writes.length, 0)
  })

  test(`${provider}: a race after preflight is rejected`, async () => {
    const oldSha = blob('旧内容')
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha: oldSha, lastCommit: h('c') } }, body => {
      if (provider === 'gitlab') assert.equal(body.actions[0].last_commit_id, h('c'))
      else assert.equal(body.sha, oldSha)
      return json({ message: 'concurrent update' }, provider === 'gitlab' ? 400 : 409)
    })
    await assert.rejects(store.syncBatch([], [], undefined, [page('新内容', oldSha)]), error => error.code === 'conflict')
    assert.equal(writes.length, 1)
  })

  test(`${provider}: a file removed remotely conflicts with a known baseline`, async () => {
    const { store, writes } = mockProvider(provider, {})
    await assert.rejects(store.syncBatch([], [], undefined, [page('新内容', blob('旧内容'))]), error => error.code === 'conflict')
    assert.equal(writes.length, 0)
  })
}

test('GitLab refuses update when last file commit cannot be verified', async () => {
  const oldSha = blob('旧内容')
  const { store, writes } = mockProvider('gitlab', { 'docs/pages/one.md': { sha: oldSha, lastCommit: 'invalid' } })
  await assert.rejects(store.syncBatch([], [], undefined, [page('新内容', oldSha)]), /并发版本/)
  assert.equal(writes.length, 0)
})

test('GitLab update includes verified per-file optimistic concurrency token', async () => {
  const oldSha = blob('旧内容')
  const { store, writes } = mockProvider('gitlab', { 'docs/pages/one.md': { sha: oldSha, lastCommit: h('d') } })
  const result = await store.syncBatch([], [], undefined, [page('新内容', oldSha)])
  assert.equal(result.pages[0].sha, blob('新内容'))
  assert.equal(writes[0].actions[0].action, 'update')
  assert.equal(writes[0].actions[0].last_commit_id, h('d'))
})

for (const provider of ['gitee', 'gitcode']) {
  test(`${provider}: retry after a partially successful batch does not rewrite the completed file`, async () => {
    let failSecond = true
    const { store, writes } = mockProvider(provider, {}, (body, files) => {
      if (body.path === 'docs/pages/two.md' && failSecond) { failSecond = false; return json({}, 409) }
      const value = Buffer.from(body.content, 'base64').toString('utf8')
      files.set(body.path, { sha: blob(value) })
      return json({ commit: { sha: h('b') } })
    })
    const pending = [page('第一篇'), page('第二篇', '', 'two')]
    await assert.rejects(store.syncBatch([], [], undefined, pending), error => error.code === 'conflict')
    const result = await store.syncBatch([], [], undefined, pending)
    assert.equal(result.pages.length, 2)
    assert.deepEqual(writes.map(write => write.path), ['docs/pages/one.md', 'docs/pages/two.md', 'docs/pages/two.md'])
  })
}

for (const provider of ['gitee', 'gitcode', 'gitlab']) {
  test(`${provider}: deletion preflight rejects changed files before any write`, async () => {
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha: blob('远端改变') } })
    await assert.rejects(store.deleteBatch([], [], [page('', blob('原版'))]), error => error.code === 'conflict')
    assert.equal(writes.length, 0)
  })

  test(`${provider}: an already absent file is an idempotent deletion retry`, async () => {
    const { store, writes } = mockProvider(provider, {})
    const result = await store.deleteBatch([], [], [page('', blob('原版'))])
    assert.equal(result.head, h('a'))
    assert.equal(writes.length, 0)
  })

  test(`${provider}: deletion rejects a concurrent modification`, async () => {
    const sha = blob('原版')
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha, lastCommit: h('d') } }, body => {
      if (provider === 'gitlab') assert.deepEqual(body.actions[0], { action: 'delete', file_path: 'docs/pages/one.md', last_commit_id: h('d') })
      else assert.equal(body.sha, sha)
      return json({}, provider === 'gitlab' ? 400 : 409)
    })
    await assert.rejects(store.deleteBatch([], [], [page('', sha)]), error => error.code === 'conflict')
    assert.equal(writes.length, 1)
  })

  test(`${provider}: whole-book deletion is refused without any unsafe per-file delete`, async () => {
    let requests = 0
    const { store } = mockProvider(provider, {})
    const fetchOriginal = globalThis.fetch
    globalThis.fetch = (...args) => { requests++; return fetchOriginal(...args) }
    await assert.rejects(store.deleteBatch([{ book: { id: 'book', title: 'Book', sha: blob('index') }, chapters: [] }], []), /不支持安全删除整本/)
    assert.equal(requests, 0)
  })
}

for (const provider of ['gitee', 'gitcode']) {
  test(`${provider}: partially completed deletions safely resume`, async () => {
    const first = blob('first'), second = blob('second')
    let failSecond = true
    const { store, writes } = mockProvider(provider, { 'docs/pages/one.md': { sha: first }, 'docs/pages/two.md': { sha: second } }, (body, files) => {
      if (body.path === 'docs/pages/two.md' && failSecond) { failSecond = false; return json({}, 409) }
      files.delete(body.path)
      return json({ commit: { sha: h('b') } })
    })
    const pending = [page('', first), page('', second, 'two')]
    await assert.rejects(store.deleteBatch([], [], pending), error => error.code === 'conflict')
    await store.deleteBatch([], [], pending)
    assert.deepEqual(writes.map(write => write.path), ['docs/pages/one.md', 'docs/pages/two.md', 'docs/pages/two.md'])
  })
}
