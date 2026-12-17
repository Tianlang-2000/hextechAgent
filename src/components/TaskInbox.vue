<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowRight, ArrowUpRight, Clock3, Folder, FolderPlus, Hexagon, History, Link2, NotebookPen, Plus, RefreshCw, Settings2, Sparkles, X } from '@lucide/vue'
import type { CardCommit, GitCardAction, GitPreview, InboxProject, InboxState, TaskCard, ThreadCandidate } from '../shared'

const props = defineProps<{
  state: InboxState
  demo: boolean
  overlay: boolean
  scheduled: boolean
  action: (name: string, payload?: unknown) => Promise<boolean>
}>()
const emit = defineEmits<{ settings: [] }>()
const active = ref('all')
const busy = ref('')
const showProjects = ref(false)
const showIndependent = ref(false)
const independent = ref('')
const taskProject = ref('')
const editor = ref<TaskCard | null>(null)
const draft = ref('')
const destination = ref('')
const direct = ref(false)
const notebook = ref<InboxProject | null>(null)
const notes = ref('')
const linking = ref<TaskCard | null>(null)
const options = ref<ThreadCandidate[]>([])
const linkId = ref('')
const localError = ref('')
const gitCardId = ref('')
const gitCard = computed(() => props.state.cards.find(card => card.id === gitCardId.value))
const commits = ref<CardCommit[]>([])
const commitIndex = ref(-1)
const gitPreview = ref<GitPreview | null>(null)
const gitError = ref('')

const projectMap = computed(() => new Map(props.state.projects.map(project => [project.id, project])))
const ready = computed(() => props.state.cards.filter(card => card.status === 'ready'))
const visible = computed(() => {
  if (props.overlay) return ready.value.slice(0, 4)
  if (active.value === 'history') return props.state.cards.filter(card => card.status !== 'ready')
  if (active.value === 'all') return ready.value
  if (active.value === 'standalone') return ready.value.filter(card => !card.projectId)
  return ready.value.filter(card => card.projectId === active.value)
})
const heading = computed(() => active.value === 'history' ? '卡牌记录' : active.value === 'standalone' ? '独立任务' : projectMap.value.get(active.value)?.name ?? '待决定')
const counts = computed(() => ready.value.reduce<Record<string, number>>((count, card) => {
  const id = card.projectId ?? 'standalone'
  count[id] = (count[id] ?? 0) + 1
  return count
}, {}))
const progressLabels = { draft: '待确认发送', running: '执行中', review: '等待验收', failed: '执行失败或中断' }
const labels = { ready: '待决定', later: '稍后再看', dismissed: '已跳过', 'handed-off': '已交接', resolved: '已完成' }
const destinations = { continue: '接续原会话', project: '项目内新会话', standalone: '独立工作目录', choose: '选择工作位置' }
const stamp = (time: number) => new Date(time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const projectName = (card: TaskCard) => card.projectId ? projectMap.value.get(card.projectId)?.name ?? '原项目' : '独立任务'
const requiresDestination = computed(() => !!editor.value && !editor.value.target &&
  (editor.value.route === 'choose' || (['continue', 'project'].includes(editor.value.route) && !projectMap.value.has(editor.value.projectId ?? ''))))

async function perform(name: string, payload?: unknown, indicator = name) {
  if (busy.value) return false
  busy.value = indicator
  try { return await props.action(name, payload) }
  finally { busy.value = '' }
}

function edit(card: TaskCard) {
  draft.value = card.prompt
  destination.value = ''
  direct.value = false
  editor.value = card
}

async function handoff() {
  if (!editor.value) return
  const id = editor.value.id
  if (await perform('inbox-handoff', {
    id, prompt: draft.value, standalone: destination.value === 'standalone',
    projectId: destination.value && destination.value !== 'standalone' ? destination.value : undefined, direct: direct.value,
  }, id)) editor.value = null
}

function editNotes(project: InboxProject) {
  notes.value = project.notes
  notebook.value = project
}

async function saveNotes() {
  if (notebook.value && await perform('inbox-notes', { id: notebook.value.id, text: notes.value })) notebook.value = null
}

async function addIndependent() {
  const projectId = taskProject.value
  if (await perform(projectId ? 'inbox-add-project-task' : 'inbox-standalone',
    projectId ? { projectId, prompt: independent.value } : independent.value)) {
    independent.value = ''
    showIndependent.value = false
    active.value = projectId || 'standalone'
  }
}

async function link(card: TaskCard) {
  if (busy.value || !window.hextech) return
  linking.value = card
  options.value = []
  linkId.value = ''
  localError.value = ''
  busy.value = 'thread-list'
  try { options.value = await window.hextech.getInboxThreads(card.id) }
  catch (error) { localError.value = (error as Error).message }
  finally { busy.value = '' }
}

async function bind() {
  if (linking.value && await perform('inbox-bind', { id: linking.value.id, threadId: linkId.value })) linking.value = null
}

async function gitOperation(operation: () => Promise<void>) {
  if (!window.hextech || busy.value) return
  busy.value = 'git'
  gitError.value = ''
  try { await operation() }
  catch (error) { gitError.value = (error as Error).message.replace(/^Error invoking remote method '.+?': (Error: )?/, '') }
  finally { busy.value = '' }
}

async function openGit(card: TaskCard) {
  gitCardId.value = card.id
  gitPreview.value = null
  commits.value = []
  commitIndex.value = -1
  gitError.value = ''
  if (!card.git) await gitOperation(async () => { commits.value = await window.hextech!.getCardCommits(card.id) })
}

async function bindGitCommit() {
  const selected = commits.value[commitIndex.value]
  const id = gitCardId.value
  if (selected) await gitOperation(() => window.hextech!.action('inbox-bind-commit', { id, sha: selected.sha, cwd: selected.cwd }))
}

async function previewGit(kind: GitCardAction) {
  await gitOperation(async () => { gitPreview.value = await window.hextech!.previewCardGit(gitCardId.value, kind) })
}

async function confirmGit() {
  const confirmation = gitPreview.value?.confirmation
  if (!confirmation) return
  gitPreview.value = null
  await runGitAction('inbox-git-confirm', { id: gitCardId.value, confirmation })
}

async function runGitAction(name: string, payload: unknown = gitCardId.value) {
  await gitOperation(() => window.hextech!.action(name, payload))
}

</script>

<template>
  <div class="app-body inbox-body">
    <aside v-if="!overlay" class="sidebar inbox-sidebar">
      <button :class="['nav-item', { active: active === 'all' }]" @click="active = 'all'"><Hexagon :size="18"/> 待决定 <small>{{ ready.length }}</small></button>
      <button :class="['nav-item', { active: active === 'history' }]" @click="active = 'history'"><History :size="18"/> 卡牌记录 <small>{{ state.cards.length - ready.length }}</small></button>
      <button :class="['nav-item', { active: active === 'standalone' }]" @click="active = 'standalone'"><Sparkles :size="18"/> 独立任务 <small>{{ counts.standalone || 0 }}</small></button>
      <div class="side-line"/>
      <div class="project-label"><span>项目</span><button v-if="!demo" class="icon-button" title="管理项目" data-testid="inbox-projects" @click="showProjects = true"><FolderPlus :size="17"/></button></div>
      <button v-for="project in state.projects" :key="project.id" :title="project.root" :class="['nav-item', 'project-nav', { active: active === project.id }]" @click="active = project.id">
        <Folder :size="17"/><span>{{ project.name }}</span><small>{{ counts[project.id] || 0 }}</small>
      </button>
      <button v-if="!demo && !state.projects.length" class="nav-item" @click="showProjects = true"><Plus :size="17"/> 添加项目</button>
      <button class="nav-item settings-nav" @click="emit('settings')"><Settings2 :size="17"/> 连接与设置</button>
    </aside>

    <main class="inbox-main">
      <div class="inbox-heading">
        <div class="inbox-heading-text">
          <p v-if="!overlay" class="inbox-caption"><span :class="['live-dot', { off: !state.running || state.status === 'error' }]"/> {{ demo ? '演示空间' : state.status === 'error' ? (state.running ? '同步失败 · 已安排重试' : '同步失败') : state.status === 'syncing' ? 'Codex · 正在同步' : state.running ? 'Codex · 自动同步已开启' : 'Codex · 本机' }}</p>
          <h1>{{ overlay ? '海克斯待办' : heading }}</h1>
          <p v-if="!overlay && projectMap.get(active)" class="project-location" :title="projectMap.get(active)?.root">{{ projectMap.get(active)?.root }}</p>
        </div>
        <div v-if="!overlay" class="inbox-controls">
          <button class="secondary-button" @click="taskProject = projectMap.has(active) ? active : ''; showIndependent = true"><Plus :size="16"/> 新任务</button>
          <template v-if="!demo">
            <button class="icon-button" title="立即同步" aria-label="立即同步" :disabled="state.status === 'syncing'" @click="action('inbox-sync')"><RefreshCw :size="17" :class="{ spin: state.status === 'syncing' }"/></button>
            <button v-if="scheduled || state.running || state.status === 'syncing'" class="run-button" @click="action(state.running || state.status === 'syncing' ? 'inbox-stop' : 'inbox-start')">{{ state.running || state.status === 'syncing' ? '暂停同步' : '开始同步' }}</button>
          </template>
          <button data-testid="settings-open" class="icon-button" title="连接与设置" @click="emit('settings')"><Settings2 :size="18"/></button>
        </div>
      </div>

      <div v-if="!overlay && projectMap.has(active)" class="project-tools">
        <button class="secondary-button" @click="editNotes(projectMap.get(active)!)"><NotebookPen :size="15"/> 项目笔记</button>
        <button class="secondary-button" @click="action('inbox-folder', active)"><Folder :size="15"/> 打开目录</button>
      </div>
      <div v-if="!demo && !overlay && (state.message || state.dailyCalls)" :class="['sync-summary', { failed: state.status === 'error' }]" role="status">
        <span>{{ state.message }}</span>
        <small v-if="state.dailyCalls">今日分析 {{ state.dailyCalls }} 次 <span v-if="state.quotaRemaining !== null">· 额度 {{ Math.round(state.quotaRemaining) }}%</span></small>
      </div>

      <details v-if="!demo && !overlay && state.lastSyncError" class="sync-debug">
        <summary>最近一次同步失败 · 查看调用栈和状态</summary>
        <pre>{{ state.lastSyncError }}</pre>
      </details>
      <div v-if="visible.length" class="inbox-grid">
        <article v-for="card in visible" :key="card.id" :class="['task-card', `task-${card.route}`]" data-testid="task-card">
          <div class="task-card-top"><span class="task-mark"><Hexagon :size="33" :stroke-width="1"/><Sparkles :size="14"/></span><span>{{ projectName(card) }}</span><small>{{ card.status === 'ready' ? destinations[card.route] : card.status === 'handed-off' && card.target?.progress ? progressLabels[card.target.progress] : labels[card.status] }}</small></div>
          <h2>{{ card.title }}</h2>
          <p v-if="card.reason" class="task-reason">{{ card.reason }}</p>
          <details v-if="card.source" class="task-source">
            <summary>{{ card.source.threadName }}</summary>
            <blockquote>{{ card.source.quote }}</blockquote>
            <button v-if="!demo" class="text-action" @click="action('inbox-source', card.id)">打开来源会话 <ArrowUpRight :size="13"/></button>
          </details>
          <p v-if="card.target?.workspace?.removed" class="card-directory">工作区已移除 · 保留分支 hextech/card-{{ card.id }}</p>
          <p v-else-if="card.target && !demo" class="card-directory" :title="card.target.cwd">{{ card.target.cwd }}</p>
          <time v-if="card.status === 'later' && card.snoozedUntil" class="later-date">稍后提醒 · {{ stamp(card.snoozedUntil) }}</time>
          <div class="task-actions">
            <template v-if="card.status === 'ready'">
              <button class="run-button" data-testid="task-edit" @click="edit(card)">交给 Codex <ArrowRight :size="15"/></button>
              <button class="text-action" :disabled="!!busy" @click="perform('inbox-disposition', { id: card.id, status: 'later' })"><Clock3 :size="14"/> 稍后</button>
              <button class="text-action" :disabled="!!busy" @click="perform('inbox-disposition', { id: card.id, status: 'dismissed' })">跳过</button>
            </template>
            <template v-else>
              <button v-if="card.status === 'handed-off'" class="secondary-button" @click="card.target?.executionTurn && card.target.progress !== 'failed' ? action('inbox-target', card.id) : edit(card)">{{ card.target?.threadId ? '打开 Codex 会话' : '打开 Codex 草稿' }} <ArrowUpRight :size="14"/></button>
              <button v-if="!demo && card.target && !card.target.workspace?.removed && !card.target.threadId" class="text-action" :disabled="!!busy" @click="link(card)"><Link2 :size="14"/> 关联会话</button>
              <button v-if="card.status === 'handed-off'" class="text-action" :disabled="!!busy" @click="perform('inbox-disposition', { id: card.id, status: 'resolved' })">标记完成</button>
              <button v-else-if="!card.git && !card.target?.workspace?.removed" class="text-action" :disabled="!!busy" @click="perform('inbox-disposition', { id: card.id, status: 'ready' })">放回待办</button>
              <button v-if="!demo && card.target && !card.target.workspace?.removed" class="text-action" @click="action('inbox-folder', card.id)">打开目录</button>
              <button v-if="!demo && card.status === 'resolved' && card.target?.workspace?.base && !card.target.workspace.removed" class="text-action" :disabled="!!busy" @click="perform('inbox-cleanup', card.id)">清理工作区</button>
              <button v-if="!demo && card.target?.threadId && !card.target.workspace?.removed" class="text-action" :disabled="!!busy" @click="openGit(card)">{{ card.git?.undo?.history === 'pending' ? '撤销记录待同步' : 'Git 改动' }}</button>
            </template>
          </div>
        </article>
      </div>
      <div v-else class="inbox-empty">
        <div class="task-mark"><Hexagon :size="70" :stroke-width=".65"/><Sparkles :size="27"/></div>
        <h2>{{ active === 'history' ? '还没有卡牌记录' : '当前没有待决定的事' }}</h2>
        <p v-if="!demo && !state.projects.length && active !== 'history'">添加一个 Codex 项目，海克斯会从更新的会话里找出有依据的待办。</p>
        <p v-else-if="!demo && active !== 'history'">{{ state.status === 'syncing' ? '正在检查最近更新的会话。' : '有新的会话进展时，可以同步查看。' }}</p>
        <button v-if="!demo && !state.projects.length && active !== 'history'" class="run-button" @click="showProjects = true"><FolderPlus :size="16"/> 添加 Codex 项目</button>
      </div>
    </main>

    <div v-if="showProjects" class="modal-backdrop" @click.self="showProjects = false">
      <section class="modal inbox-modal" role="dialog" aria-label="管理项目">
        <div class="modal-heading"><h2>同步项目</h2><button class="icon-button" aria-label="关闭" @click="showProjects = false"><X :size="18"/></button></div>
        <p>从本机 Codex 会话推断可选目录。添加后，海克斯才会读取该目录中的会话历史。</p>
        <div class="modal-actions project-add"><button class="secondary-button" :disabled="!!busy" @click="perform('inbox-add')"><FolderPlus :size="16"/> 选择文件夹</button><button class="run-button" :disabled="!!busy" @click="perform('inbox-discover')"><RefreshCw :size="15" :class="{ spin: busy === 'inbox-discover' }"/> 查找 Codex 目录</button></div>
        <div class="project-list">
          <div v-for="project in state.projects" :key="project.id" class="directory-row"><div><strong>{{ project.name }}</strong><span :title="project.root">{{ project.root }}</span></div><button class="text-action" :disabled="!!busy" @click="perform('inbox-remove', project.id)">移出同步</button></div>
          <div v-for="project in state.candidates" :key="project.root" class="directory-row"><div><strong>{{ project.name }}</strong><span :title="project.root">{{ project.root }}</span></div><button class="text-action" :disabled="!!busy" @click="perform('inbox-add', project.root)">添加 <Plus :size="14"/></button></div>
        </div>
      </section>
    </div>

    <div v-if="editor" class="modal-backdrop" @click.self="editor = null">
      <section class="modal inbox-modal" role="dialog" aria-label="交给 Codex">
        <div class="modal-heading"><h2>{{ editor.title }}</h2><button class="icon-button" aria-label="关闭" @click="editor = null"><X :size="18"/></button></div>
        <p>{{ demo ? '演示交接会把卡牌移到记录。' : (editor.target?.threadId || (!requiresDestination && editor.route === 'continue')) ? '将打开原会话并复制指令。在 Codex 里粘贴后发送。' : '将打开 Codex 草稿，并复制指令。Git 项目的新任务默认使用独立工作区。' }}</p>
        <div v-if="editor.choices?.length" class="project-tools">
          <button v-for="choice in editor.choices" :key="choice.label" class="secondary-button" @click="draft = choice.prompt">{{ choice.label }}</button>
        </div>
        <label for="handoff-draft">任务指令</label>
        <textarea id="handoff-draft" v-model="draft" maxlength="400" rows="4"/>
        <template v-if="requiresDestination">
          <label for="card-destination">工作位置</label>
          <select id="card-destination" v-model="destination"><option disabled value="">请选择</option><option v-for="project in state.projects" :key="project.id" :value="project.id">{{ project.name }} · {{ project.root }}</option><option value="standalone">为这个任务创建独立目录</option></select>
        </template>
        <p v-else-if="!demo && (editor.target || editor.projectId)" class="card-directory">{{ editor.target?.cwd || projectMap.get(editor.projectId || '')?.root }}</p>
        <label v-if="!demo && !editor.target && (editor.route === 'project' && !requiresDestination || requiresDestination && destination && destination !== 'standalone')" class="git-direct">
          <input v-model="direct" type="checkbox"> 直接在项目目录工作
        </label>
        <div class="modal-actions"><button class="secondary-button" @click="editor = null">返回</button><button data-testid="task-handoff" class="run-button" :disabled="!!busy || !draft.trim() || (requiresDestination && !destination)" @click="handoff">{{ demo ? '模拟交接' : '打开 Codex' }} <ArrowUpRight :size="15"/></button></div>
      </section>
    </div>
    <div v-if="gitCard" class="modal-backdrop" @click.self="!busy && (gitCardId = '')">
      <section class="modal inbox-modal" role="dialog" aria-label="卡牌 Git 改动">
        <div class="modal-heading"><h2>卡牌 Git 改动</h2><button class="icon-button" aria-label="关闭" :disabled="!!busy" @click="gitCardId = ''"><X :size="18"/></button></div>
        <p>{{ gitCard.title }}</p>
        <p v-if="gitError" class="git-error" role="alert">{{ gitError }}</p>
        <template v-if="gitPreview">
          <h3>{{ gitPreview.kind === 'undo' ? '预览撤销' : '预览纳入项目' }}</h3>
          <p class="git-path">{{ gitPreview.cwd }} · {{ gitPreview.branch || 'detached HEAD' }}<br>目标提交 {{ gitPreview.source.slice(0, 12) }}</p>
          <p v-if="gitPreview.blocked" class="git-error">{{ gitPreview.blocked }}</p>
          <ul class="git-files"><li v-for="file in gitPreview.conflicts.length ? gitPreview.conflicts : gitPreview.files" :key="file">{{ file }}</li></ul>
          <div class="modal-actions"><button class="secondary-button" @click="gitPreview = null">返回</button><button v-if="gitPreview.confirmation" class="run-button" :disabled="!!busy" @click="confirmGit">{{ gitPreview.kind === 'undo' ? '确认撤销' : '确认纳入' }}</button></div>
        </template>
        <template v-else-if="gitCard.git">
          <p>任务提交 <code>{{ gitCard.git.original.sha.slice(0, 12) }}</code> · {{ gitCard.git.original.title }}</p>
          <p v-if="gitCard.git.applied">项目提交 <code>{{ gitCard.git.applied.sha.slice(0, 12) }}</code></p>
          <p v-if="gitCard.git.undo">撤销提交 <code>{{ gitCard.git.undo.sha.slice(0, 12) }}</code> · {{ gitCard.git.undo.history === 'synced' ? '已写入原 Codex 会话' : '原会话记录待同步' }}</p>
          <p v-if="gitCard.git.pending">上次操作待核对。确认目标分支和 Git 状态后，可读取实际操作结果。</p>
          <div class="modal-actions git-buttons">
            <button class="secondary-button" :disabled="!!busy" @click="action('inbox-target', gitCard.id)">打开执行会话</button>
            <button v-if="gitCard.git.pending" class="run-button" :disabled="!!busy" @click="runGitAction('inbox-git-recover')">核对上次操作</button>
            <button v-else-if="gitCard.git.undo?.history === 'pending'" class="run-button" :disabled="!!busy" @click="runGitAction('inbox-git-history')">重试记录同步</button>
            <template v-else-if="!gitCard.git.undo">
              <button v-if="!gitCard.git.applied" class="secondary-button" :disabled="!!busy" @click="previewGit('apply')">预览纳入项目</button>
              <button class="run-button" :disabled="!!busy" @click="previewGit('undo')">预览撤销</button>
            </template>
          </div>
        </template>
        <template v-else>
          <p>在执行会话完成并提交这张卡的改动后，选择对应的独立提交。</p>
          <label v-if="commits.length" for="git-commit">任务提交</label>
          <select v-if="commits.length" id="git-commit" v-model="commitIndex">
            <option :value="-1" disabled>请选择提交</option>
            <option v-for="(commit, index) in commits" :key="commit.sha" :value="index">{{ commit.sha.slice(0, 10) }} · {{ commit.title }} · {{ commit.cwd }}</option>
          </select>
          <p v-else-if="!busy && !gitError">还没有找到可关联的 Git 提交。</p>
          <div class="modal-actions"><button class="secondary-button" :disabled="!!busy" @click="openGit(gitCard)">刷新提交</button><button class="run-button" :disabled="!!busy || commitIndex < 0" @click="bindGitCommit">关联提交</button></div>
        </template>
      </section>
    </div>
    <div v-if="showIndependent" class="modal-backdrop" @click.self="showIndependent = false">
      <section class="modal inbox-modal" role="dialog" aria-label="新建任务">
        <div class="modal-heading"><h2>新建任务</h2><button class="icon-button" aria-label="关闭" @click="showIndependent = false"><X :size="18"/></button></div>
        <label for="task-project">工作位置</label>
        <select id="task-project" v-model="taskProject"><option value="">独立任务</option><option v-for="project in state.projects" :key="project.id" :value="project.id">{{ project.name }}</option></select>
        <label for="independent-prompt">你想做什么？</label><textarea id="independent-prompt" v-model="independent" maxlength="400" rows="4"/>
        <div class="modal-actions"><button class="run-button" :disabled="!!busy || !independent.trim()" @click="addIndependent">加入待办 <Plus :size="15"/></button></div>
      </section>
    </div>
    <div v-if="notebook" class="modal-backdrop" @click.self="notebook = null">
      <section class="modal inbox-modal" role="dialog" aria-label="项目笔记">
        <div class="modal-heading"><h2>{{ notebook.name }} · 项目笔记</h2><button class="icon-button" aria-label="关闭" @click="notebook = null"><X :size="18"/></button></div>
        <p>记录优先事项、已经做过的决定和长期偏好，供这个项目下次出牌参考。</p>
        <label for="project-notes">笔记</label><textarea id="project-notes" v-model="notes" maxlength="2000" rows="6"/>
        <div class="modal-actions"><button class="run-button" :disabled="!!busy" @click="saveNotes">保存笔记</button></div>
      </section>
    </div>
    <div v-if="linking" class="modal-backdrop" @click.self="linking = null">
      <section class="modal inbox-modal" role="dialog" aria-label="关联 Codex 会话">
        <div class="modal-heading"><h2>关联 Codex 会话</h2><button class="icon-button" aria-label="关闭" @click="linking = null"><X :size="18"/></button></div>
        <p>{{ localError || linking.target?.cwd }}</p>
        <template v-if="options.length"><label for="thread-link">工作目录中的会话</label><select id="thread-link" v-model="linkId"><option disabled value="">请选择会话</option><option v-for="thread in options" :key="thread.id" :value="thread.id">{{ thread.name }} · {{ stamp(thread.updatedAt * 1000) }}</option></select></template>
        <p v-else-if="!localError">{{ busy === 'thread-list' ? '正在同步本机会话…' : '这个目录还没有可关联的会话。请在 Codex 中发送草稿后重试。' }}</p>
        <div class="modal-actions"><button class="run-button" :disabled="!!busy || !linkId" @click="bind">关联会话</button></div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.inbox-main { padding: 30px 34px; }
.inbox-sidebar { gap: 5px; padding-top: 24px; }
.settings-nav { margin-top: auto; }
.project-label { display: flex; min-height: 34px; align-items: center; justify-content: space-between; padding-inline: 10px; color: #a5abb1; font-size: 13px; }
.project-label .icon-button { width: 30px; height: 30px; }
.project-nav span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.inbox-heading { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 25px; }
.inbox-heading-text { min-width: 0; }
.inbox-heading h1 { font-size: clamp(30px, 4.2vw, 44px); line-height: 1.1; color: #f1e5ca; margin: 0; font-weight: 620; letter-spacing: -.04em; }
.inbox-caption { display: flex; align-items: center; gap: 9px; margin: 0 0 11px; font-size: 12px; color: #a3b0b7; }
.inbox-controls, .project-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.inbox-controls .icon-button { width: 40px; height: 40px; }
.project-tools { margin-bottom: 18px; }
.project-location, .card-directory { margin: 9px 0 0; color: #aeb5b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
.sync-summary { display: flex; justify-content: space-between; gap: 12px; padding: 11px 14px; color: #9ec4c7; border: 1px solid #27383b; border-radius: 8px; margin-bottom: 17px; background: #122024; font-size: 13px; }
.sync-debug { color:#d6bda6; margin-bottom:16px; font-size:13px }
.sync-debug summary { cursor:pointer }
.sync-debug pre { user-select:text; padding:12px; max-height:240px; overflow:auto; background:#101417; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere }
.sync-summary.failed { color: #f1b6a5; background: #2c1d1c; border-color: #593733; }
.sync-summary small { white-space: nowrap; align-self: center; }
.inbox-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 325px), 1fr)); gap: 15px; align-items: stretch; }
.task-card { --edge: #947744; --flare: #d5ab64; min-width: 0; display: flex; flex-direction: column; align-items: stretch; padding: 18px; border: 1px solid color-mix(in srgb, var(--edge) 44%, #282e33); border-radius: 11px; background: radial-gradient(ellipse at 9% 0%, color-mix(in srgb, var(--edge) 20%, transparent), transparent 65%), #151a20; }
.task-project { --edge: #587992; --flare: #97c5e5; }
.task-standalone { --edge: #696193; --flare: #c0adee; }
.task-choose { --edge: #4e7c72; --flare: #a0d4c7; }
.task-card-top { display: flex; min-width: 0; align-items: center; gap: 8px; color: #d0d4d6; font-size: 12px; }
.task-card-top > span:nth-child(2) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.task-card-top small { margin-left: auto; flex-shrink: 0; color: var(--flare); font-size: 11px; }
.task-mark { display: inline-grid; flex-shrink: 0; place-items: center; color: var(--flare, #d5ab64); }
.task-mark svg { grid-area: 1 / 1; }
.task-card h2 { font-size: 21px; color: #f1e9db; line-height: 1.43; margin: 12px 0 5px; overflow-wrap: anywhere; }
.task-reason { color: #bfc7ce; font-size: 13px; line-height: 1.65; margin: 2px 0 10px; overflow-wrap: anywhere; }
.task-source { margin: 7px 0 2px; color: #a8b5be; font-size: 12px; }
.task-source summary { cursor: pointer; overflow-wrap: anywhere; }
.task-source blockquote { margin: 9px 0 4px; border-left: 2px solid var(--edge); padding-left: 9px; color: #d5dce2; white-space: pre-wrap; overflow-wrap: anywhere; }
.later-date { color: #a8b5be; font-size: 12px; margin-top: 8px; }
.task-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-top: 14px; margin-top: auto; }
.task-actions .run-button { min-height: 34px; padding: 6px 10px; justify-content: center; font-size: 12px; }
.text-action { display: inline-flex; gap: 5px; color: #b9c6ce; background: transparent; padding: 5px 1px; font-size: 12px; text-align: left; align-items: center; }
.text-action:hover { color: #f7dfb2; }
.inbox-empty { padding: 58px 20px; text-align: center; border: 1px dashed #35404a; border-radius: 12px; background: #11171d; color: #bec6cb; }
.inbox-empty h2 { color: #eadfca; font-size: 20px; margin: 13px 0 9px; }
.inbox-empty p { margin: 8px 0 15px; font-size: 14px; }
.inbox-empty button { display: inline-flex; margin-top: 6px; }
.inbox-modal p { line-height: 1.55; color: #b2bdc3; margin: 8px 0 14px; overflow-wrap: anywhere; }
.inbox-modal textarea { width: 100%; padding: 10px; border-radius: 7px; border: 1px solid #414c55; background: #11171b; color: #ede6d9; font: inherit; line-height: 1.5; resize: vertical; }
.inbox-modal .modal-actions { margin-top: 14px; }
.project-list { max-height: 310px; overflow: auto; margin-top: 12px; }
.directory-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 0; border-bottom: 1px solid #303a42; }
.directory-row div { display: grid; gap: 3px; min-width: 0; }
.directory-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #a9b3bb; font-size: 12px; }
.directory-row button { flex-shrink: 0; }
.git-direct { display: flex !important; align-items: center; gap: 8px; }
.git-direct input { width: auto; }
.git-files { max-height: 180px; overflow: auto; padding-left: 21px; overflow-wrap: anywhere; }
.git-error { color: #eeb29e !important; }
.git-path { overflow-wrap: anywhere; }
.git-buttons { flex-wrap: wrap; }
.floating .inbox-main { padding: 22px 27px; }
.floating .inbox-heading { margin-bottom: 17px; }
.floating .inbox-heading h1 { font-size: 30px; }
</style>
