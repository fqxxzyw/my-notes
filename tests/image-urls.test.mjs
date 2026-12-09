import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const compiled = await build({ entryPoints: ['docs/.vitepress/theme/imageUrls.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { applyImageUrls, originalImageSource } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString('base64')}`)

function image(source) {
  const attrs = { src: source }
  return { dataset: {}, getAttribute: key => attrs[key] ?? null, setAttribute: (key, value) => { attrs[key] = value }, removeAttribute: key => { delete attrs[key] } }
}
function root(...images) { return { querySelectorAll: () => images } }

test('local image references hydrate without replacing their Markdown destinations', () => {
  const src = `assets/${'a'.repeat(32)}.png`
  const local = image(src)
  applyImageUrls(root(local), {})
  assert.equal(local.getAttribute('src'), null)
  assert.equal(originalImageSource(local), src)
  applyImageUrls(root(local), { [src]: 'blob:https://paper.local/example' })
  assert.equal(local.getAttribute('src'), 'blob:https://paper.local/example')
  assert.equal(originalImageSource(local), src)
  applyImageUrls(root(local), {})
  assert.equal(local.getAttribute('src'), null)
})

test('desktop attachment URLs stream directly and are lazily decoded', () => {
  const src = `assets/${'b'.repeat(32)}.png`
  const local = image(src)
  const url = `https://paper-assets.local/local/docs/notebooks/book/assets/${'b'.repeat(32)}.png`
  applyImageUrls(root(local), { [src]: url })
  assert.equal(local.getAttribute('src'), url)
  assert.equal(local.getAttribute('loading'), 'lazy')
  assert.equal(local.getAttribute('decoding'), 'async')
  assert.equal(originalImageSource(local), src)
  const unsafe = image(src)
  applyImageUrls(root(unsafe), { [src]: `http://paper-assets.local/local/${src}` })
  assert.equal(unsafe.getAttribute('src'), null)
})

test('remote and legacy data images stay unchanged and unsafe substitutes are rejected', () => {
  const remote = image('https://example.com/image.png')
  const legacy = image('data:image/png;base64,AAAA')
  const local = image('assets/a.png')
  applyImageUrls(root(remote, legacy, local), { 'assets/a.png': 'javascript:alert(1)' })
  assert.equal(remote.getAttribute('src'), 'https://example.com/image.png')
  assert.equal(legacy.getAttribute('src'), 'data:image/png;base64,AAAA')
  assert.equal(local.getAttribute('src'), null)
})
