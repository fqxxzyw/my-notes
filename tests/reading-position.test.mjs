import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: ['docs/.vitepress/theme/readingPosition.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { readingPositionKey, parseReadingPosition, readingLineOffsets } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)

test('reading positions are isolated by repository, book and chapter', () => {
  const chapter = { bookId: 'b/1', id: 'c' }
  const local = readingPositionKey('', chapter)
  const github = readingPositionKey('owner/repo', chapter)
  const other = readingPositionKey('gitee:owner/repo', chapter)
  assert.equal(new Set([local, github, other]).size, 3)
  assert.notEqual(github, readingPositionKey('owner/repo', { bookId: 'b', id: '1/c' }))
  assert.equal(github, readingPositionKey('https://github.com/OWNER/REPO', chapter))
})

test('saved anchors survive a round trip and invalid or stale offsets are safely bounded', () => {
  const saved = JSON.stringify({ version: 1, offset: 82, viewportTop: 124 })
  assert.deepEqual(parseReadingPosition(saved, 100, 800), { offset: 82, viewportTop: 124 })
  assert.deepEqual(parseReadingPosition(saved, 50, 100), { offset: 50, viewportTop: 70 })
  assert.equal(parseReadingPosition('{broken', 100, 800), null)
  assert.equal(parseReadingPosition(JSON.stringify({ version: 1, offset: -1, viewportTop: 0 }), 100, 800), null)
  assert.equal(parseReadingPosition(JSON.stringify({ version: 2, offset: 1, viewportTop: 0 }), 100, 800), null)
})

test('rendered block lines map back to source offsets with a hidden first title and mixed newlines', () => {
  const source = '# 标题\r\n😀 第一行\r第二行\n第三行'
  const prefix = source.indexOf('😀')
  const offsets = readingLineOffsets(source, prefix)
  assert.deepEqual(offsets.map(offset => source.slice(offset).split(/\r\n|\r|\n/)[0]), ['😀 第一行', '第二行', '第三行'])
  assert.equal(offsets[1], source.indexOf('第二行'))
})
