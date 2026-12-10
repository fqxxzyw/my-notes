import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { build } from 'esbuild'

globalThis.crypto ??= webcrypto
const bundled = await build({ entryPoints: ['docs/.vitepress/theme/notebookStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { createNotebookStore } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)
const recoveryBundle = await build({ entryPoints: ['docs/.vitepress/theme/localFirstRecovery.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { planLocalFirstRecovery } = await import(`data:text/javascript;base64,${Buffer.from(recoveryBundle.outputFiles[0].contents).toString('base64')}`)
const sha = 'a'.repeat(40)

test('sync preflight can distinguish a deleted notebook index from an existing one', async () => {
  let exists = false
  globalThis.fetch = async url => {
    const path = new URL(url).pathname
    if (!path.endsWith('/contents/docs/notebooks/book/index.md')) throw new Error(`unexpected ${path}`)
    if (!exists) return new Response('', { status: 404 })
    return Response.json({ type: 'file', sha, encoding: 'base64', content: Buffer.from('# 书\n').toString('base64') })
  }
  const store = createNotebookStore('example/repo')
  store.setToken('fake')
  assert.deepEqual(await store.readIndexIdentity('book'), { current: '' })
  exists = true
  assert.deepEqual(await store.readIndexIdentity('book'), { current: sha })
})

for (const provider of ['gitee', 'gitcode', 'gitlab']) {
  test(`${provider} checks the repository-relative index on the resolved branch`, async () => {
    const requests = []
    globalThis.fetch = async input => {
      const url = new URL(input)
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname.endsWith('/branches/main')) return new Response('', { status: 404 })
      if (url.pathname.endsWith('/branches/master')) return Response.json({ commit: { sha, id: sha } })
      if (provider === 'gitlab') {
        assert.match(url.pathname, /\/repository\/files\//)
        assert.equal(decodeURIComponent(url.pathname.split('/repository/files/')[1]), 'docs/notebooks/book/index.md')
        assert.equal(url.searchParams.get('ref'), 'master')
        return Response.json({ blob_id: sha, last_commit_id: sha })
      }
      assert.ok(url.pathname.endsWith('/contents/docs/notebooks/book/index.md'))
      assert.equal(url.searchParams.get('ref'), 'master')
      return Response.json({ type: 'file', sha })
    }
    const store = createNotebookStore(`${provider}:example/repo`)
    store.setToken('fake')
    assert.equal((await store.readIndexIdentity('book')).current, sha)
    assert.equal(requests.length, 3)
  })
}

test('local-first recovery recreates a missing index and only resets missing selected chapters', async () => {
  const book = { id: 'book', title: '随手记', indexContent: '# 随手记\n', sha }
  const chapters = [
    { bookId: 'book', id: 'missing', title: '本机', content: '草稿', sha },
    { bookId: 'book', id: 'existing', title: '原有', content: '草稿2', sha },
    { bookId: 'other', id: 'other', title: '其他', content: '草稿3', sha }
  ]
  const pathsSeen = []
  const result = await planLocalFirstRecovery([book], chapters, async () => ({ current: '' }), async paths => {
    pathsSeen.push(...paths)
    return { 'docs/notebooks/book/missing.md': null, 'docs/notebooks/book/existing.md': 'b'.repeat(40) }
  })
  assert.equal(result.books[0].sha, '')
  assert.equal(result.books[0].indexContent, book.indexContent)
  assert.deepEqual(result.chapters.map(c => c.sha), ['', sha, sha])
  assert.deepEqual(pathsSeen, ['docs/notebooks/book/missing.md', 'docs/notebooks/book/existing.md'])
  assert.equal(book.sha, sha)
  assert.equal(chapters[0].sha, sha)
})

test('recovery sends the local index and selected draft in one GitHub commit', async () => {
  const parent = '1'.repeat(40), root = '2'.repeat(40), docs = '3'.repeat(40), nextTree = '4'.repeat(40), nextCommit = '5'.repeat(40)
  let staged, patched = false
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET', route = url.pathname.split('/git/')[1]
    if (url.pathname.includes('/contents/docs/notebooks/book/')) return new Response('', { status: 404 })
    if (route === 'ref/heads/main') return Response.json({ object: { sha: parent } })
    if (route === `commits/${parent}`) return Response.json({ tree: { sha: root } })
    if (route === `trees/${root}`) return Response.json({ tree: [{ path: 'docs', type: 'tree', mode: '040000', sha: docs }] })
    if (route === `trees/${docs}`) return Response.json({ tree: [] })
    if (route === 'trees' && method === 'POST') { staged = JSON.parse(options.body).tree; return Response.json({ sha: nextTree }) }
    if (route === 'commits' && method === 'POST') return Response.json({ sha: nextCommit })
    if (route === 'refs/heads/main' && method === 'PATCH') { assert.equal(JSON.parse(options.body).force, false); patched = true; return Response.json({}) }
    throw Error(`unexpected ${method} ${url.pathname}`)
  }
  const store = createNotebookStore('example/repo'); store.setToken('fake')
  const book = { id: 'book', title: '随手记', indexContent: '# 随手记\n', sha }
  const chapter = { bookId: 'book', id: 'one', title: 'one', content: '# 草稿\n内容', sha }
  const plan = await planLocalFirstRecovery([book], [chapter], id => store.readIndexIdentity(id), paths => store.readCurrentFiles(paths))
  const result = await store.syncBatch(plan.books, plan.chapters)
  assert.equal(patched, true)
  assert.equal(staged.find(item => item.path === 'docs/notebooks/book/index.md').content, book.indexContent)
  assert.equal(staged.find(item => item.path === 'docs/notebooks/book/one.md').content, chapter.content)
  assert.match(result.books[0].sha, /^[a-f0-9]{40}$/)
  assert.match(result.chapters[0].sha, /^[a-f0-9]{40}$/)
})

test('a notebook recreated remotely after the probe still blocks the local write', async () => {
  const parent = '1'.repeat(40), root = '2'.repeat(40), docs = '3'.repeat(40), notebooks = '4'.repeat(40), bookTree = '5'.repeat(40)
  let writes = 0
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET', route = url.pathname.split('/git/')[1]
    if (method !== 'GET') { writes++; throw Error('unexpected write') }
    if (url.pathname.endsWith('/contents/docs/notebooks/book/index.md')) return new Response('', { status: 404 })
    if (route === 'ref/heads/main') return Response.json({ object: { sha: parent } })
    if (route === `commits/${parent}`) return Response.json({ tree: { sha: root } })
    if (route === `trees/${root}`) return Response.json({ tree: [{ path: 'docs', type: 'tree', mode: '040000', sha: docs }] })
    if (route === `trees/${docs}`) return Response.json({ tree: [{ path: 'notebooks', type: 'tree', mode: '040000', sha: notebooks }] })
    if (route === `trees/${notebooks}`) return Response.json({ tree: [{ path: 'book', type: 'tree', mode: '040000', sha: bookTree }] })
    if (route === `trees/${bookTree}`) return Response.json({ tree: [{ path: 'index.md', type: 'blob', mode: '100644', sha }] })
    throw Error(`unexpected ${url.pathname}`)
  }
  const store = createNotebookStore('example/repo'); store.setToken('fake')
  const book = { id: 'book', title: '本机', indexContent: '# 本机\n', sha }
  const plan = await planLocalFirstRecovery([book], [], id => store.readIndexIdentity(id), paths => store.readCurrentFiles(paths))
  await assert.rejects(store.syncBatch(plan.books, []), error => error.code === 'conflict')
  assert.equal(writes, 0)
})
