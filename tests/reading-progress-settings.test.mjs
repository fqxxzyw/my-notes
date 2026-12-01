import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const result = await build({ entryPoints: ['docs/.vitepress/theme/appSettings.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`
let moduleId = 0

test('reading progress visibility settings migrate and persist independently', async () => {
  const data = new Map([['paper-notes-settings', JSON.stringify({ showLineNumbers: false, editorFontSize: 17 })]])
  globalThis.window = { localStorage: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value)
  } }
  try {
    const first = await import(`${moduleUrl}#${++moduleId}`)
    assert.equal(first.getAppSettings().showReadingProgress, true)
    assert.equal(first.getAppSettings().showProgressFraction, true)
    first.updateAppSettings({ showReadingProgress: false })
    assert.equal(first.getAppSettings().showProgressFraction, true)
    first.updateAppSettings({ showProgressFraction: false })
    first.updateAppSettings({ editorFontSize: 18 })

    const saved = JSON.parse(data.get('paper-notes-settings'))
    assert.equal(saved.showReadingProgress, false)
    assert.equal(saved.showProgressFraction, false)
    assert.equal(saved.showLineNumbers, false)
    assert.equal(saved.editorFontSize, 18)

    const reloaded = await import(`${moduleUrl}#${++moduleId}`)
    assert.equal(reloaded.getAppSettings().showReadingProgress, false)
    assert.equal(reloaded.getAppSettings().showProgressFraction, false)
    reloaded.updateAppSettings({ showReadingProgress: true })
    assert.equal(reloaded.getAppSettings().showProgressFraction, false)
    reloaded.resetAppSettings()
    assert.equal(reloaded.getAppSettings().showReadingProgress, true)
    assert.equal(reloaded.getAppSettings().showProgressFraction, true)
  } finally {
    delete globalThis.window
  }
})
