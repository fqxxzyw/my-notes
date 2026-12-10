/** GitHub-backed notebook storage. Credentials live only in this store instance. */
import { defaultCatalog, parseCatalog, serializeCatalog, type CabinetCatalog, type CatalogVersion } from './cabinetStore'
import { normalizeRepository, parseRepository, type GitProvider } from './repository'
import { readNotebookDescription, writeNotebookDescription } from './notebookDescription'
import { readNotebookChapterGroups, readNotebookChapterOrder, writeNotebookChapterGroups, writeNotebookChapterOrder, type ChapterGroupMeta } from './notebookChapterOrder'
import { extractMarkdownTitle } from './notebookTitle'
import { MAX_ATTACHMENT_BYTES, validateAttachment, validateAttachmentPath, type NoteAttachment } from './attachmentStore'
import { ALL_SUPPORTED_IMPORT_EXTENSIONS, BINARY_DOCUMENT_EXTENSIONS, MAX_GITHUB_DOCUMENT_BYTES, normalizeFileExt, validateDocumentPath, type StoredDocumentFile } from './documentFiles'
export { normalizeRepository, parseRepository } from './repository'
export type { CabinetCatalog, CatalogVersion } from './cabinetStore'
export type Notebook = { id: string; title: string; sha: string; description?: string; indexContent?: string; chapterOrder?: string[]; chapterGroups?: ChapterGroupMeta[] }
export type Chapter = { bookId: string; id: string; title: string; content: string; sha: string; ext?: string; filePath?: string; fileName?: string; fileSize?: number; binaryBytes?: Uint8Array }
/** A standalone document file in docs/pages, independent of notebooks. */
export type Page = { id: string; title: string; content: string; sha: string; ext?: string; filePath?: string; fileName?: string; fileSize?: number; binaryBytes?: Uint8Array }
export type NotebookStoreErrorCode = 'auth' | 'not-found' | 'conflict' | 'network' | 'invalid' | 'github'

export class NotebookStoreError extends Error {
  constructor(public code: NotebookStoreErrorCode, message: string) {
    super(message)
    this.name = 'NotebookStoreError'
  }
}

type GitHubFile = { type: 'file'; name: string; path: string; sha: string; encoding?: string; content?: string }
type GitHubEntry = { type: string; name: string; path: string; sha: string }
type GitTreeEntry = { path: string; type: string; mode: string; sha: string }
type GitTree = { tree: GitTreeEntry[]; truncated?: boolean }
type BatchResult = { books: Notebook[]; chapters: Chapter[]; pages: Page[]; catalog?: CatalogVersion; parent: string; head: string }
export type BookDeletion = { book: Notebook; chapters: Chapter[] }
export type MirrorFileChange = { path: string; bytes: Uint8Array | null }

const ROOT = 'notebooks'
const ID = /^[a-zA-Z0-9_-]+$/

function checkedCatalog(raw: string): CabinetCatalog {
  try { return parseCatalog(raw) }
  catch (error) { throw new NotebookStoreError('invalid', error instanceof Error ? error.message : '书柜目录格式无效。') }
}

function catalogText(catalog: CabinetCatalog): string {
  try { return serializeCatalog(catalog) }
  catch (error) { throw new NotebookStoreError('invalid', error instanceof Error ? error.message : '书柜目录格式无效。') }
}

async function blobSha(content: string): Promise<string> {
  return blobBytesSha(new TextEncoder().encode(content))
}

async function blobBytesSha(body: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new NotebookStoreError('github', '浏览器无法计算文件版本号，请使用安全连接访问。')
  }
  const encoder = new TextEncoder()
  const header = encoder.encode(`blob ${body.length}\0`)
  const data = new Uint8Array(header.length + body.length)
  data.set(header)
  data.set(body, header.length)
  const hash = await crypto.subtle.digest('SHA-1', data)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

function encodeBytes(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  return btoa(binary)
}

function decodeBytes(file: GitHubFile): Uint8Array {
  if (file.encoding !== 'base64' || typeof file.content !== 'string') throw new NotebookStoreError('github', '无法读取图片附件。')
  const encoded = file.content.replace(/\s/g, '')
  if (encoded.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) throw new NotebookStoreError('invalid', '图片超过 20 MiB，无法保存到本机。')
  try { return Uint8Array.from(atob(encoded), char => char.charCodeAt(0)) }
  catch { throw new NotebookStoreError('invalid', '图片附件格式无效。') }
}

function checkId(value: string): string {
  if (!ID.test(value)) throw new NotebookStoreError('invalid', '笔记本或章节标识无效。')
  return value
}

function checkChapterId(value: string): string {
  checkId(value)
  if (value.toLowerCase() === 'index') throw new NotebookStoreError('invalid', '章节标识不能是 index。')
  return value
}

/** Preserve an imported filename without inserting metadata into its Markdown. */
function encodedIdFromTitle(prefix: 'p' | 'c', title: string): string {
  const name = checkTitle(title)
  const bytes = new TextEncoder().encode(name)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const id = `${prefix}_${crypto.randomUUID().replaceAll('-', '')}_${encoded}`
  if (id.length > 251) throw new NotebookStoreError('invalid', '文件名过长，请缩短后重试。')
  return id
}
export function pageIdFromTitle(title: string): string { return encodedIdFromTitle('p', title) }
export function chapterIdFromTitle(title: string): string { return encodedIdFromTitle('c', title) }

function checkPageId(id: string): string {
  checkId(id)
  if (id.length > 251) throw new NotebookStoreError('invalid', '书页文件名过长。')
  return id
}

function titleFromEncodedId(id: string, prefix: 'p' | 'c'): string {
  const match = new RegExp(`^${prefix}_[a-f0-9]{32}_([A-Za-z0-9_-]+)$`).exec(id)
  if (!match) return id
  try {
    const base64 = match[1].replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
    const name = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)))
    return checkTitle(name)
  } catch { return id }
}

function checkTitle(title: string): string {
  const value = title.trim()
  if (!value || /[\r\n]/.test(value) || value.length > 120) {
    throw new NotebookStoreError('invalid', '标题不能为空、包含换行或超过 120 个字符。')
  }
  return value
}

function titleFrom(content: string, fallback: string): string {
  return extractMarkdownTitle(content, fallback)
}

function itemExt(item?: { ext?: string }): string {
  return normalizeFileExt(item?.ext)
}

function splitDocumentFileName(name: string): { id: string; ext: string } | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return null
  const id = name.slice(0, dot)
  const ext = name.slice(dot + 1).toLowerCase()
  if (!ID.test(id) || !ALL_SUPPORTED_IMPORT_EXTENSIONS.has(ext)) return null
  return { id, ext }
}

/** Mirror operations are restricted to paper-notes data, never application files. */
function checkMirrorPath(path: string): string {
  if (typeof path !== 'string' || path.length > 500 || path.includes('\\') || path.includes('//')) throw new NotebookStoreError('invalid', '同步文件路径无效。')
  if (path === 'docs/cabinets.json') return path
  try { return validateAttachmentPath(path) } catch { /* try other managed paths */ }
  try { return validateDocumentPath(path) } catch { /* try notebook/page files */ }
  const match = /^docs\/(?:notebooks\/([A-Za-z0-9_-]+)|pages)\/([A-Za-z0-9_-]+)\.([A-Za-z0-9]+)$/.exec(path)
  if (!match || match[2].length > 251 || !ALL_SUPPORTED_IMPORT_EXTENSIONS.has(match[3].toLowerCase()) ||
      match[3] !== match[3].toLowerCase() || (match[1] && match[2].toLowerCase() === 'index' && (match[2] !== 'index' || match[3] !== 'md'))) {
    throw new NotebookStoreError('invalid', '同步范围包含非笔记文件，已拒绝。')
  }
  return path
}

function checkMirrorDeletion(path: string, allowBookIndex = false): void {
  // Assets may be referenced by other notes. A book index may hide unknown
  // chapters, and deleting the whole catalog affects unrelated assignments.
  if (path === 'docs/cabinets.json' || /\/assets\//.test(path) || /\/files\//.test(path) || (!allowBookIndex && /^docs\/notebooks\/[A-Za-z0-9_-]+\/index\.md$/.test(path))) {
    throw new NotebookStoreError('conflict', `不能安全删除共享目录或整本笔记：${path}。`)
  }
}

function decodeBinaryBlob(file: GitHubFile): Uint8Array {
  if (file.encoding !== 'base64' || typeof file.content !== 'string') throw new NotebookStoreError('github', '无法读取文档内容。')
  const encoded = file.content.replace(/\s/g, '')
  if (encoded.length > Math.ceil(MAX_GITHUB_DOCUMENT_BYTES / 3) * 4 + 16) throw new NotebookStoreError('invalid', '文档超过 25 MiB，无法通过 GitHub 接口读取。')
  try { return Uint8Array.from(atob(encoded), char => char.charCodeAt(0)) }
  catch { throw new NotebookStoreError('invalid', '文档数据格式无效。') }
}

function decode(file: GitHubFile): string {
  if (file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new NotebookStoreError('github', '无法读取文件内容（文件可能超过 GitHub 接口的大小限制）。')
  }
  try {
    const binary = atob(file.content.replace(/\s/g, ''))
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new NotebookStoreError('invalid', '文件不是有效的 UTF-8 文本。')
  }
}

export function createNotebookStore(repository?: string | null) {
  const parsedRepo = repository ? parseRepository(repository) : null
  const provider: GitProvider = parsedRepo?.provider || 'github'
  const providerLabel = parsedRepo?.providerLabel || 'GitHub'
  const repoPath = parsedRepo ? `${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}` : ''
  const gitlabProject = parsedRepo ? encodeURIComponent(`${parsedRepo.owner}/${parsedRepo.repo}`) : ''
  const repoApi = !parsedRepo ? ''
    : provider === 'gitee' ? `https://gitee.com/api/v5/repos/${repoPath}`
    : provider === 'gitcode' ? `https://api.gitcode.com/api/v5/repos/${repoPath}`
    : provider === 'gitlab' ? `https://gitlab.com/api/v4/projects/${gitlabProject}`
    : `https://api.github.com/repos/${repoPath}`
  const api = repoApi ? (provider === 'gitlab' ? `${repoApi}/repository` : `${repoApi}/contents/docs`) : ''
  const gitApi = repoApi ? `${repoApi}/git` : ''
  let token = ''
  let activeBranch = 'main'

  function authHeaders(withJson = false): Record<string, string> {
    if (provider === 'gitlab') {
      return {
        Accept: 'application/json',
        ...(token ? { 'PRIVATE-TOKEN': token } : {}),
        ...(withJson ? { 'Content-Type': 'application/json' } : {})
      }
    }
    if (provider === 'gitee' || provider === 'gitcode') {
      return {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(withJson ? { 'Content-Type': 'application/json' } : {})
      }
    }
    return {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(withJson ? { 'Content-Type': 'application/json' } : {})
    }
  }

  async function authOrRateLimitError(response: Response): Promise<NotebookStoreError> {
    if (response.status === 403) {
      if (response.headers.get('x-ratelimit-remaining') === '0') {
        return new NotebookStoreError('auth', `${providerLabel} 匿名访问已达每小时上限（60 次），请稍后重试或连接个人令牌。`)
      }
      const errBody = await response.text().catch(() => '')
      if (/rate\s*limit/i.test(errBody)) {
        return new NotebookStoreError(
          'auth',
          token
            ? `${providerLabel} 接口请求过于频繁（403 Rate Limit Exceeded），请稍后重试。`
            : `${providerLabel} 匿名访问触发了官方接口限流（403 Rate Limit Exceeded）。请先连接个人令牌，或改用 GitHub 公开链接 / 纸间离线分享链接。`
        )
      }
    }
    const hint = provider === 'gitee' ? '（Gitee 私人令牌需勾选 projects 权限）' : ''
    return new NotebookStoreError('auth', `${providerLabel} 拒绝访问。请检查令牌权限${hint}或稍后重试。`)
  }

  async function request(path: string, options: { allowMissing?: boolean } = {}): Promise<unknown> {
    if (!api) throw new NotebookStoreError('invalid', '请先设置 Git 仓库地址。')
    let response: Response
    if (provider === 'gitlab') {
      const fullPath = path ? `docs/${path}` : 'docs'
      // Missing files still use the files API; treating allowMissing as a
      // directory request makes an existing cabinets.json look like a tree.
      const url = !path.includes('.')
        ? `${api}/tree?path=${encodeURIComponent(fullPath)}&ref=${encodeURIComponent(activeBranch)}&per_page=100`
        : `${api}/files/${encodeURIComponent(fullPath)}?ref=${encodeURIComponent(activeBranch)}`
      try {
        response = await fetch(url, { headers: authHeaders(), cache: 'no-store' })
      } catch {
        throw new NotebookStoreError('network', `无法连接 ${providerLabel}，请检查网络后重试。`)
      }
      if (response.status === 404 && options.allowMissing) return null
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝访问。请检查令牌权限或稍后重试。`)
        if (response.status === 404) throw new NotebookStoreError('not-found', '文件不存在或无权访问。')
        throw new NotebookStoreError('github', `${providerLabel} 请求失败（HTTP ${response.status}）。`)
      }
      const data = await response.json() as unknown
      if (Array.isArray(data)) {
        if (!data.length && options.allowMissing) return null
        return data.map((item: { type?: string; name?: string; path?: string; id?: string }) => ({
          type: item.type === 'tree' ? 'dir' : 'file',
          name: item.name || '',
          path: item.path || '',
          sha: item.id || ''
        }))
      }
      const fileObj = data as { file_name?: string; file_path?: string; blob_id?: string; encoding?: string; content?: string }
      return {
        type: 'file',
        name: fileObj.file_name || '',
        path: fileObj.file_path || fullPath,
        sha: fileObj.blob_id || '',
        encoding: fileObj.encoding || 'base64',
        content: fileObj.content || ''
      }
    }
    try {
      const encoded = path.split('/').map(encodeURIComponent).join('/')
      response = await fetch(`${api}/${encoded}?ref=${encodeURIComponent(activeBranch)}`, {
        headers: authHeaders(),
        cache: 'no-store'
      })
    } catch {
      throw new NotebookStoreError('network', `无法连接 ${providerLabel}，请检查网络后重试。`)
    }
    if (response.status === 404 && options.allowMissing) return null
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw await authOrRateLimitError(response)
      }
      if (response.status === 404) throw new NotebookStoreError('not-found', '文件不存在或无权访问。')
      throw new NotebookStoreError('github', `${providerLabel} 请求失败（HTTP ${response.status}）。`)
    }
    try {
      const parsed = await response.json()
      // Gitee returns [] when a requested file path does not exist.
      if ((provider === 'gitee' || provider === 'gitcode') && Array.isArray(parsed) && parsed.length === 0 && options.allowMissing) {
        return null
      }
      return parsed
    } catch {
      throw new NotebookStoreError('github', `${providerLabel} 返回了无法识别的数据。`)
    }
  }

  async function gitRequest(path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: object): Promise<unknown> {
    if (!gitApi) throw new NotebookStoreError('invalid', '请先设置 Git 仓库地址。')
    let response: Response
    try {
      response = await fetch(`${gitApi}/${path}`, {
        method,
        headers: authHeaders(!!body),
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store'
      })
    } catch {
      throw new NotebookStoreError('network', method === 'GET'
        ? `无法连接 ${providerLabel}，请检查网络后重试。`
        : `无法连接 ${providerLabel}。提交结果可能未知，请保留草稿并用相同内容重试。`)
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw await authOrRateLimitError(response)
      if (method === 'PATCH' && (response.status === 409 || response.status === 422)) {
        throw new NotebookStoreError('conflict', '同步期间远程分支发生变化，请保留草稿并重新检查后重试。')
      }
      if (response.status === 404) throw new NotebookStoreError('not-found', `仓库或 ${activeBranch} 分支不存在，或无权访问。`)
      throw new NotebookStoreError('github', `${providerLabel} 请求失败（HTTP ${response.status}）。请保留草稿后重试。`)
    }
    try { return await response.json() } catch {
      throw new NotebookStoreError('github', `${providerLabel} 返回了无法识别的数据；请保留草稿并用相同内容重试。`)
    }
  }

  async function readBranchHead(): Promise<string> {
    if (provider === 'github') {
      const ref = await gitRequest(`ref/heads/${encodeURIComponent(activeBranch)}`) as { object?: { sha?: string } }
      if (!ref.object?.sha || !/^[a-f0-9]{40}$/.test(ref.object.sha)) throw new NotebookStoreError('github', 'GitHub 返回的分支版本无效。')
      return ref.object.sha
    }
    const url = provider === 'gitlab'
      ? `${repoApi}/repository/branches/${encodeURIComponent(activeBranch)}`
      : `${repoApi}/branches/${encodeURIComponent(activeBranch)}`
    let res: Response
    try { res = await fetch(url, { headers: authHeaders(), cache: 'no-store' }) }
    catch { throw new NotebookStoreError('network', `无法连接 ${providerLabel}，请检查网络后重试。`) }
    if (res.status === 404 && activeBranch === 'main') {
      // Many Gitee / GitLab repos default to master.
      const fallbackUrl = provider === 'gitlab'
        ? `${repoApi}/repository/branches/master`
        : `${repoApi}/branches/master`
      const fallbackRes = await fetch(fallbackUrl, { headers: authHeaders(), cache: 'no-store' })
      if (fallbackRes.ok) {
        activeBranch = 'master'
        const b = await fallbackRes.json() as { commit?: { sha?: string; id?: string } }
        const sha = b?.commit?.sha || b?.commit?.id || ''
        if (/^[a-f0-9]{40}$/.test(sha)) return sha
      }
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw await authOrRateLimitError(res)
      throw new NotebookStoreError('not-found', `仓库或 ${activeBranch} 分支不存在，或无权访问。`)
    }
    const data = await res.json() as { commit?: { sha?: string; id?: string } }
    const sha = data?.commit?.sha || data?.commit?.id || ''
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new NotebookStoreError('github', `${providerLabel} 返回的分支版本无效。`)
    return sha
  }

  async function readRemoteIdentity(path: string): Promise<{ current: string; lastCommit?: string }> {
    const fileUrl = provider === 'gitlab'
      ? `${repoApi}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(activeBranch)}`
      : `${repoApi}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(activeBranch)}`
    let response: Response
    try { response = await fetch(fileUrl, { headers: authHeaders(), cache: 'no-store' }) }
    catch { throw new NotebookStoreError('network', `无法检查 ${providerLabel} 的远端文件，请保留本地数据后重试。`) }
    if (response.status === 404) return { current: '' }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝读取目标文件，请检查令牌权限。`)
      throw new NotebookStoreError('github', `无法检查 ${providerLabel} 的目标文件（HTTP ${response.status}）。`)
    }
    let data: unknown
    try { data = await response.json() } catch { throw new NotebookStoreError('github', `${providerLabel} 返回了无法识别的文件信息。`) }
    if ((provider === 'gitee' || provider === 'gitcode') && Array.isArray(data) && data.length === 0) return { current: '' }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new NotebookStoreError('conflict', `远端目标不是普通文件：${path}。`)
    const file = data as { type?: unknown; sha?: unknown; blob_id?: unknown; last_commit_id?: unknown }
    if (provider !== 'gitlab' && file.type !== 'file') throw new NotebookStoreError('conflict', `远端目标不是普通文件：${path}。`)
    const sha = provider === 'gitlab' ? file.blob_id : file.sha
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha)) throw new NotebookStoreError('github', `${providerLabel} 返回的文件版本无效：${path}。`)
    if (provider !== 'gitlab') return { current: sha.toLowerCase() }
    if (typeof file.last_commit_id !== 'string' || !/^[a-f0-9]{40}$/i.test(file.last_commit_id)) throw new NotebookStoreError('github', `无法确认 ${providerLabel} 文件的并发版本：${path}。`)
    return { current: sha.toLowerCase(), lastCommit: file.last_commit_id }
  }

  /** Inspect only allowlisted note paths for one target repository. */
  async function readCurrentFiles(paths: readonly string[]): Promise<Record<string, string | null>> {
    if (!token) throw new NotebookStoreError('auth', '请先连接目标仓库。')
    if (!Array.isArray(paths)) throw new NotebookStoreError('invalid', '同步路径无效。')
    const targetPaths = [...paths]
    const result: Record<string, string | null> = Object.create(null)
    for (const path of targetPaths) {
      checkMirrorPath(path)
      if (Object.hasOwn(result, path)) throw new NotebookStoreError('invalid', '同步列表包含重复路径。')
      result[path] = null
    }
    // Resolve main/master before probing non-GitHub providers.
    if (provider !== 'github' && targetPaths.length) await readBranchHead()
    for (const path of targetPaths) result[path] = (await readRemoteIdentity(path)).current || null
    return result
  }

  /** Read exact bytes for a previously existing, allowlisted note file. */
  async function readMirrorFileBytes(path: string): Promise<Uint8Array> {
    checkMirrorPath(path)
    if (!token) throw new NotebookStoreError('auth', '请先连接主仓库。')
    const data = await file(path.slice('docs/'.length))
    const source = data.encoding === 'base64' && typeof data.content === 'string'
      ? data : await gitRequest(`blobs/${encodeURIComponent(data.sha)}`) as GitHubFile
    const bytes = decodeBinaryBlob(source)
    if (await blobBytesSha(bytes) !== data.sha) throw new NotebookStoreError('conflict', '读取同步快照时文件版本不一致，请重试。')
    return bytes
  }

  /** Commit exact bytes to one target only if every expected version matches. */
  async function commitMirrorFiles(input: readonly MirrorFileChange[], expected: Record<string, string>): Promise<{ parent: string; head: string; files: Record<string, string> }> {
    if (!token) throw new NotebookStoreError('auth', '请先连接目标仓库。')
    if (!Array.isArray(input) || !input.length || !expected || typeof expected !== 'object') throw new NotebookStoreError('invalid', '同步列表无效。')
    const seen = new Set<string>()
    const changes: Array<{ path: string; bytes: Uint8Array | null; baseline: string; desired: string }> = []
    const files: Record<string, string> = Object.create(null)
    for (const change of input) {
      if (!change || typeof change !== 'object') throw new NotebookStoreError('invalid', '同步文件无效。')
      const path = checkMirrorPath(change.path)
      if (seen.has(path) || !Object.hasOwn(expected, path)) throw new NotebookStoreError('invalid', '同步版本缺失或路径重复。')
      seen.add(path)
      const baseline = expected[path]
      if (typeof baseline !== 'string' || (baseline !== '' && !/^[a-f0-9]{40}$/.test(baseline))) throw new NotebookStoreError('invalid', '目标文件版本无效。')
      const bytes = change.bytes
      if (bytes === null) checkMirrorDeletion(path, provider === 'github')
      else {
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_GITHUB_DOCUMENT_BYTES) throw new NotebookStoreError('invalid', '同步文件内容无效或超过 25 MiB。')
        if (/\/assets\//.test(path)) {
          try { validateAttachment({ path, bytes }) } catch (error) { throw new NotebookStoreError('invalid', error instanceof Error ? error.message : '图片附件无效。') }
        }
        if (path === 'docs/cabinets.json') {
          try { checkedCatalog(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
          catch { throw new NotebookStoreError('invalid', '书柜目录格式无效，未进行同步。') }
        }
      }
      // Snapshot the caller's mutable buffer before any asynchronous network work.
      const snapshot = bytes === null ? null : bytes.slice()
      changes.push({ path, bytes: snapshot, baseline, desired: '' })
    }
    for (const change of changes) {
      change.desired = change.bytes === null ? '' : await blobBytesSha(change.bytes)
      files[change.path] = change.desired
    }

    if (provider === 'github') {
      const parent = await readBranchHead()
      const commit = await gitRequest(`commits/${encodeURIComponent(parent)}`) as { tree?: { sha?: string } }
      const baseTree = commit?.tree?.sha
      if (!baseTree || !/^[a-f0-9]{40}$/.test(baseTree)) throw new NotebookStoreError('github', '无法读取目标仓库文件树。')
      const cache = new Map<string, Promise<GitTree>>()
      async function tree(sha: string): Promise<GitTree> {
        if (!cache.has(sha)) cache.set(sha, (async () => {
          const result = await gitRequest(`trees/${encodeURIComponent(sha)}`) as GitTree
          if (!Array.isArray(result?.tree) || result.truncated) throw new NotebookStoreError('github', '无法完整读取目标仓库文件树。')
          return result
        })())
        return cache.get(sha)!
      }
      async function find(path: string): Promise<GitTreeEntry | null> {
        const parts = path.split('/'); let current = baseTree!
        for (let i = 0; i < parts.length; i++) {
          const entry = (await tree(current)).tree.find(item => item.path === parts[i])
          if (!entry) return null
          if (i === parts.length - 1) return entry
          if (entry.type !== 'tree' || !entry.sha) throw new NotebookStoreError('conflict', `目标路径不是目录：${path}。`)
          current = entry.sha
        }
        return null
      }
      // An index removal means deleting the book as a unit. Compare the full
      // directory against this exact batch at the same parent tree; a new or
      // unknown chapter must block the deletion instead of being orphaned.
      const removals = new Map(changes.filter(change => change.bytes === null).map(change => [change.path, change]))
      for (const change of changes) {
        const match = /^docs\/notebooks\/([A-Za-z0-9_-]+)\/index\.md$/.exec(change.path)
        if (!match || change.bytes !== null) continue
        const directory = `docs/notebooks/${match[1]}`
        const dir = await find(directory)
        if (!dir) continue // idempotent retry when the whole directory is gone
        if (dir.type !== 'tree' || !dir.sha) throw new NotebookStoreError('conflict', `远端笔记本目录无效：${match[1]}。`)
        for (const entry of (await tree(dir.sha)).tree) {
          const fullPath = `${directory}/${entry.path}`
          if (entry.path === 'assets' || entry.path === 'files') {
            if (entry.type !== 'tree' || !entry.sha) throw new NotebookStoreError('conflict', `远端共享附件目录无效：${match[1]}。`)
            for (const asset of (await tree(entry.sha)).tree) {
              try {
                if (entry.path === 'assets') validateAttachmentPath(`${fullPath}/${asset.path}`)
                else validateDocumentPath(`${fullPath}/${asset.path}`)
              } catch { throw new NotebookStoreError('conflict', `远端附件目录含未识别内容：${match[1]}。`) }
              if (asset.type !== 'blob' || !['100644', '100755'].includes(asset.mode)) throw new NotebookStoreError('conflict', `远端附件目录含非普通文件：${match[1]}。`)
            }
            continue // Never delete a shared attachment.
          }
          const selected = removals.get(fullPath)
          if (!selected || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || entry.sha !== selected.baseline) {
            throw new NotebookStoreError('conflict', `远端笔记本内容已变化或含有未选择的文件：${match[1]}。`)
          }
        }
      }
      const pending: Array<{ change: typeof changes[number]; mode: string }> = []
      for (const change of changes) {
        const entry = await find(change.path)
        if (entry && (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !/^[a-f0-9]{40}$/.test(entry.sha))) throw new NotebookStoreError('conflict', `远端目标不是普通文件：${change.path}。`)
        const current = entry?.sha || ''
        if (current === change.desired) continue
        if (current && /\/(?:assets|files)\//.test(change.path)) throw new NotebookStoreError('conflict', `共享附件已存在不同内容：${change.path}。`)
        if (current !== change.baseline) throw new NotebookStoreError('conflict', `远端文件已发生变化：${change.path}。`)
        pending.push({ change, mode: entry?.mode || '100644' })
      }
      if (!pending.length) return { parent, head: parent, files }
      const entries: Array<{ path: string; mode: string; type: 'blob'; sha: string | null }> = []
      for (const { change, mode } of pending) {
        if (change.bytes === null) { entries.push({ path: change.path, mode, type: 'blob', sha: null }); continue }
        const blob = await gitRequest('blobs', 'POST', { content: encodeBytes(change.bytes), encoding: 'base64' }) as { sha?: string }
        if (blob.sha !== change.desired) throw new NotebookStoreError('github', `目标仓库返回的文件校验值不匹配：${change.path}。`)
        entries.push({ path: change.path, mode, type: 'blob', sha: blob.sha })
      }
      const createdTree = await gitRequest('trees', 'POST', { base_tree: baseTree, tree: entries }) as { sha?: string }
      if (!createdTree.sha || !/^[a-f0-9]{40}$/.test(createdTree.sha)) throw new NotebookStoreError('github', '无法创建目标仓库文件树。')
      const createdCommit = await gitRequest('commits', 'POST', { message: 'Sync paper notes', tree: createdTree.sha, parents: [parent] }) as { sha?: string }
      if (!createdCommit.sha || !/^[a-f0-9]{40}$/.test(createdCommit.sha)) throw new NotebookStoreError('github', '无法创建目标仓库提交。')
      await gitRequest(`refs/heads/${encodeURIComponent(activeBranch)}`, 'PATCH', { sha: createdCommit.sha, force: false })
      return { parent, head: createdCommit.sha, files }
    }

    const parent = await readBranchHead()
    let head = parent
    const pending: Array<{ change: typeof changes[number]; current: string; lastCommit?: string }> = []
    for (const change of changes) {
      const { current, lastCommit } = await readRemoteIdentity(change.path)
      if (current === change.desired) continue
      if (current && /\/(?:assets|files)\//.test(change.path)) throw new NotebookStoreError('conflict', `共享附件已存在不同内容：${change.path}。`)
      if (current !== change.baseline) throw new NotebookStoreError('conflict', `远端文件已发生变化：${change.path}。`)
      pending.push({ change, current, ...(lastCommit ? { lastCommit } : {}) })
    }
    if (provider === 'gitlab' && pending.length) {
      const actions = pending.map(({ change, current, lastCommit }) => ({
        action: change.bytes === null ? 'delete' : current ? 'update' : 'create', file_path: change.path,
        ...(change.bytes === null ? {} : { content: encodeBytes(change.bytes), encoding: 'base64' }),
        ...(current ? { last_commit_id: lastCommit } : {})
      }))
      let response: Response
      try { response = await fetch(`${repoApi}/repository/commits`, { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ branch: activeBranch, commit_message: 'Sync paper notes', actions }), cache: 'no-store' }) }
      catch { throw new NotebookStoreError('network', '目标仓库提交结果未知，请保留待同步数据并重试。') }
      if (!response.ok) {
        if ([400, 409, 422].includes(response.status)) throw new NotebookStoreError('conflict', '目标仓库内容已变化，请重新检查。')
        if ([401, 403].includes(response.status)) throw new NotebookStoreError('auth', `${providerLabel} 拒绝写入。`)
        throw new NotebookStoreError('github', `${providerLabel} 提交失败（HTTP ${response.status}）。`)
      }
      const result = await response.json() as { id?: string }
      head = result.id || await readBranchHead()
    } else if (provider !== 'gitlab') {
      for (const { change, current } of pending) {
        const url = `${repoApi}/contents/${change.path.split('/').map(encodeURIComponent).join('/')}`
        const body = { message: `Sync ${change.path}`, branch: activeBranch, ...(current ? { sha: current } : {}), ...(change.bytes === null ? {} : { content: encodeBytes(change.bytes) }) }
        let response: Response
        try {
          const requestUrl = change.bytes === null ? `${url}?sha=${encodeURIComponent(current)}&message=${encodeURIComponent(`Sync ${change.path}`)}&branch=${encodeURIComponent(activeBranch)}` : url
          response = await fetch(requestUrl, { method: change.bytes === null ? 'DELETE' : current ? 'PUT' : 'POST', headers: authHeaders(true), ...(change.bytes === null ? {} : { body: JSON.stringify(body) }), cache: 'no-store' })
        } catch { throw new NotebookStoreError('network', '部分文件可能已提交，请保留待同步数据并重试。') }
        if (!response.ok) {
          if ([409, 422].includes(response.status)) throw new NotebookStoreError('conflict', `远端文件已发生变化：${change.path}；部分文件可能已提交。`)
          if ([401, 403].includes(response.status)) throw new NotebookStoreError('auth', `${providerLabel} 拒绝写入；部分文件可能已提交。`)
          throw new NotebookStoreError('github', `${providerLabel} 提交失败（HTTP ${response.status}）；部分文件可能已提交。`)
        }
      }
      if (pending.length) head = await readBranchHead()
    }
    // Per-file provider APIs are not atomic. Confirm every path, including an
    // idempotently skipped one, before acknowledging the outbox. This catches
    // another client changing a path while a different file was being sent.
    for (const change of changes) {
      const actual = await readRemoteIdentity(change.path)
      if (actual.current !== change.desired) throw new NotebookStoreError('conflict', `远端文件在同步期间发生变化：${change.path}。部分文件可能已提交，请保留待同步记录。`)
    }
    return { parent, head, files }
  }

  async function prepareBatchChanges(newBooks: Notebook[], chapters: Chapter[], catalogChange?: CatalogVersion, pages: Page[] = [], attachments: NoteAttachment[] = [], documents: StoredDocumentFile[] = []) {
    if (!newBooks.length && !chapters.length && !pages.length && !catalogChange) throw new NotebookStoreError('invalid', '请至少选择一本新笔记本、一篇章节、书页或书柜目录。')

    // Snapshot all mutable inputs before hashing yields to the event loop, so
    // later edits cannot change the exact transaction currently being prepared.
    newBooks = newBooks.map(book => ({ ...book, ...(book.chapterOrder ? { chapterOrder: [...book.chapterOrder] } : {}) }))
    chapters = chapters.map(chapter => ({ ...chapter, ...(chapter.binaryBytes ? { binaryBytes: chapter.binaryBytes.slice() } : {}) }))
    pages = pages.map(page => ({ ...page, ...(page.binaryBytes ? { binaryBytes: page.binaryBytes.slice() } : {}) }))
    attachments = attachments.map(attachment => ({ ...attachment, bytes: attachment.bytes instanceof Uint8Array ? attachment.bytes.slice() : attachment.bytes }))
    documents = documents.map(document => ({ ...document, bytes: document.bytes instanceof Uint8Array ? document.bytes.slice() : document.bytes }))
    if (catalogChange) catalogChange = { sha: catalogChange.sha, catalog: checkedCatalog(catalogText(catalogChange.catalog)) }

    const docsByPath = new Map(documents.map(doc => [doc.path, doc.bytes]))
    const paths = new Set<string>()
    const changes: Array<{ path: string; content?: string; bytes?: Uint8Array; baseline: string; desired: string; mode?: string }> = []
    let catalog: CabinetCatalog | undefined
    if (catalogChange) {
      if (typeof catalogChange.sha !== 'string' || (catalogChange.sha !== '' && !/^[a-f0-9]{40}$/.test(catalogChange.sha))) throw new NotebookStoreError('invalid', '书柜目录版本号无效。')
      const content = catalogText(catalogChange.catalog)
      catalog = checkedCatalog(content)
      changes.push({ path: 'docs/cabinets.json', content, baseline: catalogChange.sha, desired: await blobSha(content) })
      paths.add('docs/cabinets.json')
    }
    for (const book of newBooks) {
      checkId(book.id)
      const title = checkTitle(book.title)
      const path = `docs/${ROOT}/${book.id}/index.md`
      if (paths.has(path)) throw new NotebookStoreError('invalid', '同步列表包含重复的笔记本。')
      paths.add(path)
      // For existing indexes never reconstruct the file: preserve all other user content.
      if (book.sha && typeof book.indexContent !== 'string') throw new NotebookStoreError('invalid', '缺少笔记本原始内容，请先恢复后再编辑简介。')
      const original = book.indexContent ?? `# ${title}\n`
      const withDescription = writeNotebookDescription(original, book.description ?? readNotebookDescription(original))
      const content = writeNotebookChapterOrder(writeNotebookChapterGroups(withDescription, book.chapterGroups), book.chapterOrder)
      // Validate even when this request only changes the description. Never
      // discover corrupt order metadata after a GitHub commit has been made.
      readNotebookChapterOrder(content)
      readNotebookChapterGroups(content)
      changes.push({ path, content, baseline: book.sha || '', desired: await blobSha(content) })
    }
    for (const chapter of chapters) {
      checkId(chapter.bookId); checkChapterId(chapter.id)
      if (typeof chapter.content !== 'string' || typeof chapter.sha !== 'string') {
        throw new NotebookStoreError('invalid', '章节内容或版本号无效。')
      }
      const ext = itemExt(chapter)
      const path = `docs/${ROOT}/${chapter.bookId}/${chapter.id}.${ext}`
      if (paths.has(path)) throw new NotebookStoreError('invalid', '同步列表包含重复的章节。')
      paths.add(path)
      if (BINARY_DOCUMENT_EXTENSIONS.has(ext)) {
        const bytes = chapter.filePath ? docsByPath.get(chapter.filePath) : undefined
        if (!(bytes instanceof Uint8Array) || !bytes.length) throw new NotebookStoreError('invalid', `缺少文档文件数据，无法同步：${chapter.title}`)
        if (bytes.length > MAX_GITHUB_DOCUMENT_BYTES) throw new NotebookStoreError('invalid', `文档超过 GitHub 单文件同步限制（25 MiB）：${chapter.title}`)
        changes.push({ path, bytes, baseline: chapter.sha, desired: await blobBytesSha(bytes) })
      } else {
        changes.push({ path, content: chapter.content, baseline: chapter.sha, desired: await blobSha(chapter.content) })
      }
    }
    for (const page of pages) {
      checkPageId(page.id)
      if (typeof page.content !== 'string' || typeof page.sha !== 'string') throw new NotebookStoreError('invalid', '书页内容或版本号无效。')
      const ext = itemExt(page)
      const path = `docs/pages/${page.id}.${ext}`
      if (paths.has(path)) throw new NotebookStoreError('invalid', '同步列表包含重复的书页。')
      paths.add(path)
      if (BINARY_DOCUMENT_EXTENSIONS.has(ext)) {
        const bytes = page.filePath ? docsByPath.get(page.filePath) : undefined
        if (!(bytes instanceof Uint8Array) || !bytes.length) throw new NotebookStoreError('invalid', `缺少文档文件数据，无法同步：${page.title}`)
        if (bytes.length > MAX_GITHUB_DOCUMENT_BYTES) throw new NotebookStoreError('invalid', `文档超过 GitHub 单文件同步限制（25 MiB）：${page.title}`)
        changes.push({ path, bytes, baseline: page.sha, desired: await blobBytesSha(bytes) })
      } else {
        changes.push({ path, content: page.content, baseline: page.sha, desired: await blobSha(page.content) })
      }
    }
    const attachmentDirectories = new Set([...chapters.map(chapter => `docs/${ROOT}/${chapter.bookId}/assets/`), ...(pages.length ? ['docs/pages/assets/'] : [])])
    for (const attachment of attachments) {
      try { validateAttachment(attachment) } catch (error) { throw new NotebookStoreError('invalid', error instanceof Error ? error.message : '图片附件无效。') }
      if (![...attachmentDirectories].some(dir => attachment.path.startsWith(dir))) throw new NotebookStoreError('invalid', '图片不属于本次同步的笔记。')
      if (paths.has(attachment.path)) throw new NotebookStoreError('invalid', '同步列表包含重复的图片附件。')
      paths.add(attachment.path)
      // Images use immutable random names. Reusing a name for different bytes
      // is always a conflict, even if a stale local cache carries a SHA.
      changes.push({ path: attachment.path, bytes: attachment.bytes, baseline: '', desired: await blobBytesSha(attachment.bytes) })
    }

    return { changes, catalog }
  }

  /** Build the exact note bytes syncBatch would submit, without network writes. */
  async function prepareMirrorBatch(newBooks: Notebook[], chapters: Chapter[], catalogChange?: CatalogVersion, pages: Page[] = [], attachments: NoteAttachment[] = [], documents: StoredDocumentFile[] = []): Promise<MirrorFileChange[]> {
    const { changes } = await prepareBatchChanges(newBooks, chapters, catalogChange, pages, attachments, documents)
    const encoder = new TextEncoder()
    return changes.map(change => ({ path: change.path, bytes: change.bytes ? change.bytes.slice() : encoder.encode(change.content || '') }))
  }

  async function syncBatch(newBooks: Notebook[], chapters: Chapter[], catalogChange?: CatalogVersion, pages: Page[] = [], attachments: NoteAttachment[] = [], documents: StoredDocumentFile[] = []): Promise<BatchResult> {
    if (!token) throw new NotebookStoreError('auth', '请先输入具有仓库内容写入权限的 GitHub 令牌。')
    const { changes, catalog } = await prepareBatchChanges(newBooks, chapters, catalogChange, pages, attachments, documents)

    // Non-GitHub providers (Gitee, GitLab, GitCode) commit via their native Contents / Commits APIs.
    if (provider !== 'github') {
      const parent = await readBranchHead()
      let head = parent
      // Inspect every destination before writing anything. Each repository has
      // its own baseline: an absent baseline must never authorize replacing a
      // different existing file. A matching desired blob is an idempotent
      // retry after an earlier request succeeded but its response was lost.
      const pending: Array<{ change: typeof changes[number]; current: string; lastCommit?: string }> = []
      for (const change of changes) {
        const { current, lastCommit } = await readRemoteIdentity(change.path)
        if (current === change.desired) continue
        if (current !== change.baseline.toLowerCase()) throw new NotebookStoreError('conflict', `远端文件已发生变化：${change.path}。请保留本机内容并检查该仓库。`)
        pending.push({ change, current, ...(lastCommit ? { lastCommit } : {}) })
      }
      if (provider === 'gitlab') {
        const actions = pending.map(({ change, current, lastCommit }) => {
          const base64 = change.bytes ? encodeBytes(change.bytes) : encodeBytes(new TextEncoder().encode(change.content || ''))
          return {
            action: current ? 'update' : 'create',
            file_path: change.path,
            content: base64,
            encoding: 'base64',
            ...(current ? { last_commit_id: lastCommit } : {})
          }
        })
        const res = actions.length ? await fetch(`${repoApi}/repository/commits`, {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            branch: activeBranch,
            commit_message: `Sync ${newBooks.length} notebook(s), ${chapters.length} chapter(s), ${pages.length} page(s)`,
            actions
          }),
          cache: 'no-store'
        }) : null
        if (res && !res.ok) {
          if (res.status === 401 || res.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝写入，请检查令牌权限。`)
          if (res.status === 400 || res.status === 409 || res.status === 422) throw new NotebookStoreError('conflict', `${providerLabel} 目标文件可能已变化，请保留草稿并重新检查后重试。`)
          throw new NotebookStoreError('github', `${providerLabel} 提交失败（HTTP ${res.status}）。`)
        }
        if (res) {
          const commitData = await res.json() as { id?: string }
          head = commitData.id || (await readBranchHead())
        }
      } else {
        // Gitee / GitCode REST API v5: create (POST) or update (PUT with sha) per file.
        for (const { change, current } of pending) {
          const relPath = change.path.split('/').map(encodeURIComponent).join('/')
          const contentUrl = `${repoApi}/contents/${relPath}`
          const base64 = change.bytes ? encodeBytes(change.bytes) : encodeBytes(new TextEncoder().encode(change.content || ''))
          const existingSha = current
          const method = existingSha ? 'PUT' : 'POST'
          const bodyPayload: Record<string, string> = {
            content: base64,
            message: `Sync ${change.path}`,
            branch: activeBranch,
            ...(existingSha ? { sha: existingSha } : {})
          }
          const res = await fetch(contentUrl, {
            method,
            headers: authHeaders(true),
            body: JSON.stringify(bodyPayload),
            cache: 'no-store'
          })
          if (!res.ok) {
            if (res.status === 401 || res.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝写入，请检查令牌权限。`)
            if (res.status === 409 || res.status === 422) throw new NotebookStoreError('conflict', `远程文件已发生变化：${change.path}。此前部分文件可能已提交；请保留草稿并重试。`)
            throw new NotebookStoreError('github', `${providerLabel} 提交失败（HTTP ${res.status}）。`)
          }
          const resultData = await res.json() as { commit?: { sha?: string } }
          if (resultData?.commit?.sha) head = resultData.commit.sha
        }
        if (head === parent) head = await readBranchHead()
      }
      const nextShaByPath = new Map(changes.map(c => [c.path, c.desired]))
      return {
        books: newBooks.map(book => ({ ...book, sha: nextShaByPath.get(`docs/${ROOT}/${book.id}/index.md`) || book.sha })),
        chapters: chapters.map(ch => ({ ...ch, sha: nextShaByPath.get(`docs/${ROOT}/${ch.bookId}/${ch.id}.${itemExt(ch)}`) || ch.sha })),
        pages: pages.map(p => ({ ...p, sha: nextShaByPath.get(`docs/pages/${p.id}.${itemExt(p)}`) || p.sha })),
        ...(catalog ? { catalog: { catalog, sha: nextShaByPath.get('docs/cabinets.json') || '' } } : {}),
        parent,
        head
      }
    }

    const ref = await gitRequest('ref/heads/main') as { object?: { sha?: string } }
    const parent = ref?.object?.sha
    if (!parent) throw new NotebookStoreError('github', '无法读取 main 分支版本，请保留草稿。')
    const commit = await gitRequest(`commits/${encodeURIComponent(parent)}`) as { tree?: { sha?: string } }
    const baseTree = commit?.tree?.sha
    if (!baseTree) throw new NotebookStoreError('github', '无法读取仓库文件树，请保留草稿。')

    const cache = new Map<string, Promise<GitTree>>()
    async function tree(sha: string): Promise<GitTree> {
      if (!cache.has(sha)) cache.set(sha, (async () => {
        const value = await gitRequest(`trees/${encodeURIComponent(sha)}`) as GitTree
        if (!Array.isArray(value?.tree) || value.truncated) {
          throw new NotebookStoreError('github', '无法完整读取仓库文件树，请保留草稿。')
        }
        return value
      })())
      return cache.get(sha)!
    }
    async function findPath(path: string): Promise<GitTreeEntry | null> {
      const parts = path.split('/')
      let treeSha = baseTree!
      for (let i = 0; i < parts.length; i++) {
        const entry = (await tree(treeSha)).tree.find(item => item.path === parts[i])
        if (!entry) return null
        if (i === parts.length - 1) return entry
        if (entry.type !== 'tree' || !entry.sha) throw new NotebookStoreError('conflict', '仓库目录结构已变化，请保留草稿并检查。')
        treeSha = entry.sha
      }
      return null
    }

    const newBookPaths = new Set(newBooks.map(book => `docs/${ROOT}/${book.id}/index.md`))
    for (const bookId of new Set(chapters.map(chapter => chapter.bookId))) {
      const indexPath = `docs/${ROOT}/${bookId}/index.md`
      if (!newBookPaths.has(indexPath)) {
        const index = await findPath(indexPath)
        if (!index || index.type !== 'blob' || !['100644', '100755'].includes(index.mode)) {
          throw new NotebookStoreError('conflict', `笔记本已不存在或目录已变化：${bookId}。请保留草稿并检查。`)
        }
      }
    }

    const pending: typeof changes = []
    for (const change of changes) {
      const existing = await findPath(change.path)
      if (existing && (existing.type !== 'blob' || !['100644', '100755'].includes(existing.mode))) {
        throw new NotebookStoreError('conflict', '远程路径不是普通文件，请保留草稿并检查。')
      }
      const current = existing?.sha || ''
      // A matching desired blob makes a retry after a lost response idempotent.
      if (current === change.desired) continue
      if (current !== change.baseline) {
        throw new NotebookStoreError('conflict', `远程文件已发生变化：${change.path}。请保留草稿并合并后重试。`)
      }
      change.mode = existing?.mode || '100644'
      pending.push(change)
    }

    let head = parent
    if (pending.length) {
      const treeEntries: Array<{ path: string; mode?: string; type: 'blob'; content?: string; sha?: string }> = []
      // Upload sequentially: base64 encoding many large images in parallel
      // can otherwise exceed the renderer's memory before any commit exists.
      for (const change of pending) {
        if (!change.bytes) { treeEntries.push({ path: change.path, mode: change.mode, type: 'blob', content: change.content }); continue }
        const blob = await gitRequest('blobs', 'POST', { content: encodeBytes(change.bytes), encoding: 'base64' }) as { sha?: string }
        if (blob.sha !== change.desired) throw new NotebookStoreError('github', 'GitHub 返回的图片版本与本地不一致，请保留草稿。')
        treeEntries.push({ path: change.path, mode: change.mode, type: 'blob', sha: blob.sha })
      }
      const createdTree = await gitRequest('trees', 'POST', {
        base_tree: baseTree,
        tree: treeEntries
      }) as { sha?: string }
      if (!createdTree?.sha) throw new NotebookStoreError('github', 'GitHub 未返回文件树版本，请保留草稿。')
      const summary = [
        newBooks.length ? `${newBooks.length} notebook${newBooks.length === 1 ? '' : 's'}` : '',
        chapters.length ? `${chapters.length} note${chapters.length === 1 ? '' : 's'}` : '',
        pages.length ? `${pages.length} page${pages.length === 1 ? '' : 's'}` : '',
        catalogChange ? 'cabinet catalog' : ''
      ].filter(Boolean).join(', ')
      const createdCommit = await gitRequest('commits', 'POST', {
        message: `Sync ${summary}`,
        tree: createdTree.sha,
        parents: [parent]
      }) as { sha?: string }
      if (!createdCommit?.sha) throw new NotebookStoreError('github', 'GitHub 未返回提交版本，请保留草稿。')
      await gitRequest('refs/heads/main', 'PATCH', { sha: createdCommit.sha, force: false })
      head = createdCommit.sha
    }
    const desiredByPath = new Map(changes.map(change => [change.path, change.desired]))
    return {
      parent, head,
      books: newBooks.map(book => {
        const original = book.indexContent ?? `# ${checkTitle(book.title)}\n`
        const withDescription = writeNotebookDescription(original, book.description ?? readNotebookDescription(original))
        const indexContent = writeNotebookChapterOrder(writeNotebookChapterGroups(withDescription, book.chapterGroups), book.chapterOrder)
        return { ...book, title: checkTitle(book.title), indexContent, chapterOrder: readNotebookChapterOrder(indexContent), chapterGroups: readNotebookChapterGroups(indexContent), sha: desiredByPath.get(`docs/${ROOT}/${book.id}/index.md`)! }
      }),
      chapters: chapters.map(chapter => {
        const ext = itemExt(chapter)
        const title = ext === 'md' ? titleFrom(chapter.content, titleFromEncodedId(chapter.id, 'c')) : (chapter.title || titleFromEncodedId(chapter.id, 'c'))
        return { ...chapter, title, sha: desiredByPath.get(`docs/${ROOT}/${chapter.bookId}/${chapter.id}.${ext}`)! }
      }),
      pages: pages.map(page => {
        const ext = itemExt(page)
        const title = ext === 'md' ? titleFrom(page.content, page.title || page.id) : (page.title || titleFromEncodedId(page.id, 'p'))
        return { ...page, title, sha: desiredByPath.get(`docs/pages/${page.id}.${ext}`)! }
      }),
      ...(catalog ? { catalog: { catalog, sha: desiredByPath.get('docs/cabinets.json')! } } : {})
    }
  }

  /** Delete only the exact files reviewed by the caller, in a single Git commit. */
  async function deleteBatch(books: BookDeletion[], chapters: Chapter[], pages: Page[] = []): Promise<{ parent: string; head: string; catalog?: CatalogVersion }> {
    if (!token) throw new NotebookStoreError('auth', '请先连接有仓库内容写入权限的 GitHub 令牌。')
    if (!books.length && !chapters.length && !pages.length) throw new NotebookStoreError('invalid', '请先选择要删除的笔记本、章节或书页。')

    const expected = new Map<string, string>()
    const selectedBooks = new Map<string, Map<string, string>>()
    const requireSha = (sha: string) => {
      if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new NotebookStoreError('invalid', '缺少有效的远端版本号，请刷新后重试。')
      return sha
    }
    const addExpected = (path: string, sha: string) => {
      if (expected.has(path)) throw new NotebookStoreError('invalid', '删除列表包含重复条目。')
      expected.set(path, requireSha(sha))
    }
    for (const item of books) {
      const bookId = checkId(item.book.id)
      if (selectedBooks.has(bookId) || !Array.isArray(item.chapters)) throw new NotebookStoreError('invalid', '删除列表包含重复或无效的笔记本。')
      const directory = `docs/${ROOT}/${bookId}`
      const files = new Map<string, string>()
      files.set('index.md', requireSha(item.book.sha))
      for (const chapter of item.chapters) {
        if (chapter.bookId !== bookId) throw new NotebookStoreError('invalid', '章节不属于所选笔记本。')
        const name = `${checkChapterId(chapter.id)}.${itemExt(chapter)}`
        if (files.has(name)) throw new NotebookStoreError('invalid', '删除列表包含重复章节。')
        files.set(name, requireSha(chapter.sha))
      }
      selectedBooks.set(bookId, files)
      for (const [name, sha] of files) addExpected(`${directory}/${name}`, sha)
    }
    for (const chapter of chapters) {
      const bookId = checkId(chapter.bookId)
      const chapterId = checkChapterId(chapter.id)
      if (selectedBooks.has(bookId)) throw new NotebookStoreError('invalid', '整本笔记和其中章节不能重复选择。')
      addExpected(`docs/${ROOT}/${bookId}/${chapterId}.${itemExt(chapter)}`, chapter.sha)
    }
    for (const page of pages) addExpected(`docs/pages/${checkPageId(page.id)}.${itemExt(page)}`, page.sha)

    if (provider !== 'github') {
      // A per-file API cannot safely prove that a whole directory has not
      // gained another chapter between enumeration and deletion. Refuse the
      // whole-book operation rather than orphaning unseen remote content.
      if (books.length) throw new NotebookStoreError('conflict', `${providerLabel} 暂不支持安全删除整本笔记本；请先检查远端并逐篇删除，数据未被修改。`)
      const parent = await readBranchHead()
      let head = parent
      const pending: Array<{ path: string; sha: string; lastCommit?: string }> = []
      for (const [path, sha] of expected) {
        const { current, lastCommit } = await readRemoteIdentity(path)
        // A previous delete may have succeeded before its response was lost.
        if (!current) continue
        if (current !== sha.toLowerCase()) throw new NotebookStoreError('conflict', `远端文件已发生变化：${path}。请保留本地数据并检查该仓库。`)
        pending.push({ path, sha: current, ...(lastCommit ? { lastCommit } : {}) })
      }
      if (provider === 'gitlab') {
        const actions = pending.map(({ path, lastCommit }) => ({ action: 'delete', file_path: path, last_commit_id: lastCommit }))
        const res = actions.length ? await fetch(`${repoApi}/repository/commits`, {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({
            branch: activeBranch,
            commit_message: `Delete ${books.length} notebook(s), ${chapters.length} chapter(s), ${pages.length} page(s)`,
            actions
          }),
          cache: 'no-store'
        }) : null
        if (res && !res.ok) {
          if (res.status === 401 || res.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝删除，请检查令牌权限。`)
          if (res.status === 400 || res.status === 409 || res.status === 422) throw new NotebookStoreError('conflict', `${providerLabel} 文件可能已变化，请保留本地数据并重新检查。`)
          throw new NotebookStoreError('github', `${providerLabel} 删除失败（HTTP ${res.status}）。`)
        }
        if (res) {
          const data = await res.json() as { id?: string }
          head = data.id || (await readBranchHead())
        }
      } else {
        for (const { path, sha } of pending) {
          const relPath = path.split('/').map(encodeURIComponent).join('/')
          const res = await fetch(`${repoApi}/contents/${relPath}?sha=${encodeURIComponent(sha)}&message=${encodeURIComponent(`Delete ${path}`)}&branch=${encodeURIComponent(activeBranch)}`, {
            method: 'DELETE',
            headers: authHeaders(true),
            cache: 'no-store'
          })
          if (!res.ok) {
            if (res.status === 401 || res.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝删除，请检查令牌权限。`)
            if (res.status === 409 || res.status === 422) throw new NotebookStoreError('conflict', `远端文件已发生变化：${path}。此前部分文件可能已删除；请保留本地数据并重试。`)
            throw new NotebookStoreError('github', `${providerLabel} 删除失败（HTTP ${res.status}）。此前部分文件可能已删除；请保留本地数据并重试。`)
          }
        }
        if (pending.length) head = await readBranchHead()
      }
      return { parent, head }
    }

    const ref = await gitRequest('ref/heads/main') as { object?: { sha?: string } }
    const parent = requireSha(ref?.object?.sha || '')
    const commit = await gitRequest(`commits/${encodeURIComponent(parent)}`) as { tree?: { sha?: string } }
    const baseTree = requireSha(commit?.tree?.sha || '')
    const cache = new Map<string, Promise<GitTree>>()
    async function tree(sha: string): Promise<GitTree> {
      if (!cache.has(sha)) cache.set(sha, (async () => {
        const value = await gitRequest(`trees/${encodeURIComponent(sha)}`) as GitTree
        if (!Array.isArray(value?.tree) || value.truncated) throw new NotebookStoreError('github', '无法完整读取远端目录，请保留本地内容。')
        return value
      })())
      return cache.get(sha)!
    }
    async function findPath(path: string): Promise<GitTreeEntry | null> {
      const parts = path.split('/')
      let current = baseTree
      for (let i = 0; i < parts.length; i++) {
        const entry = (await tree(current)).tree.find(item => item.path === parts[i])
        if (!entry) return null
        if (i === parts.length - 1) return entry
        if (entry.type !== 'tree' || !entry.sha) throw new NotebookStoreError('conflict', '远端目录结构已变化，请刷新后重试。')
        current = entry.sha
      }
      return null
    }
    const isRegularFile = (entry: GitTreeEntry) => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
    for (const [bookId, files] of selectedBooks) {
      const dir = await findPath(`docs/${ROOT}/${bookId}`)
      if (!dir || dir.type !== 'tree' || !dir.sha) throw new NotebookStoreError('conflict', `远端笔记本已发生变化：${bookId}。`)
      const entries = (await tree(dir.sha)).tree
      // Retain only the application's validated, immutable attachment folder;
      // another note may reference an image even after this book is deleted.
      const assetFolder = entries.find(entry => entry.path === 'assets')
      if (assetFolder) {
        if (assetFolder.type !== 'tree' || !assetFolder.sha) throw new NotebookStoreError('conflict', `图片目录无效：${bookId}。`)
        const assets = (await tree(assetFolder.sha)).tree
        for (const asset of assets) {
          try { validateAttachmentPath(`docs/${ROOT}/${bookId}/assets/${asset.path}`) } catch { throw new NotebookStoreError('conflict', `图片目录含未识别文件：${bookId}。`) }
          if (!isRegularFile(asset)) throw new NotebookStoreError('conflict', `图片目录含未识别文件：${bookId}。`)
        }
      }
      const markdownEntries = entries.filter(entry => entry !== assetFolder)
      // Never remove an unseen file, nested directory or newly added chapter.
      if (markdownEntries.length !== files.size || markdownEntries.some(entry => !isRegularFile(entry) || !files.has(entry.path) || files.get(entry.path) !== entry.sha)) {
        throw new NotebookStoreError('conflict', `远端笔记本内容已变化或含有未识别文件：${bookId}。请刷新并检查后重试。`)
      }
    }
    const deletions: Array<{ path: string; mode: string; type: 'blob'; sha: null }> = []
    for (const [path, sha] of expected) {
      const entry = await findPath(path)
      if (!entry || !isRegularFile(entry) || entry.sha !== sha) throw new NotebookStoreError('conflict', `远端文件已变化：${path}。请刷新并检查后重试。`)
      deletions.push({ path, mode: entry.mode, type: 'blob', sha: null })
    }

    let catalog: CabinetCatalog | undefined
    let catalogSha: string | undefined
    let catalogChange: { path: string; mode: string; type: 'blob'; content: string } | undefined
    if (selectedBooks.size || pages.length) {
      const entry = await findPath('docs/cabinets.json')
      if (entry) {
        if (!isRegularFile(entry)) throw new NotebookStoreError('conflict', '远端书柜目录不是普通文件，请检查后重试。')
        const blob = await gitRequest(`blobs/${encodeURIComponent(entry.sha)}`) as GitHubFile
        catalog = checkedCatalog(decode(blob))
        let changed = false
        for (const bookId of selectedBooks.keys()) {
          if (Object.prototype.hasOwnProperty.call(catalog.assignments, bookId)) { delete catalog.assignments[bookId]; changed = true }
        }
        for (const page of pages) {
          const key = `page_${page.id}`
          if (Object.prototype.hasOwnProperty.call(catalog.assignments, key)) { delete catalog.assignments[key]; changed = true }
        }
        if (changed) {
          const content = catalogText(catalog)
          catalogSha = await blobSha(content)
          catalogChange = { path: 'docs/cabinets.json', mode: entry.mode, type: 'blob', content }
        }
      }
    }
    const createdTree = await gitRequest('trees', 'POST', {
      base_tree: baseTree,
      tree: catalogChange ? [...deletions, catalogChange] : deletions
    }) as { sha?: string }
    if (!createdTree?.sha) throw new NotebookStoreError('github', 'GitHub 未返回文件树版本；请保留本地内容。')
    const createdCommit = await gitRequest('commits', 'POST', {
      message: `Delete ${books.length} notebook(s), ${chapters.length} chapter(s), ${pages.length} page(s)`, tree: createdTree.sha, parents: [parent]
    }) as { sha?: string }
    if (!createdCommit?.sha) throw new NotebookStoreError('github', 'GitHub 未返回提交版本；请保留本地内容。')
    await gitRequest('refs/heads/main', 'PATCH', { sha: createdCommit.sha, force: false })
    return { parent, head: createdCommit.sha, ...(catalog && catalogSha ? { catalog: { catalog, sha: catalogSha } } : {}) }
  }

  async function file(path: string): Promise<GitHubFile> {
    const result = await request(path) as GitHubFile
    if (!result || result.type !== 'file' || typeof result.sha !== 'string') {
      throw new NotebookStoreError('github', 'GitHub 返回的文件信息无效。')
    }
    return result
  }

  async function entries(path: string, allowMissing = false): Promise<GitHubEntry[]> {
    const result = await request(path, { allowMissing })
    if (result === null) return []
    if (!Array.isArray(result)) throw new NotebookStoreError('github', 'GitHub 返回的目录信息无效。')
    // The contents API returns at most 1,000 entries; never silently hide entries.
    if (result.length >= 1000) throw new NotebookStoreError('github', '目录文件过多，无法完整读取。')
    return result as GitHubEntry[]
  }

  async function readChapter(bookId: string, chapterId: string, ext = 'md'): Promise<Chapter> {
    checkId(bookId); checkChapterId(chapterId)
    const normalized = normalizeFileExt(ext)
    const data = await file(`${ROOT}/${bookId}/${chapterId}.${normalized}`)
    if (BINARY_DOCUMENT_EXTENSIONS.has(normalized)) {
      const source = data.encoding === 'base64' && typeof data.content === 'string' ? data : await gitRequest(`blobs/${encodeURIComponent(data.sha)}`) as GitHubFile
      const bytes = decodeBinaryBlob(source)
      const title = titleFromEncodedId(chapterId, 'c')
      return { bookId, id: chapterId, title, content: '', sha: data.sha, ext: normalized, fileName: `${title}.${normalized}`, fileSize: bytes.length, binaryBytes: bytes }
    }
    const content = await fileContent(data)
    const title = normalized === 'md' ? titleFrom(content, titleFromEncodedId(chapterId, 'c')) : titleFromEncodedId(chapterId, 'c')
    return { bookId, id: chapterId, title, content, sha: data.sha, ...(normalized === 'md' ? {} : { ext: normalized }) }
  }

  // A directory listing is enough for shelf counts; don't download every
  // Markdown body just to render a chapter badge.
  async function listChapterIds(bookId: string): Promise<string[]> {
    checkId(bookId)
    const list = await entries(`${ROOT}/${bookId}`)
    return list.flatMap(item => {
      if (item.type !== 'file' || item.name.toLowerCase() === 'index.md') return []
      const parsed = splitDocumentFileName(item.name)
      return parsed && parsed.id.toLowerCase() !== 'index' ? [parsed.id] : []
    })
  }

  async function readPage(id: string, ext = 'md'): Promise<Page> {
    checkPageId(id)
    const normalized = normalizeFileExt(ext)
    const data = await file(`pages/${id}.${normalized}`)
    if (BINARY_DOCUMENT_EXTENSIONS.has(normalized)) {
      const source = data.encoding === 'base64' && typeof data.content === 'string' ? data : await gitRequest(`blobs/${encodeURIComponent(data.sha)}`) as GitHubFile
      const bytes = decodeBinaryBlob(source)
      const title = titleFromEncodedId(id, 'p')
      return { id, title, content: '', sha: data.sha, ext: normalized, fileName: `${title}.${normalized}`, fileSize: bytes.length, binaryBytes: bytes }
    }
    const content = await fileContent(data)
    const title = normalized === 'md' ? titleFrom(content, titleFromEncodedId(id, 'p')) : titleFromEncodedId(id, 'p')
    return { id, title, content, sha: data.sha, ...(normalized === 'md' ? {} : { ext: normalized }) }
  }

  // Contents may omit base64 for files over 1 MB; Git blobs still provide it.
  async function fileContent(data: GitHubFile): Promise<string> {
    if (data.encoding === 'base64' && typeof data.content === 'string') return decode(data)
    if (!/^[a-f0-9]{40}$/.test(data.sha)) throw new NotebookStoreError('github', 'GitHub 返回的文件版本号无效。')
    return decode(await gitRequest(`blobs/${encodeURIComponent(data.sha)}`) as GitHubFile)
  }

  async function readAttachment(path: string): Promise<NoteAttachment> {
    try { validateAttachmentPath(path) } catch { throw new NotebookStoreError('invalid', '图片附件路径无效。') }
    const data = await file(path.slice('docs/'.length))
    if (!/^[a-f0-9]{40}$/.test(data.sha)) throw new NotebookStoreError('github', 'GitHub 返回的图片版本无效。')
    const source = data.encoding === 'base64' && typeof data.content === 'string' ? data : await gitRequest(`blobs/${encodeURIComponent(data.sha)}`) as GitHubFile
    const attachment = { path, bytes: decodeBytes(source), sha: data.sha }
    try { validateAttachment(attachment) } catch (error) { throw new NotebookStoreError('invalid', error instanceof Error ? error.message : '图片附件无效。') }
    if (await blobBytesSha(attachment.bytes) !== data.sha) throw new NotebookStoreError('github', '图片校验失败，请重试。')
    return attachment
  }

  return {
    setToken(value: string): void { token = value.trim() },
    clearToken(): void { token = '' },
    async verifyRepository(): Promise<void> {
      if (!repoApi) throw new NotebookStoreError('invalid', '请先设置 Git 仓库地址。')
      let response: Response
      try {
        response = await fetch(repoApi, { headers: authHeaders(), cache: 'no-store' })
      } catch { throw new NotebookStoreError('network', `无法连接 ${providerLabel}，请检查网络后重试。`) }
      if (!response.ok) {
        if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
          throw new NotebookStoreError('auth', `${providerLabel} 匿名访问已达每小时上限（60 次），请稍后重试或连接个人令牌。`)
        }
        if (response.status === 401 || response.status === 403) throw new NotebookStoreError('auth', `${providerLabel} 拒绝访问，请检查令牌权限。`)
        if (response.status === 404) throw new NotebookStoreError('not-found', '仓库不存在或无权访问，请检查仓库地址和令牌。')
        throw new NotebookStoreError('github', `${providerLabel} 请求失败（HTTP ${response.status}）。`)
      }
    },
    async readHead(): Promise<string> {
      return readBranchHead()
    },
    async readIndexIdentity(bookId: string): Promise<{ current: string }> {
      checkId(bookId)
      // Identity requests use repository-relative paths, unlike request(),
      // which is already rooted at docs. Resolve the branch before probing
      // providers that may use master as their default branch.
      if (provider !== 'github') await readBranchHead()
      return readRemoteIdentity(`docs/${ROOT}/${bookId}/index.md`)
    },
    readCurrentFiles,
    readMirrorFileBytes,
    commitMirrorFiles,
    prepareMirrorBatch,
    syncBatch,
    readAttachment,
    deleteBatch,
    async readCatalog(snapshot = true): Promise<CatalogVersion> {
      if (snapshot) {
        return { catalog: defaultCatalog(), sha: '' }
      }
      const data = await request('cabinets.json', { allowMissing: true }) as GitHubFile | null
      if (data === null) return { catalog: defaultCatalog(), sha: '' }
      if (data.type !== 'file' || typeof data.sha !== 'string') throw new NotebookStoreError('github', 'GitHub 返回的书柜文件信息无效。')
      return { catalog: checkedCatalog(decode(data)), sha: data.sha }
    },
    async listNotebooks(): Promise<Notebook[]> {
      const list = await entries(ROOT, true)
      const books = list.filter(item => item.type === 'dir' && ID.test(item.name))
      const found = await Promise.all(books.map(async item => {
        let data: GitHubFile
        try { data = await file(`${ROOT}/${item.name}/index.md`) }
        catch (error) {
          if (!(error instanceof NotebookStoreError) || error.code !== 'not-found') throw error
          // Deleting a book keeps its shared images; its assets-only directory
          // is not a notebook and must not break the rest of the library.
          const remaining = await entries(`${ROOT}/${item.name}`)
          if (remaining.length !== 1 || remaining[0].type !== 'dir' || remaining[0].name !== 'assets') throw error
          const assets = await entries(`${ROOT}/${item.name}/assets`)
          if (!assets.length || assets.some(asset => {
            if (asset.type !== 'file') return true
            try { validateAttachmentPath(`docs/${ROOT}/${item.name}/assets/${asset.name}`); return false } catch { return true }
          })) throw error
          return null
        }
        const content = decode(data)
        return { id: item.name, title: titleFrom(content, item.name), sha: data.sha, description: readNotebookDescription(content), indexContent: content, chapterOrder: readNotebookChapterOrder(content), chapterGroups: readNotebookChapterGroups(content) }
      }))
      return found.filter((book): book is Notebook => book !== null)
    },
    async listChapters(bookId: string): Promise<Chapter[]> {
      checkId(bookId)
      const list = await entries(`${ROOT}/${bookId}`)
      const items = list.flatMap(item => {
        if (item.type !== 'file' || item.name.toLowerCase() === 'index.md') return []
        const parsed = splitDocumentFileName(item.name)
        return parsed && parsed.id.toLowerCase() !== 'index' ? [parsed] : []
      })
      return Promise.all(items.map(item => readChapter(bookId, item.id, item.ext)))
    },
    listChapterIds,
    async listPages(): Promise<Page[]> {
      const list = await entries('pages', true)
      const pages = list.flatMap(item => {
        if (item.type !== 'file') return []
        const parsed = splitDocumentFileName(item.name)
        return parsed ? [parsed] : []
      })
      return Promise.all(pages.map(item => readPage(item.id, item.ext)))
    },
    readChapter,
    readPage,
  }
}
