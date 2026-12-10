import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { build } from 'esbuild'

globalThis.crypto ??= webcrypto
const bundled = await build({ entryPoints: ['docs/.vitepress/theme/notebookStore.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { createNotebookStore } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)
const sha = 'a'.repeat(40)

test('sync preflight can distinguish a deleted notebook index from an existing one', async () => {
  let exists = false
  globalThis.fetch = async url => {
    const path = new URL(url).pathname
    if (!path.endsWith('/contents/notebooks/book/index.md')) throw new Error(`unexpected ${path}`)
    if (!exists) return new Response('', { status: 404 })
    return Response.json({ type: 'file', sha, encoding: 'base64', content: Buffer.from('# 书\n').toString('base64') })
  }
  const store = createNotebookStore('example/repo')
  store.setToken('fake')
  assert.deepEqual(await store.readIndexIdentity('book'), { current: '' })
  exists = true
  assert.deepEqual(await store.readIndexIdentity('book'), { current: sha })
})
