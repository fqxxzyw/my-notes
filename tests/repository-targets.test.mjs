import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: ['docs/.vitepress/theme/repositoryTargets.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { repositoryTargetsKey, loadRepositoryTargets, saveRepositoryTargets, bindRepositoryTarget, unbindRepositoryTarget, unbindRepositoryTargetChecked, loadRestoreRepository, saveRestoreRepository } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)

function storage() {
  const data = new Map()
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
}

test('default restore source persists per workspace, follows binding and never stores credentials', () => {
  const db = storage(), targets = ['gitee:team/notes', 'other/notes']
  assert.equal(loadRestoreRepository('owner/main', targets, db), 'owner/main')
  assert.equal(saveRestoreRepository('owner/main', targets, 'https://gitee.com/team/notes', db), 'gitee:team/notes')
  assert.equal(loadRestoreRepository('owner/main', targets, db), 'gitee:team/notes')
  assert.equal(loadRestoreRepository('other/workspace', targets, db), 'other/workspace')
  assert.throws(() => saveRestoreRepository('owner/main', targets, 'unknown/notes', db), /已绑定/)
  assert.equal(loadRestoreRepository('owner/main', targets, db), 'gitee:team/notes')
  assert.equal(loadRestoreRepository('owner/main', ['other/notes'], db), 'owner/main')
  assert.equal(loadRestoreRepository('owner/main', targets, db), 'gitee:team/notes')
  assert.deepEqual([...db.data.values()], ['gitee:team/notes'])
})

test('targets persist canonical, distinct addresses without saving any credential', () => {
  const db = storage()
  const targets = saveRepositoryTargets('Owner/Main', [
    'owner/main', 'Other/Notes', 'https://gitee.com/team/notes.git', 'other/notes'
  ], db)
  assert.deepEqual(targets, ['other/notes', 'gitee:team/notes'])
  assert.deepEqual(loadRepositoryTargets('OWNER/main', db), targets)
  assert.deepEqual(loadRepositoryTargets('owner/other', db), [])
  assert.deepEqual(JSON.parse(db.getItem(repositoryTargetsKey('owner/main'))), { version: 1, targets })
  assert.throws(() => saveRepositoryTargets('owner/main', ['https://evil.example/a/b'], db))
  assert.deepEqual(loadRepositoryTargets('owner/main', db), targets)
})

test('invalid, future, or inaccessible metadata never silently becomes a fresh list', () => {
  const db = storage(), key = repositoryTargetsKey('owner/main')
  for (const raw of ['{', '{"version":2,"targets":[]}', '{"version":1,"targets":["https://bad.invalid/a/b"]}']) {
    db.data.set(key, raw)
    assert.throws(() => loadRepositoryTargets('owner/main', db))
    assert.throws(() => saveRepositoryTargets('owner/main', ['other/notes'], db))
    assert.equal(db.getItem(key), raw)
  }
  assert.throws(() => loadRepositoryTargets('owner/main', { getItem() { throw Error('denied') }, setItem() {} }))
  assert.throws(() => repositoryTargetsKey(''))
})

test('storage failure retains previous target identities', () => {
  const db = storage()
  saveRepositoryTargets('owner/main', ['other/one'], db)
  const raw = db.getItem(repositoryTargetsKey('owner/main'))
  db.setItem = () => { throw Error('quota') }
  assert.throws(() => saveRepositoryTargets('owner/main', ['other/two'], db))
  assert.equal(db.getItem(repositoryTargetsKey('owner/main')), raw)
})

function credentialServices(db) {
  const credentials = new Map()
  return { credentials, storage: db,
    readCredential: async repository => credentials.get(repository) ?? null,
    saveCredential: async (token, repository) => { credentials.set(repository, token) },
    clearCredential: async repository => { credentials.delete(repository) },
    verify: async () => {} }
}

test('binding validates and enables a target; updating its token does not duplicate it', async () => {
  const db = storage(), services = credentialServices(db)
  const verified = []
  services.verify = async (repository, token) => { verified.push([repository, token]) }
  assert.deepEqual(await bindRepositoryTarget('owner/main', 'https://gitee.com/team/notes', 'first-secret', services), ['gitee:team/notes'])
  assert.deepEqual(await bindRepositoryTarget('owner/main', 'gitee:team/notes', 'new-secret', services), ['gitee:team/notes'])
  assert.equal(services.credentials.get('gitee:team/notes'), 'new-secret')
  assert.deepEqual(verified.map(([repository]) => repository), ['gitee:team/notes', 'gitee:team/notes'])
  assert.doesNotMatch(db.getItem(repositoryTargetsKey('owner/main')), /secret/)
})

test('verification failure leaves credentials and target list untouched', async () => {
  const db = storage(), services = credentialServices(db)
  services.credentials.set('other/notes', 'old-secret')
  services.verify = async () => { throw new Error('network failure containing first-secret') }
  await assert.rejects(bindRepositoryTarget('owner/main', 'other/notes', 'first-secret', services), error => !error.message.includes('secret'))
  assert.equal(services.credentials.get('other/notes'), 'old-secret')
  assert.deepEqual(loadRepositoryTargets('owner/main', db), [])
})

test('metadata failure rolls back the saved token and retains the original targets', async () => {
  const db = storage(), services = credentialServices(db)
  saveRepositoryTargets('owner/main', ['another/repo'], db)
  services.credentials.set('other/notes', 'old-secret')
  db.setItem = () => { throw Error('quota') }
  await assert.rejects(bindRepositoryTarget('owner/main', 'other/notes', 'new-secret', services))
  assert.equal(services.credentials.get('other/notes'), 'old-secret')
  assert.deepEqual(loadRepositoryTargets('owner/main', db), ['another/repo'])
  await assert.rejects(bindRepositoryTarget('owner/main', 'third/notes', 'new-secret', services))
  assert.equal(services.credentials.has('third/notes'), false)
})

test('removal with pending work needs confirmation and never removes credentials', () => {
  const db = storage(), services = credentialServices(db)
  services.credentials.set('other/notes', 'secret')
  saveRepositoryTargets('owner/main', ['other/notes'], db)
  assert.deepEqual(unbindRepositoryTarget('owner/main', 'other/notes', 2, false, db), { targets: ['other/notes'], removed: false })
  assert.deepEqual(unbindRepositoryTarget('owner/main', 'other/notes', 2, true, db), { targets: [], removed: true })
  assert.equal(services.credentials.get('other/notes'), 'secret')
})

test('removal checks the current queue and refuses unreadable or invalid counts', async () => {
  const db = storage()
  saveRepositoryTargets('owner/main', ['other/notes'], db)
  let queries = 0
  const getPending = async repository => { queries++; assert.equal(repository, 'other/notes'); return 2 }
  assert.deepEqual(await unbindRepositoryTargetChecked('owner/main', 'Other/Notes', getPending, () => false, db), { targets: ['other/notes'], removed: false })
  assert.equal(queries, 1)
  await assert.rejects(unbindRepositoryTargetChecked('owner/main', 'other/notes', async () => { throw Error('unavailable') }, () => true, db))
  await assert.rejects(unbindRepositoryTargetChecked('owner/main', 'other/notes', async () => NaN, () => true, db))
  assert.deepEqual(loadRepositoryTargets('owner/main', db), ['other/notes'])
  assert.deepEqual(await unbindRepositoryTargetChecked('owner/main', 'other/notes', getPending, count => count === 2, db), { targets: [], removed: true })
})
