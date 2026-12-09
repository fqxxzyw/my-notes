import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function load(entry) {
  const result = await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`)
}

const groups = await load('docs/.vitepress/theme/notebookChapterOrder.ts')
const description = await load('docs/.vitepress/theme/notebookDescription.ts')

function encodedId(path) {
  return `c_${'a'.repeat(32)}_${Buffer.from(path, 'utf8').toString('base64url')}`
}

test('group metadata stays before order and description and round-trips', () => {
  let content = description.writeNotebookDescription('# 笔记本\n', '简介')
  content = groups.writeNotebookChapterGroups(content, [{ path: '01-基础', title: '基础篇' }])
  content = groups.writeNotebookChapterOrder(content, ['chapter-b', 'chapter-a'])
  assert.deepEqual(groups.readNotebookChapterGroups(content), [{ path: '01-基础', title: '基础篇' }])
  assert.deepEqual(groups.readNotebookChapterOrder(content), ['chapter-b', 'chapter-a'])
  assert.equal(description.readNotebookDescription(content), '简介')
  assert.match(content, /paper-notes-chapter-groups:[\s\S]*paper-notes-chapter-order:/)
  assert.match(content, /paper-notes-chapter-order:[\s\S]*paper-notes-description:/)

  const unchanged = groups.writeNotebookChapterGroups(content, [{ path: '01-基础', title: '基础篇' }])
  assert.equal(unchanged, content)
  const removed = groups.writeNotebookChapterGroups(content, [])
  assert.equal(groups.readNotebookChapterGroups(removed), undefined)
  assert.deepEqual(groups.readNotebookChapterOrder(removed), ['chapter-b', 'chapter-a'])
})

test('invalid or duplicate group metadata is rejected instead of overwritten', () => {
  assert.throws(() => groups.validateChapterGroups([{ path: 'a/b', title: 'bad' }]), /无效/)
  assert.throws(() => groups.validateChapterGroups([{ path: 'a', title: 'A' }, { path: 'a', title: 'B' }]), /重复/)
  const broken = '# 书\n<!-- paper-notes-chapter-groups:not-json -->\n'
  assert.throws(() => groups.readNotebookChapterGroups(broken), /损坏/)
})

test('empty folders render as groups and renamed titles are display-only', () => {
  const chapters = [
    { id: encodedId('01-基础/02-变量.md'), title: '变量' },
    { id: encodedId('01-基础/01-安装.md'), title: '安装' },
    { id: encodedId('03-附录/a.md'), title: 'A' }
  ]
  const result = groups.groupChaptersForDirectory(chapters, [
    { path: '01-基础', title: '基础篇' },
    { path: '02-空文件夹', title: '待整理' }
  ])
  assert.deepEqual(result.map(group => group.displayName), ['基础篇', '03-附录', '待整理'])
  assert.deepEqual(result[0].items.map(chapter => chapter.title), ['变量', '安装'])
  assert.equal(result[2].items.length, 0)
  assert.equal(groups.decodeEncodedChapterPath(chapters[0].id), '01-基础/02-变量.md')
})
