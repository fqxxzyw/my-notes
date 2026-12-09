import { namespaceKey, normalizeRepository } from './repository'

/** Additional targets belong to one local workspace, not to a user account. */
type TargetStorage = Pick<Storage, 'getItem' | 'setItem'>

function storageOrThrow(storage?: TargetStorage): TargetStorage {
  if (storage) return storage
  if (typeof localStorage === 'undefined') throw new Error('本机存储不可用，无法读取仓库列表。')
  return localStorage
}

export function repositoryTargetsKey(workspaceRepository: string): string {
  if (!workspaceRepository) throw new Error('请先连接主仓库，再添加同步目标。')
  return namespaceKey('paper-notes-sync-targets', workspaceRepository)
}

export function loadRestoreRepository(workspaceRepository: string, targets: readonly string[], storage?: TargetStorage): string {
  const primary = normalizeRepository(workspaceRepository)
  const raw = storageOrThrow(storage).getItem(namespaceKey('paper-notes-restore-source', primary))
  if (!raw) return primary
  try {
    const selected = normalizeRepository(raw)
    return [primary, ...normalizeTargets(primary, targets)].includes(selected) ? selected : primary
  } catch { return primary }
}

export function saveRestoreRepository(workspaceRepository: string, targets: readonly string[], selectedRepository: string, storage?: TargetStorage): string {
  const primary = normalizeRepository(workspaceRepository)
  const selected = normalizeRepository(selectedRepository)
  if (![primary, ...normalizeTargets(primary, targets)].includes(selected)) throw new Error('请选择已绑定的恢复仓库。')
  storageOrThrow(storage).setItem(namespaceKey('paper-notes-restore-source', primary), selected)
  return selected
}

function normalizeTargets(workspaceRepository: string, targets: readonly string[]): string[] {
  const primary = normalizeRepository(workspaceRepository)
  const unique = new Set<string>()
  for (const target of targets) {
    if (typeof target !== 'string') throw new Error('仓库列表已损坏，请检查本机数据。')
    const canonical = normalizeRepository(target)
    if (canonical !== primary) unique.add(canonical)
  }
  return [...unique]
}

/** Read only identities. Credentials remain in their existing per-repository store. */
export function loadRepositoryTargets(workspaceRepository: string, storage?: TargetStorage): string[] {
  const raw = storageOrThrow(storage).getItem(repositoryTargetsKey(workspaceRepository))
  if (raw === null) return []
  let saved: unknown
  try { saved = JSON.parse(raw) } catch { throw new Error('仓库列表已损坏，原记录已保留。') }
  if (!saved || typeof saved !== 'object' || (saved as { version?: unknown }).version !== 1 || !Array.isArray((saved as { targets?: unknown }).targets)) {
    throw new Error('仓库列表格式无法识别，原记录已保留。')
  }
  try { return normalizeTargets(workspaceRepository, (saved as { targets: string[] }).targets) }
  catch { throw new Error('仓库列表包含无效地址，原记录已保留。') }
}

export function saveRepositoryTargets(workspaceRepository: string, targets: readonly string[], storage?: TargetStorage): string[] {
  const store = storageOrThrow(storage)
  const key = repositoryTargetsKey(workspaceRepository)
  // Never overwrite a record we cannot understand, including a future version.
  loadRepositoryTargets(workspaceRepository, store)
  const next = normalizeTargets(workspaceRepository, targets)
  store.setItem(key, JSON.stringify({ version: 1, targets: next }))
  return next
}

type BindingServices = {
  readCredential: (repository: string) => Promise<string | null>
  saveCredential: (token: string, repository: string) => Promise<void>
  clearCredential: (repository: string) => Promise<void>
  verify: (repository: string, token: string) => Promise<void>
  storage?: TargetStorage
}

/** Verify first; if persisting the association fails, restore the old credential. */
export async function bindRepositoryTarget(workspaceRepository: string, input: string, token: string, services: BindingServices): Promise<string[]> {
  const workspace = normalizeRepository(workspaceRepository)
  const target = normalizeRepository(input)
  if (workspace === target) throw new Error('该仓库已是当前主仓库。')
  if (!token.trim()) throw new Error('请输入此仓库的访问令牌。')
  loadRepositoryTargets(workspace, services.storage)
  let previous: string | null
  try { previous = await services.readCredential(target) }
  catch { throw new Error('无法读取此仓库已保存的令牌，请检查本机存储。') }
  try { await services.verify(target, token) }
  catch { throw new Error('无法验证此仓库，请检查仓库地址、令牌权限与网络。') }
  let attempted = false
  try {
    attempted = true
    await services.saveCredential(token, target)
    const current = loadRepositoryTargets(workspace, services.storage)
    return saveRepositoryTargets(workspace, [...current, target], services.storage)
  } catch {
    if (attempted) {
      try {
        // Preserve a credential updated by another view while this one waited.
        if ((await services.readCredential(target)) === token) {
          if (previous === null) await services.clearCredential(target)
          else await services.saveCredential(previous, target)
        }
      } catch { throw new Error('仓库绑定未完成，且无法恢复此前保存的令牌；请检查本机存储。') }
    }
    throw new Error('仓库绑定未完成，请检查本机存储后重试。')
  }
}

/** Pending work is retained in its journal and needs explicit acknowledgement. */
export function unbindRepositoryTarget(workspaceRepository: string, input: string, pendingCount: number, confirmed: boolean, storage?: TargetStorage): { targets: string[]; removed: boolean } {
  const target = normalizeRepository(input)
  const current = loadRepositoryTargets(workspaceRepository, storage)
  if (pendingCount > 0 && !confirmed) return { targets: current, removed: false }
  return { targets: saveRepositoryTargets(workspaceRepository, current.filter(item => item !== target), storage), removed: true }
}

/** A stale list-view count must never allow silently dropping a pending target. */
export async function unbindRepositoryTargetChecked(
  workspaceRepository: string,
  input: string,
  pendingCountFor: (repository: string) => Promise<number>,
  confirmPending: (count: number) => boolean,
  storage?: TargetStorage
): Promise<{ targets: string[]; removed: boolean }> {
  const target = normalizeRepository(input)
  const pending = await pendingCountFor(target)
  if (!Number.isSafeInteger(pending) || pending < 0) throw new Error('无法确认待同步记录。')
  return unbindRepositoryTarget(workspaceRepository, target, pending, pending === 0 || confirmPending(pending), storage)
}
