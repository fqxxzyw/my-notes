import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundled = await build({ entryPoints: ['docs/.vitepress/theme/storageCodec.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { compactStoredText, decodeStoredText, encodeStoredText, getStoredText, setStoredText } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

function storage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value))
  }
}

test('large Markdown collections compress and round-trip without changing content', () => {
  const text = JSON.stringify({ chapters: Array.from({ length: 180 }, (_, index) => ({ id: `chapter-${index}`, content: `# 第 ${index} 章\n\n${'重复的笔记内容。'.repeat(80)}` })) })
  const encoded = encodeStoredText(text)
  assert.match(encoded, /^pz1:/)
  assert.ok(encoded.length < text.length / 2, `${encoded.length} should be much smaller than ${text.length}`)
  assert.equal(decodeStoredText(encoded), text)
  assert.equal(decodeStoredText(text), text)
})

test('small and legacy values stay readable and compact only rewrites existing large values', () => {
  const store = storage({ small: '{"a":1}', large: JSON.stringify({ value: 'x'.repeat(50000) }) })
  assert.equal(encodeStoredText('{"a":1}'), '{"a":1}')
  setStoredText(store, 'small', '{"a":2}')
  assert.equal(store.getItem('small'), '{"a":2}')
  assert.equal(compactStoredText(store, 'small'), false)
  assert.equal(compactStoredText(store, 'large'), true)
  assert.match(store.getItem('large'), /^pz1:/)
  assert.equal(JSON.parse(getStoredText(store, 'large')).value.length, 50000)
  assert.equal(compactStoredText(store, 'large'), false)
})

test('corrupt compressed data is reported instead of silently discarded', () => {
  assert.throws(() => decodeStoredText('pz1:not-base64!'), /压缩数据损坏/)
})
