import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash, webcrypto } from 'node:crypto'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/notebookStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'empty-snapshot', setup(build) { build.onLoad({ filter: /notebookStore\.ts$/ }, async ({ path }) => ({
    contents: (await readFile(path, 'utf8')).replace(/const snapshotFiles = import\.meta\.glob<string>\([\s\S]*?\n\}\)/, 'const snapshotFiles: Record<string, string> = {}'),
    loader: 'ts', resolveDir: path.replace(/[\\/][^\\/]+$/, '')
  })) } }] })
const { createNotebookStore } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)
globalThis.crypto ??= webcrypto
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
const h = value => value.repeat(40)
const bytes = text => new TextEncoder().encode(text)
const blob = value => { const b = Buffer.from(value); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex') }
const path = 'docs/pages/one.md'

function mockOther(provider, currentSha, onWrite) {
  const writes = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    if (url.pathname.endsWith('/branches/main')) return json({ commit: { sha: h('a'), id: h('a') } })
    if (provider === 'gitlab' && url.pathname.endsWith('/repository/commits') && method === 'POST') {
      const body = JSON.parse(options.body); writes.push({ method, body })
      return onWrite ? onWrite({ method, body }) : json({ id: h('b') })
    }
    const marker = provider === 'gitlab' ? '/repository/files/' : '/contents/'
    const at = url.pathname.indexOf(marker)
    if (at < 0) throw new Error(`unexpected ${method} ${url.pathname}`)
    const requested = decodeURIComponent(url.pathname.slice(at + marker.length))
    if (method === 'GET') {
      const actual = typeof currentSha === 'function' ? currentSha() : currentSha
      if (requested !== path || !actual) return json({}, 404)
      return json(provider === 'gitlab' ? { blob_id: actual, last_commit_id: h('c') } : { type: 'file', sha: actual })
    }
    const body = options.body ? JSON.parse(options.body) : { sha: url.searchParams.get('sha') }
    writes.push({ method, body })
    return onWrite ? onWrite({ method, body }) : json({ commit: { sha: h('b') } })
  }
  const store = createNotebookStore(`${provider}:alice/notes`); store.setToken('test-only')
  return { store, writes }
}

function mockGitHub(currentSha, onRefUpdate) {
  const writes = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    if (url.pathname.includes('/contents/')) return currentSha ? json({ type: 'file', sha: currentSha }) : json({}, 404)
    const p = url.pathname.split('/git/')[1]
    const body = options.body ? JSON.parse(options.body) : undefined
    if (method !== 'GET') writes.push({ p, method, body })
    if (p === 'ref/heads/main') return json({ object: { sha: h('a') } })
    if (p === `commits/${h('a')}`) return json({ tree: { sha: h('b') } })
    if (p === `trees/${h('b')}`) return json({ tree: [{ path: 'docs', type: 'tree', mode: '040000', sha: h('c') }] })
    if (p === `trees/${h('c')}`) return json({ tree: [{ path: 'pages', type: 'tree', mode: '040000', sha: h('d') }] })
    if (p === `trees/${h('d')}`) return json({ tree: currentSha ? [{ path: 'one.md', type: 'blob', mode: '100644', sha: currentSha }] : [] })
    if (p === 'blobs' && method === 'POST') return json({ sha: blob(Buffer.from(body.content, 'base64')) })
    if (p === 'trees' && method === 'POST') return json({ sha: h('e') })
    if (p === 'commits' && method === 'POST') return json({ sha: h('f') })
    if (p === 'refs/heads/main' && method === 'PATCH') return onRefUpdate ? onRefUpdate(body) : json({})
    throw new Error(`unexpected ${method} ${p}`)
  }
  const store = createNotebookStore('alice/notes'); store.setToken('test-only')
  return { store, writes }
}

test('mirror target paths reject unrelated files and dangerous deletes before requests', async () => {
  let calls = 0; globalThis.fetch = async () => { calls++; throw new Error('unexpected') }
  const store = createNotebookStore('alice/notes'); store.setToken('test-only')
  for (const bad of ['README.md', 'docs/README.md', 'docs/.vitepress/theme/NotebookDesk.vue', 'docs/notebooks/../evil.md', 'docs/notebooks/book/sub/note.md', 'docs/pages/foo.exe', 'docs/pages/assets/../secret.png']) {
    await assert.rejects(store.readCurrentFiles([bad]), /路径无效|非笔记文件/)
    await assert.rejects(store.commitMirrorFiles([{ path: bad, bytes: bytes('x') }], { [bad]: '' }), /路径无效|非笔记文件/)
  }
  for (const protectedPath of ['docs/cabinets.json', 'docs/pages/assets/0123456789abcdef0123456789abcdef.png', 'docs/pages/files/0123456789abcdef0123456789abcdef.pdf']) {
    await assert.rejects(store.commitMirrorFiles([{ path: protectedPath, bytes: null }], { [protectedPath]: h('a') }), /不能安全删除/)
  }
  await assert.rejects(store.commitMirrorFiles([{ path, bytes: bytes('x') }], {}), /版本缺失/)
  assert.equal(calls, 0)
})

test('whole notebook deletion refuses an unseen chapter before writing', async () => {
  const writes = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    const part = url.pathname.split('/git/')[1]
    if (method !== 'GET') writes.push(part)
    if (part === 'ref/heads/main') return json({ object: { sha: h('a') } })
    if (part === `commits/${h('a')}`) return json({ tree: { sha: h('b') } })
    if (part === `trees/${h('b')}`) return json({ tree: [{ path: 'docs', type: 'tree', sha: h('c') }] })
    if (part === `trees/${h('c')}`) return json({ tree: [{ path: 'notebooks', type: 'tree', sha: h('d') }] })
    if (part === `trees/${h('d')}`) return json({ tree: [{ path: 'book', type: 'tree', sha: h('e') }] })
    if (part === `trees/${h('e')}`) return json({ tree: [
      { path: 'index.md', type: 'blob', mode: '100644', sha: h('1') },
      { path: 'known.md', type: 'blob', mode: '100644', sha: h('2') },
      { path: 'new.md', type: 'blob', mode: '100644', sha: h('3') }
    ] })
    throw new Error('unexpected request')
  }
  const store = createNotebookStore('alice/notes'); store.setToken('test-only')
  const index = 'docs/notebooks/book/index.md', known = 'docs/notebooks/book/known.md'
  await assert.rejects(store.commitMirrorFiles([{ path: index, bytes: null }, { path: known, bytes: null }], { [index]: h('1'), [known]: h('2') }), error => error.code === 'conflict')
  assert.deepEqual(writes, [])
})

test('whole notebook deletion uses one GitHub commit and refuses a moving branch', async () => {
  const writes = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    const part = url.pathname.split('/git/')[1], body = options.body ? JSON.parse(options.body) : null
    if (method !== 'GET') writes.push({ part, body })
    if (part === 'ref/heads/main') return json({ object: { sha: h('a') } })
    if (part === `commits/${h('a')}`) return json({ tree: { sha: h('b') } })
    if (part === `trees/${h('b')}`) return json({ tree: [{ path: 'docs', type: 'tree', sha: h('c') }] })
    if (part === `trees/${h('c')}`) return json({ tree: [{ path: 'notebooks', type: 'tree', sha: h('d') }] })
    if (part === `trees/${h('d')}`) return json({ tree: [{ path: 'book', type: 'tree', sha: h('e') }] })
    if (part === `trees/${h('e')}`) return json({ tree: [
      { path: 'index.md', type: 'blob', mode: '100644', sha: h('1') },
      { path: 'known.md', type: 'blob', mode: '100644', sha: h('2') }
    ] })
    if (part === 'trees' && method === 'POST') return json({ sha: h('f') })
    if (part === 'commits' && method === 'POST') return json({ sha: h('9') })
    if (part === 'refs/heads/main' && method === 'PATCH') return json({}, 409)
    throw new Error('unexpected request')
  }
  const store = createNotebookStore('alice/notes'); store.setToken('test-only')
  const index = 'docs/notebooks/book/index.md', known = 'docs/notebooks/book/known.md'
  await assert.rejects(store.commitMirrorFiles([{ path: index, bytes: null }, { path: known, bytes: null }], { [index]: h('1'), [known]: h('2') }), error => error.code === 'conflict')
  const tree = writes.find(entry => entry.part === 'trees')
  assert.deepEqual(tree.body.tree.map(item => [item.path, item.sha]), [[index, null], [known, null]])
  assert.equal(writes.find(entry => entry.part === 'refs/heads/main').body.force, false)
})

test('reading a mirror snapshot preserves exact bytes and verifies its blob SHA', async () => {
  const original = bytes('{\r\n  "x": 1\r\n}\n')
  let reported = blob(original)
  globalThis.fetch = async () => json({ type: 'file', sha: reported, encoding: 'base64', content: Buffer.from(original).toString('base64') })
  const store = createNotebookStore('alice/notes'); store.setToken('test-only')
  assert.deepEqual(await store.readMirrorFileBytes('docs/cabinets.json'), original)
  reported = 'a'.repeat(40)
  await assert.rejects(store.readMirrorFileBytes('docs/cabinets.json'), error => error.code === 'conflict')
  await assert.rejects(store.readMirrorFileBytes('README.md'), /路径无效|非笔记文件/)
})

for (const provider of ['gitee', 'gitcode', 'gitlab']) {
  test(`${provider} mirror reads target SHA and refuses conflicting zero baseline`, async () => {
    const old = blob(bytes('target'))
    const { store, writes } = mockOther(provider, old)
    assert.equal((await store.readCurrentFiles([path]))[path], old)
    await assert.rejects(store.commitMirrorFiles([{ path, bytes: bytes('source') }], { [path]: '' }), error => error.code === 'conflict')
    assert.equal(writes.length, 0)
  })

  test(`${provider} mirror uses target-specific concurrency token and rejects races`, async () => {
    const old = blob(bytes('old'))
    const { store, writes } = mockOther(provider, old, ({ body }) => {
      if (provider === 'gitlab') assert.equal(body.actions[0].last_commit_id, h('c'))
      else assert.equal(body.sha, old)
      return json({}, provider === 'gitlab' ? 400 : 409)
    })
    await assert.rejects(store.commitMirrorFiles([{ path, bytes: bytes('new') }], { [path]: old }), error => error.code === 'conflict')
    assert.equal(writes.length, 1)
  })

  test(`${provider} mirror retries already-written identical content without writes`, async () => {
    const desired = blob(bytes('same'))
    const { store, writes } = mockOther(provider, desired)
    const result = await store.commitMirrorFiles([{ path, bytes: bytes('same') }], { [path]: '' })
    assert.equal(result.files[path], desired)
    assert.equal(writes.length, 0)
  })

  test(`${provider} mirror checks the committed target before acknowledging`, async () => {
    const old = blob(bytes('old'))
    const { store } = mockOther(provider, old, () => json(provider === 'gitlab' ? { id: h('b') } : { commit: { sha: h('b') } }))
    await assert.rejects(store.commitMirrorFiles([{ path, bytes: bytes('new') }], { [path]: old }), error => error.code === 'conflict')
  })

  test(`${provider} mirror acknowledges after target bytes match`, async () => {
    let current = blob(bytes('old'))
    const before = current
    const { store } = mockOther(provider, () => current, () => { current = blob(bytes('new')); return json(provider === 'gitlab' ? { id: h('b') } : { commit: { sha: h('b') } }) })
    const result = await store.commitMirrorFiles([{ path, bytes: bytes('new') }], { [path]: before })
    assert.equal(result.files[path], current)
  })

  test(`${provider} mirror removes only the expected chapter with an optimistic lock`, async () => {
    let current = blob(bytes('old'))
    const before = current
    const { store, writes } = mockOther(provider, () => current, ({ method, body }) => {
      if (provider === 'gitlab') assert.deepEqual(body.actions[0], { action: 'delete', file_path: path, last_commit_id: h('c') })
      else { assert.equal(method, 'DELETE'); assert.equal(body.sha, before) }
      current = null
      return json(provider === 'gitlab' ? { id: h('b') } : { commit: { sha: h('b') } })
    })
    const result = await store.commitMirrorFiles([{ path, bytes: null }], { [path]: before })
    assert.equal(result.files[path], '')
    assert.equal(writes.length, 1)
  })
}

test('GitHub mirror writes exact binary data and updates ref without force', async () => {
  const old = blob(bytes('old'))
  const { store, writes } = mockGitHub(old)
  const input = new Uint8Array([0, 255, 2, 128])
  const result = await store.commitMirrorFiles([{ path, bytes: input }], { [path]: old })
  assert.equal(result.files[path], blob(input))
  const writtenBlob = writes.find(item => item.p === 'blobs')
  assert.deepEqual(Buffer.from(writtenBlob.body.content, 'base64'), Buffer.from(input))
  assert.equal(writes.find(item => item.p === 'refs/heads/main').body.force, false)
})

test('GitHub mirror preserves unrelated files and rejects divergent targets and branch races', async () => {
  const old = blob(bytes('old'))
  const first = mockGitHub(old)
  await assert.rejects(first.store.commitMirrorFiles([{ path, bytes: bytes('new') }], { [path]: '' }), error => error.code === 'conflict')
  assert.equal(first.writes.length, 0)
  const second = mockGitHub(old, () => json({}, 422))
  await assert.rejects(second.store.commitMirrorFiles([{ path, bytes: bytes('new') }], { [path]: old }), error => error.code === 'conflict')
  assert.equal(second.writes.at(-1).body.force, false)
})

test('GitHub mirror deletes the checked page without touching other tree entries', async () => {
  const old = blob(bytes('old'))
  const { store, writes } = mockGitHub(old)
  const result = await store.commitMirrorFiles([{ path, bytes: null }], { [path]: old })
  const changes = writes.find(item => item.p === 'trees' && item.method === 'POST').body.tree
  assert.deepEqual(changes, [{ path, mode: '100644', type: 'blob', sha: null }])
  assert.equal(result.files[path], '')
})

test('readCurrentFiles snapshots path list before any asynchronous work', async () => {
  const { store } = mockOther('gitee', null)
  const prior = globalThis.fetch
  let release
  globalThis.fetch = async (...args) => {
    if (String(args[0]).includes('/branches/main')) await new Promise(resolve => { release = resolve })
    return prior(...args)
  }
  const paths = [path]
  const operation = store.readCurrentFiles(paths)
  paths.push('docs/.vitepress/theme/NotebookDesk.vue')
  release()
  const result = await operation
  assert.deepEqual(Object.keys(result), [path])
})

test('prepared mirror batch exactly matches syncBatch serialization without network access', async () => {
  const png = new Uint8Array([137,80,78,71,13,10,26,10,1,2,3])
  const pdf = new Uint8Array([0x25,0x50,0x44,0x46,0,255])
  const imagePath = 'docs/notebooks/book/assets/0123456789abcdef0123456789abcdef.png'
  const filePath = 'docs/notebooks/book/files/0123456789abcdef0123456789abcdef.pdf'
  const book = { id: 'book', title: '标题', sha: '', description: '简介', chapterOrder: ['chapter', 'file'] }
  const chapters = [
    { bookId: 'book', id: 'chapter', title: '正文', content: '# 正文\n\n文本\n', sha: '' },
    { bookId: 'book', id: 'file', title: '附件', content: '', sha: '', ext: 'pdf', filePath }
  ]
  const catalog = { sha: '', catalog: { schemaVersion: 2, cabinets: [{ id: 'general', title: '默认书柜' }], assignments: { book: 'general' } } }
  const pages = [{ id: 'page', title: '独立页', content: '# 单页\n', sha: '' }]
  const attachments = [{ path: imagePath, bytes: png }]
  const documents = [{ path: filePath, bytes: pdf }]
  const store = createNotebookStore('gitlab:alice/notes')
  let writes = 0
  globalThis.fetch = async () => { writes++; throw new Error('no network in prepare') }
  const prepared = await store.prepareMirrorBatch([book], chapters, catalog, pages, attachments, documents)
  assert.equal(writes, 0)
  store.setToken('test-only')
  let actions
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method || 'GET'
    if (url.pathname.endsWith('/branches/main')) return json({ commit: { id: h('a') } })
    if (url.pathname.endsWith('/repository/commits') && method === 'POST') { actions = JSON.parse(options.body).actions; return json({ id: h('b') }) }
    if (url.pathname.includes('/repository/files/') && method === 'GET') return json({}, 404)
    throw new Error(`unexpected ${method} ${url.pathname}`)
  }
  await store.syncBatch([book], chapters, catalog, pages, attachments, documents)
  assert.deepEqual(actions.map(action => action.file_path), prepared.map(change => change.path))
  for (let i = 0; i < actions.length; i++) assert.deepEqual(Buffer.from(actions[i].content, 'base64'), Buffer.from(prepared[i].bytes), prepared[i].path)
  const imageCopy = prepared.find(change => change.path === imagePath).bytes
  const before = imageCopy[0]; png[0] = 0
  assert.equal(imageCopy[0], before, 'prepared binary payload must not alias caller data')
})
