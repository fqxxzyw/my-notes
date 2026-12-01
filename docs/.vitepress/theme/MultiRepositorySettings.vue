<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { createNotebookStore } from './notebookStore'
import { normalizeRepository, parseRepository } from './repository'
import { bindRepositoryTarget, loadRepositoryTargets, unbindRepositoryTargetChecked } from './repositoryTargets'

const props = defineProps<{
  workspaceRepository: string
  disabled?: boolean
  pendingCounts?: Readonly<Record<string, number>>
  pendingCountFor: (repository: string) => Promise<number>
  readTargetCredential: (repository: string) => Promise<string | null>
  saveCredential: (token: string, repository: string) => Promise<void>
  clearTargetCredential: (repository: string) => Promise<void>
}>()
const emit = defineEmits<{ change: [targets: string[]] }>()
const targets = ref<string[]>([])
const repositoryInput = ref('')
const tokenInput = ref('')
const editingTarget = ref('')
const working = ref(false)
const error = ref('')
const notice = ref('')
const unavailable = computed(() => !!props.disabled || working.value || !props.workspaceRepository)

function reload() {
  if (!props.workspaceRepository) { targets.value = []; return }
  try { targets.value = loadRepositoryTargets(props.workspaceRepository); error.value = '' }
  catch { error.value = '无法读取本工作区的仓库列表，原记录已保留。' }
}
watch(() => props.workspaceRepository, reload, { immediate: true })

function editTarget(target: string) {
  editingTarget.value = target
  repositoryInput.value = parseRepository(target).webUrl
  tokenInput.value = ''
  error.value = ''; notice.value = ''
}
function clearForm() { editingTarget.value = ''; repositoryInput.value = ''; tokenInput.value = '' }

async function bindTarget() {
  if (unavailable.value) return
  const token = tokenInput.value.trim()
  let target: string
  try { target = normalizeRepository(repositoryInput.value) }
  catch { error.value = '请输入有效的 GitHub、Gitee、GitLab 或 GitCode 仓库地址。'; return }
  if (!token) { error.value = '请输入此仓库的访问令牌。'; return }
  if (target === normalizeRepository(props.workspaceRepository)) { error.value = '该仓库已是当前主仓库。'; return }
  if (editingTarget.value && target !== editingTarget.value) { error.value = '更新令牌时请保留原仓库地址。'; return }
  if (!editingTarget.value && targets.value.includes(target)) { error.value = '此仓库已绑定，可选择更新令牌。'; return }
  error.value = ''; notice.value = ''; working.value = true
  const candidate = createNotebookStore(target)
  const wasEditing = !!editingTarget.value
  try {
    const next = await bindRepositoryTarget(props.workspaceRepository, target, token, {
      readCredential: props.readTargetCredential,
      saveCredential: props.saveCredential,
      clearCredential: props.clearTargetCredential,
      verify: async (_repository, credential) => {
        candidate.setToken(credential)
        await candidate.verifyRepository()
        await candidate.readHead()
      }
    })
    targets.value = next
    clearForm()
    notice.value = wasEditing ? '令牌已更新。' : '仓库已绑定；下次同步时会处理此目标。'
    emit('change', next)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message.replaceAll(token, '••••') : '请检查网络和仓库权限。'
    error.value = `仓库绑定未完成：${detail}`
  } finally {
    candidate.clearToken()
    tokenInput.value = ''
    working.value = false
  }
}

async function unbindTarget(target: string) {
  if (unavailable.value) return
  working.value = true
  try {
    const { targets: next, removed } = await unbindRepositoryTargetChecked(
      props.workspaceRepository,
      target,
      props.pendingCountFor,
      pending => window.confirm(`此仓库还有 ${pending} 项待同步或冲突记录。解除绑定后这些记录仍会保留，但不会继续同步。确定解除？`)
    )
    if (!removed) return
    targets.value = next
    if (editingTarget.value === target) clearForm()
    error.value = ''
    notice.value = '已解除当前工作区的绑定；远程内容和已保存的令牌均保留。'
    emit('change', next)
  } catch { error.value = '无法确认待同步记录或保存仓库列表，绑定未更改。' }
  finally { working.value = false }
}
</script>

<template>
  <section class="multi-repository" aria-labelledby="multi-repository-title">
    <h3 id="multi-repository-title">其他同步仓库</h3>
    <p>此工作区可以同时同步到多个仓库。添加目标不会修改远程内容；分享时可以选择具体仓库。</p>
    <p v-if="!workspaceRepository">请先连接主仓库，再添加其他同步目标。</p>
    <ul v-if="targets.length" class="multi-repository__list">
      <li v-for="target in targets" :key="target" class="multi-repository__item">
        <div class="multi-repository__info">
          <strong>{{ parseRepository(target).providerLabel }}</strong>
          <a :href="parseRepository(target).webUrl" target="_blank" rel="noopener noreferrer">{{ parseRepository(target).slug }}</a>
          <span v-if="pendingCounts?.[target]">{{ pendingCounts[target] }} 项待同步或冲突</span>
        </div>
        <div class="multi-repository__actions">
          <button type="button" :disabled="unavailable" @click="editTarget(target)">更新令牌</button>
          <button type="button" :disabled="unavailable" @click="unbindTarget(target)">解除绑定</button>
        </div>
      </li>
    </ul>
    <form class="multi-repository__form" @submit.prevent="bindTarget">
      <label for="additional-repository">{{ editingTarget ? '更新令牌' : '添加仓库' }}</label>
      <input id="additional-repository" v-model="repositoryInput" type="text" autocomplete="off" placeholder="https://gitee.com/用户名/仓库名 或 用户名/仓库名" :disabled="unavailable || !!editingTarget" required>
      <label for="additional-repository-token">此仓库的访问令牌</label>
      <div class="multi-repository__actions">
        <input id="additional-repository-token" v-model="tokenInput" type="password" autocomplete="off" :disabled="unavailable" required>
        <button type="submit" :disabled="unavailable">{{ working ? '正在验证…' : editingTarget ? '保存令牌' : '验证并绑定' }}</button>
        <button v-if="editingTarget" type="button" :disabled="unavailable" @click="clearForm">取消</button>
      </div>
    </form>
    <p v-if="error" class="multi-repository__error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
.multi-repository { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--line, #111); }
.multi-repository h3 { margin: 0 0 8px; font-size: 16px; color: var(--ink, #111); }
.multi-repository p { margin: 8px 0; color: var(--muted, #666); font-size: 13px; line-height: 1.6; }
.multi-repository__list { display: grid; gap: 8px; margin: 12px 0; padding: 0; list-style: none; }
.multi-repository__item { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 10px; border: 1px solid var(--line, #111); border-radius: 6px; background: var(--panel, #fff); }
.multi-repository__info { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; min-width: 0; font-size: 13px; }
.multi-repository__info a { overflow-wrap: anywhere; }
.multi-repository__info span { color: var(--muted, #666); }
.multi-repository__form { display: grid; gap: 6px; margin-top: 12px; }
.multi-repository__form label { font-weight: 600; font-size: 13px; }
.multi-repository__form input { min-width: 0; padding: 8px; border: 1px solid var(--line, #111); border-radius: 5px; color: var(--ink, #111); background: var(--panel, #fff); }
.multi-repository__actions { display: flex; flex-wrap: wrap; gap: 6px; }
.multi-repository__actions input { flex: 1 1 160px; }
.multi-repository__actions button { padding: 6px 10px; border: 1px solid var(--line, #111); border-radius: 5px; color: var(--ink, #111); background: var(--panel, #fff); cursor: pointer; }
.multi-repository__actions button:hover:enabled { box-shadow: 2px 2px 0 var(--depth-edge, #111); }
.multi-repository__actions button:disabled { cursor: default; opacity: .55; }
.multi-repository .multi-repository__error { color: var(--error, #b22); }
</style>
