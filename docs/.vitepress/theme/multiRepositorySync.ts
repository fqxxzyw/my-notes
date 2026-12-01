import { namespaceKey, normalizeRepository } from './repository'

/** A retryable, device-local outbox. Credentials are deliberately excluded. */
export type MirrorChangeInput =
  | { path: string; kind: 'text'; content: string }
  | { path: string; kind: 'attachment'; reference: string; sha: string }
  | { path: string; kind: 'delete' }
export type MirrorChange = MirrorChangeInput & { desiredSha: string }
export type MirrorStatus = 'pending' | 'failed' | 'conflict' | 'complete'
export type MirrorJob = { id: string; changes: MirrorChange[]; targets: Record<string, { status: MirrorStatus; reason?: string }>; gate?: { repository: string; confirmed: boolean }; fullSnapshot?: boolean }
type Journal = { version: 1; baselines: Record<string, Record<string, string>>; jobs: MirrorJob[]; bootstrapped?: Record<string, boolean> }
export type MirrorJournalStorage = { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> }
type LockManagerLike = { request<T>(name: string, options: { mode: 'exclusive'; ifAvailable: true }, callback: (lock: unknown | null) => Promise<T>): Promise<T> }
type MaterializedChange = { path: string; kind: 'text' | 'attachment' | 'delete'; content?: string; bytes?: Uint8Array; desiredSha: string }
export type MirrorTransport = {
  /** Return a Git blob SHA or empty string for each path; never omit an entry. */
  readCurrent: (repository: string, paths: string[]) => Promise<Record<string, string>>
  /** Must reject unless every path still matches expected; never force a write. */
  commit: (repository: string, changes: MaterializedChange[], expected: Record<string, string>) => Promise<void>
  /** Read persisted bytes referenced by the queued job (not a live editor buffer). */
  loadAttachment: (reference: string) => Promise<Uint8Array | null>
}

const shaPattern = /^[a-f0-9]{40}$/
function validSha(sha: unknown): sha is string { return typeof sha === 'string' && (sha === '' || shaPattern.test(sha)) }
function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024) return false
  return path === 'docs/cabinets.json' ||
    /^docs\/(?:notebooks\/[A-Za-z0-9_-]+|pages)\/[A-Za-z0-9_-]{1,251}\.(?:md|txt|pdf|doc|docx|ppt|pptx|xls|xlsx|csv|rtf)$/u.test(path) ||
    /^docs\/(?:notebooks\/[A-Za-z0-9_-]+|pages)\/assets\/[a-f0-9]{32}\.(?:png|jpg|gif|webp)$/u.test(path) ||
    /^docs\/(?:notebooks\/[A-Za-z0-9_-]+|pages)\/files\/[a-f0-9]{32}\.(?:pdf|doc|docx|ppt|pptx|xls|xlsx|csv|rtf)$/u.test(path)
}
function validReference(path: unknown): path is string {
  return typeof path === 'string' && (/^docs\/(?:notebooks\/[A-Za-z0-9_-]+|pages)\/assets\/[a-f0-9]{32}\.(?:png|jpg|gif|webp)$/u.test(path) ||
    /^docs\/(?:notebooks\/[A-Za-z0-9_-]+|pages)\/files\/[a-f0-9]{32}\.(?:pdf|doc|docx|ppt|pptx|xls|xlsx|csv|rtf)$/u.test(path))
}
function requirePath(path: string) { if (!validPath(path)) throw new Error('同步路径无效。') }
function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }

/** Git blob SHA identifies the actual content independently of repository. */
export async function mirrorBlobSha(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('无法计算内容版本。')
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`)
  const data = new Uint8Array(header.length + bytes.length)
  data.set(header); data.set(bytes, header.length)
  const digest = await crypto.subtle.digest('SHA-1', data)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Compare a current primary snapshot against one destination's last confirmed state. */
export async function computeMirrorReconciliation(snapshot: readonly MirrorChangeInput[], baseline: Readonly<Record<string, string>>): Promise<MirrorChangeInput[]> {
  const desired = new Map<string, { change: MirrorChangeInput; sha: string }>()
  for (const change of copy(snapshot)) {
    requirePath(change.path)
    if (desired.has(change.path) || change.kind === 'delete') throw new Error('同步快照包含无效或重复路径。')
    const sha = change.kind === 'text' ? await mirrorBlobSha(new TextEncoder().encode(change.content)) : change.sha
    if (!shaPattern.test(sha) || (change.kind === 'attachment' && !validReference(change.reference))) throw new Error('同步快照版本无效。')
    desired.set(change.path, { change, sha })
  }
  const changes: MirrorChangeInput[] = []
  for (const [path, sha] of Object.entries(baseline)) {
    requirePath(path)
    if (!validSha(sha)) throw new Error('目标仓库的同步基线无效。')
  }
  for (const [path, item] of desired) if ((baseline[path] || '') !== item.sha) changes.push(item.change)
  for (const [path, sha] of Object.entries(baseline)) {
    if (sha && !desired.has(path) && path !== 'docs/cabinets.json' && !/\/(?:assets|files)\//.test(path)) changes.push({ path, kind: 'delete' })
  }
  return changes
}

/** IndexedDB stores large snapshots without silently falling back to localStorage. */
export function createIndexedDBMirrorStorage(factory: IDBFactory | undefined = globalThis.indexedDB): MirrorJournalStorage {
  let opened: Promise<IDBDatabase> | undefined
  function open(): Promise<IDBDatabase> {
    if (!factory) return Promise.reject(new Error('当前环境不支持 IndexedDB，无法安全保存多仓库同步任务。'))
    if (opened) return opened
    opened = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest
      try { request = factory.open('paper-notes-mirror-outbox-v1', 1) }
      catch { reject(new Error('无法打开多仓库同步存储，请检查本机权限。')); return }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('journals')) request.result.createObjectStore('journals')
      }
      request.onerror = () => reject(new Error('无法打开多仓库同步存储，请检查本机权限。'))
      request.onblocked = () => reject(new Error('多仓库同步存储被其他窗口占用。'))
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => { db.close(); opened = undefined }
        resolve(db)
      }
    }).catch(error => { opened = undefined; throw error })
    return opened
  }
  async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction, request: IDBRequest<T>
      try { tx = db.transaction('journals', mode); request = run(tx.objectStore('journals')) }
      catch { reject(new Error('无法访问多仓库同步存储。')); return }
      let result: T
      request.onsuccess = () => { result = request.result }
      tx.oncomplete = () => resolve(result)
      tx.onerror = tx.onabort = () => reject(new Error('无法保存或读取多仓库同步记录，请检查存储空间和权限。'))
    })
  }
  return {
    async getItem(key) {
      const value = await transaction('readonly', store => store.get(key))
      if (value === undefined) return null
      if (typeof value !== 'string') throw new Error('多仓库同步记录损坏，请保留本地数据。')
      return value
    },
    async setItem(key, value) { await transaction('readwrite', store => store.put(value, key)) }
  }
}

export function createMultiRepositorySyncJournal(storage: MirrorJournalStorage, workspace: string, locks: LockManagerLike | undefined = globalThis.navigator?.locks) {
  const key = namespaceKey('paper-notes-mirror-outbox:v1', workspace)
  async function exclusive<T>(action: () => Promise<T>): Promise<T> {
    // A JavaScript mutex is not shared by browser windows. Without a shared
    // lock there is no safe read-modify-write of the outbox in localStorage.
    if (!locks || typeof locks.request !== 'function') throw new Error('当前环境不支持跨窗口同步锁，已停止同步以保护数据。')
    return locks.request(key, { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) throw new Error('该工作区正在其他窗口同步，请稍候重试。')
      return action()
    })
  }
  async function read(): Promise<Journal> {
    const raw = await storage.getItem(key)
    if (raw === null) return { version: 1, baselines: {}, jobs: [] }
    let state: Journal
    try { state = JSON.parse(raw) as Journal } catch { throw new Error('多仓库同步记录损坏，请保留本地数据。') }
    if (state?.version !== 1 || !state.baselines || typeof state.baselines !== 'object' || !Array.isArray(state.jobs)) throw new Error('多仓库同步记录损坏，请保留本地数据。')
    // Invalid or ambiguous stored data must never become an empty baseline.
    for (const [repo, paths] of Object.entries(state.baselines)) {
      if (normalizeRepository(repo) !== repo || !paths || typeof paths !== 'object') throw new Error('多仓库同步记录损坏，请保留本地数据。')
      for (const [path, sha] of Object.entries(paths)) if (!validPath(path) || !validSha(sha)) throw new Error('多仓库同步记录损坏，请保留本地数据。')
    }
    const jobIds = new Set<string>()
    for (const job of state.jobs) {
      if (!job || typeof job.id !== 'string' || !job.id || jobIds.has(job.id) || !Array.isArray(job.changes) || !job.changes.length || !job.targets || typeof job.targets !== 'object' || !Object.keys(job.targets).length) throw new Error('多仓库同步记录损坏，请保留本地数据。')
      jobIds.add(job.id)
      if (job.gate && (normalizeRepository(job.gate.repository) !== job.gate.repository || typeof job.gate.confirmed !== 'boolean')) throw new Error('多仓库同步记录损坏，请保留本地数据。')
      if (job.fullSnapshot !== undefined && typeof job.fullSnapshot !== 'boolean') throw new Error('多仓库同步记录损坏，请保留本地数据。')
      const paths = new Set<string>()
      for (const change of job.changes) {
        if (!validPath(change.path) || paths.has(change.path) || !validSha(change.desiredSha) ||
          (change.kind !== 'delete' && !change.desiredSha) ||
          (change.kind === 'text' && typeof change.content !== 'string') ||
          (change.kind === 'attachment' && (!validReference(change.reference) || !shaPattern.test(change.sha) || change.desiredSha !== change.sha)) ||
          (change.kind === 'delete' && change.desiredSha !== '') || !['text', 'attachment', 'delete'].includes(change.kind)) throw new Error('多仓库同步记录损坏，请保留本地数据。')
        paths.add(change.path)
      }
      for (const [repo, target] of Object.entries(job.targets)) if (normalizeRepository(repo) !== repo || !target || !['pending', 'failed', 'conflict', 'complete'].includes(target.status)) throw new Error('多仓库同步记录损坏，请保留本地数据。')
    }
    if (state.bootstrapped !== undefined) {
      if (!state.bootstrapped || typeof state.bootstrapped !== 'object') throw new Error('多仓库同步记录损坏，请保留本地数据。')
      for (const [repo, value] of Object.entries(state.bootstrapped)) if (normalizeRepository(repo) !== repo || value !== true) throw new Error('多仓库同步记录损坏，请保留本地数据。')
    }
    return state
  }
  async function save(state: Journal) { await storage.setItem(key, JSON.stringify(state)) }
  async function update(id: string, repo: string, status: MirrorStatus, reason?: string, baselines?: Record<string, string>) {
    // Reload after every asynchronous operation so another queued job is not
    // accidentally replaced by an older in-memory copy.
    const state = await read()
    const job = state.jobs.find(item => item.id === id)
    if (!job?.targets[repo]) throw new Error('待同步记录已变化，请重试。')
    job.targets[repo] = reason ? { status, reason } : { status }
    if (baselines) state.baselines[repo] = { ...(state.baselines[repo] || {}), ...baselines }
    if (job.fullSnapshot && status === 'complete') state.bootstrapped = { ...(state.bootstrapped || {}), [repo]: true }
    await save(state)
  }

  async function enqueue(changesInput: readonly MirrorChangeInput[], targetsInput: readonly string[], options: { gateRepository?: string; fullSnapshot?: boolean } = {}): Promise<string> {
    // Capture strings and attachment references before awaiting hashing.
    const inputs = copy(changesInput) as MirrorChangeInput[]
    const targets = [...new Set(targetsInput.map(normalizeRepository))]
    const gateRepository = options.gateRepository ? normalizeRepository(options.gateRepository) : ''
    if (gateRepository && targets.includes(gateRepository)) throw new Error('主仓库不能同时作为镜像目标。')
    if (!targets.length || !inputs.length) throw new Error('请先选择仓库和要同步的内容。')
    const seen = new Set<string>()
    const changes: MirrorChange[] = []
    for (const change of inputs) {
      requirePath(change.path)
      if (seen.has(change.path)) throw new Error('同步内容包含重复路径。')
      seen.add(change.path)
      if (change.kind === 'text') {
        if (typeof change.content !== 'string') throw new Error('笔记内容无效。')
        changes.push({ ...change, desiredSha: await mirrorBlobSha(new TextEncoder().encode(change.content)) })
      } else if (change.kind === 'attachment') {
        if (!validReference(change.reference) || !shaPattern.test(change.sha)) throw new Error('附件引用或版本无效。')
        changes.push({ ...change, desiredSha: change.sha })
      } else if (change.kind === 'delete') changes.push({ ...change, desiredSha: '' })
      else throw new Error('同步类型无效。')
    }
    return exclusive(async () => {
      const state = await read()
      const id = crypto.randomUUID()
      state.jobs.push({ id, changes, targets: Object.fromEntries(targets.map(repo => [repo, { status: 'pending' as const }])), ...(gateRepository ? { gate: { repository: gateRepository, confirmed: false } } : {}), ...(options.fullSnapshot ? { fullSnapshot: true } : {}) })
      // No remote side effect happens unless this durable write succeeds.
      await save(state)
      return id
    })
  }

  async function seedBaseline(repository: string, verified: Record<string, string>) {
    const repo = normalizeRepository(repository)
    const snapshot = copy(verified)
    await exclusive(async () => {
      const state = await read()
      for (const [path, sha] of Object.entries(snapshot)) {
        requirePath(path)
        if (!validSha(sha)) throw new Error('远端版本无效。')
        if (Object.hasOwn(state.baselines[repo] || {}, path)) throw new Error('已有同步基线，不能覆盖。')
        if (state.jobs.some(job => job.targets[repo]?.status !== undefined && job.targets[repo].status !== 'complete' && job.changes.some(change => change.path === path))) throw new Error('该文件还有待同步记录，不能替换基线。')
      }
      state.baselines[repo] = { ...(state.baselines[repo] || {}), ...snapshot }
      await save(state)
    })
  }

  async function pendingFor(repository: string): Promise<number> {
    const repo = normalizeRepository(repository)
    return (await read()).jobs.filter(job => job.targets[repo] && job.targets[repo].status !== 'complete').length
  }
  async function needsBootstrap(repository: string): Promise<boolean> {
    const repo = normalizeRepository(repository)
    return !(await read()).bootstrapped?.[repo]
  }

  async function baselinesFor(repository: string): Promise<Record<string, string>> {
    const repo = normalizeRepository(repository)
    return copy((await read()).baselines[repo] || {})
  }

  // The primary contains no note paths to mirror. Existing target files are
  // still treated as unknown on later writes, so they cannot be overwritten.
  async function markEmptyBootstrap(repository: string): Promise<void> {
    const repo = normalizeRepository(repository)
    await exclusive(async () => {
      const state = await read()
      if (state.jobs.some(job => job.targets[repo] && job.targets[repo].status !== 'complete')) throw new Error('该仓库仍有待同步任务。')
      state.bootstrapped = { ...(state.bootstrapped || {}), [repo]: true }
      await save(state)
    })
  }

  async function run(id: string, transport: MirrorTransport): Promise<MirrorJob> {
    return exclusive(async () => {
      const initial = await read()
      const job = initial.jobs.find(item => item.id === id)
      if (!job) throw new Error('待同步记录不存在。')
      const changes = copy(job.changes)
      // Validate persisted bodies even when the remote already has a matching
      // SHA: corrupt metadata must not silently mark different text complete.
      for (const change of changes) {
        if (change.kind === 'text' && await mirrorBlobSha(new TextEncoder().encode(change.content)) !== change.desiredSha) throw new Error('待同步正文校验失败，请保留本地数据。')
      }
      if (job.gate && !job.gate.confirmed) {
        // The primary operation may have failed or the app may have closed
        // before recording its result. Never transmit its snapshot to other
        // repositories unless the primary is observed at the desired content.
        const paths = changes.map(change => change.path)
        const current = await transport.readCurrent(job.gate.repository, paths)
        if (changes.some(change => !Object.hasOwn(current, change.path) || current[change.path] !== change.desiredSha)) return copy(job)
        const latest = await read()
        const gateJob = latest.jobs.find(item => item.id === id)
        if (!gateJob?.gate || gateJob.gate.repository !== job.gate.repository) throw new Error('待同步记录已变化，请重试。')
        gateJob.gate.confirmed = true
        await save(latest)
      }
      for (const repo of Object.keys(job.targets)) {
        let currentState = await read()
        const currentJob = currentState.jobs.find(item => item.id === id)
        if (!currentJob?.targets[repo]) throw new Error('待同步记录已变化，请重试。')
        if (currentJob.targets[repo].status === 'complete') continue
        const index = currentState.jobs.findIndex(item => item.id === id)
        if (currentState.jobs.slice(0, index).some(item => item.targets[repo] && item.targets[repo].status !== 'complete')) {
          await update(id, repo, 'pending', '请先完成此仓库较早的同步任务。')
          continue
        }
        try {
          const paths = changes.map(change => change.path)
          const current = await transport.readCurrent(repo, paths)
          if (paths.some(path => !Object.hasOwn(current, path) || !validSha(current[path]))) throw new Error('无法确认远端文件版本。')
          currentState = await read()
          const base = currentState.baselines[repo] || {}
          const conflict = changes.find(change => current[change.path] !== change.desiredSha && current[change.path] !== (base[change.path] || ''))
          if (conflict) { await update(id, repo, 'conflict', `远端文件已变化：${conflict.path}`); continue }
          const pending = changes.filter(change => current[change.path] !== change.desiredSha)
          const materialized: MaterializedChange[] = []
          for (const change of pending) {
            if (change.kind === 'text') {
              materialized.push({ path: change.path, kind: change.kind, content: change.content, desiredSha: change.desiredSha })
            } else if (change.kind === 'attachment') {
              const loaded = await transport.loadAttachment(change.reference)
              if (!(loaded instanceof Uint8Array)) throw new Error('待同步附件缺失或已改变。')
              const bytes = loaded.slice()
              if (await mirrorBlobSha(bytes) !== change.desiredSha) throw new Error('待同步附件缺失或已改变。')
              materialized.push({ path: change.path, kind: change.kind, bytes, desiredSha: change.desiredSha })
            } else materialized.push({ path: change.path, kind: change.kind, desiredSha: '' })
          }
          if (materialized.length) await transport.commit(repo, materialized, current)
          const confirmed = materialized.length ? await transport.readCurrent(repo, paths) : current
          if (changes.some(change => !Object.hasOwn(confirmed, change.path) || confirmed[change.path] !== change.desiredSha)) throw new Error('未能确认远端同步结果。')
          await update(id, repo, 'complete', undefined, Object.fromEntries(changes.map(change => [change.path, change.desiredSha])))
        } catch (error) {
          // Do not store arbitrary transport errors: they may contain tokens.
          await update(id, repo, 'failed', error instanceof Error && /附件缺失或已改变|正文校验失败/.test(error.message) ? error.message : '同步失败，请检查连接或远端状态后重试。')
        }
      }
      const result = (await read()).jobs.find(item => item.id === id)
      if (!result) throw new Error('待同步记录不存在。')
      return copy(result)
    })
  }

  // User-requested recovery only: an unconfirmed snapshot was never sent to
  // any target. Removing it does not modify a repository or local drafts.
  async function discardUnconfirmed(ids: readonly string[]): Promise<void> {
    await exclusive(async () => {
      const state = await read()
      const requested = new Set(ids)
      if (!requested.size) return
      for (const id of requested) {
        const job = state.jobs.find(item => item.id === id)
        if (!job?.gate || job.gate.confirmed || Object.values(job.targets).some(target => target.status !== 'pending')) {
          throw new Error('同步记录状态已变化，请重新检查。')
        }
      }
      state.jobs = state.jobs.filter(job => !requested.has(job.id))
      await save(state)
    })
  }
  async function list(): Promise<MirrorJob[]> { return copy((await read()).jobs) }
  async function clearCompleted(id: string) {
    await exclusive(async () => {
      const state = await read()
      const job = state.jobs.find(item => item.id === id)
      if (!job || Object.values(job.targets).some(target => target.status !== 'complete')) throw new Error('仍有仓库未完成同步，无法清除记录。')
      state.jobs = state.jobs.filter(item => item.id !== id)
      await save(state)
    })
  }
  return { enqueue, seedBaseline, pendingFor, needsBootstrap, baselinesFor, markEmptyBootstrap, run, list, clearCompleted, discardUnconfirmed }
}
