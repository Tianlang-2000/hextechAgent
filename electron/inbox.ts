import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CardCommit, CardWorkspace, GitCardAction, GitPreview, InboxProject, InboxState, Settings, TaskCard } from '../src/shared'
import { CodexClient } from './codex'
import { codexLink, directoryKey, executionProgress, firstUserMessage, listLocalThreads, parseReview, readExcerpts, reviewPrompt, reviewSchema, type LocalThread } from './inbox-codex'
import { commitCandidates, executePreview, gitAncestor, gitHead, GitPreviewChanged, gitWorkspace, previewGit, projectWorkspaces, recoverGit, removeTaskWorktree, taskWorktree, verifyCardCommit } from './inbox-git'
import { checkThreadIdle, writeUndoHistory } from './inbox-history'

interface InboxFile {
  version: 1
  projects: InboxProject[]
  cards: TaskCard[]
  reviewed: Record<string, number>
  usage: { day: string; calls: number }
  desktopCooldownUntil?: number
}
export const DESKTOP_COOLDOWN_MS = 10 * 60_000

const emptyFile = (): InboxFile => ({ version: 1, projects: [], cards: [], reviewed: {}, usage: { day: '', calls: 0 } })
const day = () => new Date().toLocaleDateString('en-CA')
const openCard = (card: TaskCard) => card.status === 'ready' || card.status === 'later'

async function existingDirectory(directory: string) {
  if (!path.isAbsolute(directory)) throw new Error('请选择一个本机目录')
  const root = await realpath(directory).catch(() => { throw new Error('工作目录不存在，请重新选择') })
  if (!(await stat(root)).isDirectory()) throw new Error('请选择一个文件夹')
  return root
}

export class TaskInbox {
  private data = emptyFile()
  private demo = emptyFile()
  private writes: Promise<unknown> = Promise.resolve()
  private fileError: Error | undefined
  private timer?: ReturnType<typeof setTimeout>
  private reminder?: ReturnType<typeof setTimeout>
  private active?: { controller: AbortController; client: CodexClient }
  private current?: Promise<void>
  private launching = new Set<string>()
  private repositoriesBusy = new Set<string>()
  private gitOperations = new Set<Promise<unknown>>()
  private gitPreviews = new Map<string, GitPreview>()
  private quotaBlocked = false
  private details: Omit<InboxState, 'projects' | 'cards' | 'dailyCalls'> = {
    candidates: [], status: 'idle', message: '', running: false, quotaRemaining: null,
  }

  constructor(
    private home: string,
    private settings: () => Settings,
    private emit: (state: InboxState) => void,
    private openCodex: (url: string, draft?: string) => Promise<void>,
    private createClient = () => new CodexClient(),
  ) {}

  async load() {
    await mkdir(this.home, { recursive: true })
    // Windows may supply an 8.3 alias while Git reports the long directory name.
    this.home = await realpath(this.home)
    try {
      const parsed = JSON.parse(await readFile(this.filename, 'utf8'))
      if (parsed?.version !== 1 || !Array.isArray(parsed.projects) || !Array.isArray(parsed.cards) ||
        !parsed.reviewed || !parsed.usage || !Number.isFinite(parsed.usage.calls)) throw new Error('格式无效')
      this.data = parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.fileError = new Error('卡牌数据读取失败，请检查应用数据中的 task-inbox.json')
        this.details.status = 'error'
        this.details.message = this.fileError.message
      }
    }
    this.scheduleReminder()
  }

  get busyForUpdate() {
    return Boolean(this.active || this.gitOperations.size || this.launching.size)
  }

  get state(): InboxState {
    const demo = this.settings().mode === 'demo'
    const { projects, cards, usage, desktopCooldownUntil } = demo ? this.demo : this.data
    return structuredClone({
      ...this.details, projects: projects.filter(project => !project.inactive), cards: cards.map(card => {
        const { draft: _draft, ...target } = card.target ?? {}
        return {
          ...card, target: card.target ? target as TaskCard['target'] : undefined,
          status: card.status === 'later' && (card.snoozedUntil ?? 0) <= Date.now() ? 'ready' : card.status,
        }
      }).sort((a, b) => b.updatedAt - a.updatedAt),
      dailyCalls: usage.day === day() ? usage.calls : 0,
      desktopCooldownUntil,
    })
  }

  private get filename() { return path.join(this.home, 'task-inbox.json') }
  private publish() { this.emit(this.state) }
  private scheduleReminder() {
    clearTimeout(this.reminder)
    const cards = (this.settings().mode === 'demo' ? this.demo : this.data).cards
    const now = Date.now()
    const deadline = Math.min(...cards.filter(card => card.status === 'later' && (card.snoozedUntil ?? 0) > now).map(card => card.snoozedUntil!))
    if (Number.isFinite(deadline)) this.reminder = setTimeout(() => {
      this.publish()
      this.scheduleReminder()
    }, deadline - now + 30).unref()
  }

  private commit<T>(demo: boolean, change: (data: InboxFile) => T): Promise<T> {
    const next = this.writes.then(async () => {
      if (!demo && this.fileError) throw this.fileError
      const data = structuredClone(demo ? this.demo : this.data)
      const result = change(data)
      if (demo) this.demo = data
      else {
        const temporary = `${this.filename}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 })
          await rename(temporary, this.filename)
        } finally {
          await rm(temporary, { force: true }).catch(() => {})
        }
        this.data = data
      }
      this.scheduleReminder()
      this.publish()
      return result
    })
    this.writes = next.catch(() => {})
    return next
  }

  private requireCard(data: InboxFile, id: string) {
    const card = data.cards.find(item => item.id === id)
    if (!card) throw new Error('卡牌已不存在')
    return card
  }

  async showDemo() {
    if (this.demo.projects.length) { this.publish(); return }
    const root = path.join(this.home, 'demo-workspace')
    await this.commit(true, data => {
      const projectId = randomUUID()
      data.projects.push({ id: projectId, name: '示例发布项目', root, notes: '发布前先核对 Windows 安装验证。' })
      data.cards.push(
        { id: randomUUID(), projectId, title: '要补一次 Windows 安装验证吗？', reason: '安装包已构建，安装后首次启动还没验收。', prompt: '继续验证 Windows 安装包的首次启动流程，记录结果和复现步骤。', status: 'ready', route: 'continue', updatedAt: Date.now(),
          source: { threadId: randomUUID(), turnId: 'demo-turn', threadName: 'Windows 发布准备', quote: '安装包已经构建，还需要验证安装后的首次启动。', updatedAt: Math.floor(Date.now() / 1000) } },
        { id: randomUUID(), projectId, title: '要单独整理一份发布清单吗？', reason: '发布流程已经确认，还需要决定把清单放进文档还是作为 Release 模板。',
          prompt: '比较项目内的发布清单和 GitHub Release 模板，再给出具体落地建议。', status: 'ready', route: 'project', updatedAt: Date.now() - 1,
          choices: [
            { label: '写入项目文档', prompt: '在当前项目文档中添加发布检查清单，涵盖安装、登录、验收和回退。' },
            { label: '整理为 Release 模板', prompt: '准备一份可复制到 GitHub Release 描述中的 Markdown 发布检查清单，涵盖安装、登录、验收和回退。' },
          ] },
      )
    })
  }

  async discoverProjects() {
    if (this.settings().mode === 'demo') return
    const client = this.createClient()
    try {
      await client.connect(this.settings().executable, { allowSignedOut: true })
      const threads = await listLocalThreads(client, undefined, 4)
      const roots = await Promise.all([...new Set(threads.map(thread => thread.cwd))].map(async directory => {
        const root = await existingDirectory(directory).catch(() => '')
        if (!root) return ''
        return (await projectWorkspaces(root).catch(() => [root]))[0]
      }))
      const registered = new Set(this.data.projects.filter(project => !project.inactive).map(project => directoryKey(project.root)))
      const candidates = new Map<string, InboxState['candidates'][number]>()
      for (const root of roots) {
        if (!root || registered.has(directoryKey(root)) || this.managedDirectory(root)) continue
        candidates.set(directoryKey(root), { root, name: path.basename(root) || root })
      }
      this.details.candidates = [...candidates.values()]
      this.publish()
    } finally {
      client.close()
    }
  }

  async addProject(directory: string) {
    if (this.settings().mode === 'demo') throw new Error('请切换到 Codex 模式以添加项目')
    const root = await existingDirectory(directory)
    if (this.managedDirectory(root)) throw new Error('这个目录由海克斯用于独立任务')
    await this.commit(false, data => {
      const previous = data.projects.find(project => directoryKey(project.root) === directoryKey(root))
      if (previous) previous.inactive = false
      else {
        data.projects.push({ id: randomUUID(), root, name: path.basename(root) || root, notes: '' })
      }
    })
    this.details.candidates = this.details.candidates.filter(item => directoryKey(item.root) !== directoryKey(root))
    this.publish()
  }

  private managedDirectory(root: string) {
    const relative = path.relative(directoryKey(this.home), directoryKey(root))
    return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  }

  async removeProject(id: string) {
    if (this.settings().mode === 'demo') return
    // Cancel reads queued with the old scope, keeping the scheduled interval for other projects.
    this.active?.controller.abort()
    this.active?.client.close()
    await this.commit(false, data => {
      const project = data.projects.find(item => item.id === id)
      if (project) project.inactive = true
    })
  }

  async saveNotes(projectId: string, notes: string) {
    await this.commit(this.settings().mode === 'demo', data => {
      const project = data.projects.find(item => item.id === projectId && !item.inactive)
      if (!project) throw new Error('项目已移除')
      project.notes = notes.trim().slice(0, 2000)
    })
  }

  async addTask(prompt: string, projectId?: string) {
    const text = prompt.trim().slice(0, 400)
    if (!text) throw new Error('请输入要做的事')
    await this.commit(this.settings().mode === 'demo', data => {
      if (projectId && !data.projects.some(project => project.id === projectId && !project.inactive)) throw new Error('项目已移出同步')
      data.cards.push({ id: randomUUID(), projectId: projectId ?? null, title: text.split('\n')[0].slice(0, 80), reason: '', prompt: text, route: projectId ? 'project' : 'standalone', status: 'ready', updatedAt: Date.now() })
    })
  }

  async disposition(id: string, status: 'ready' | 'later' | 'dismissed' | 'resolved') {
    await this.commit(this.settings().mode === 'demo', data => {
      if (this.launching.has(id)) throw new Error('卡牌正在交接')
      const card = this.requireCard(data, id)
      if (status === 'ready' && (card.git || card.target?.workspace?.removed)) throw new Error('这张卡保留 Git 记录，请新建任务继续工作')
      card.status = status
      card.snoozedUntil = status === 'later' ? Date.now() + 60 * 60 * 1000 : undefined
      card.updatedAt = Date.now()
      if (status === 'ready') card.target = undefined
    })
  }

  async openSource(id: string) {
    const card = this.requireCard(this.settings().mode === 'demo' ? this.demo : this.data, id)
    if (this.settings().mode === 'demo') return
    if (!card.source) throw new Error('该卡牌没有来源会话')
    await this.openCodex(codexLink({ cwd: '', threadId: card.source.threadId }, ''))
  }

  async openTarget(id: string) {
    if (this.settings().mode === 'demo') return
    const target = this.requireCard(this.data, id).target
    if (!target?.threadId) throw new Error('尚未关联执行会话')
    await this.openCodex(codexLink({ cwd: target.cwd, threadId: target.threadId }, ''))
  }

  async handoff(id: string, prompt: string, projectId?: string, standalone = false, fromDesktop = false, direct = false) {
    if (this.launching.has(id)) throw new Error('卡牌正在交接')
    const demo = this.settings().mode === 'demo'
    const data = demo ? this.demo : this.data
    const card = this.requireCard(data, id)
    if (card.status === 'dismissed' || card.status === 'resolved') throw new Error('请先将卡牌放回待办')
    const draft = prompt.trim().slice(0, 400)
    if (!draft) throw new Error('请输入要交给 Codex 的事项')
    this.launching.add(id)
    try {
      let target = card.target
      if (!target) {
        const route = standalone ? 'standalone' : projectId ? 'project' : card.route
        const project = data.projects.find(item => item.id === (projectId ?? card.projectId) && !item.inactive)
        if (route === 'choose') throw new Error('请选择工作位置')
        if (route !== 'standalone' && !project) throw new Error('项目已移除，请选择工作位置')
        if (route === 'standalone') {
          const cwd = path.join(this.home, 'task-workspaces', id)
          if (!demo) await mkdir(cwd, { recursive: true })
          target = { cwd }
        } else {
          const projectRoot = project!.root
          const workspace = demo ? null : await gitWorkspace(projectRoot)
          const createWorktree = workspace && route === 'project' && !direct
          const cwd = createWorktree ? await taskWorktree(projectRoot, workspace, this.home, id) : projectRoot
          target = { cwd, threadId: route === 'continue' ? card.source?.threadId : undefined,
            workspace: workspace ? {
              projectRoot, repository: workspace.repository, prefix: workspace.prefix,
              base: createWorktree ? await gitHead(cwd) : undefined,
            } : undefined }
        }
      }
      if (!demo) {
        if (target.threadId) {
          const client = this.createClient()
          try {
            await client.connect(this.settings().executable, { allowSignedOut: true })
            const { thread } = await client.request('thread/read', { threadId: target.threadId, includeTurns: false })
            if (typeof thread?.cwd !== 'string' || !(await this.matchesTarget(target, thread.cwd))) throw new Error('来源会话已离开此项目工作区，请重新确认工作位置')
            const latest = await client.request('thread/turns/list', { threadId: target.threadId, limit: 1, itemsView: 'full', sortDirection: 'desc' })
            target = { ...target, cwd: await existingDirectory(thread.cwd), baseline: latest.data?.[0]?.id, executionTurn: undefined }
          } finally {
            client.close()
          }
        }
        await existingDirectory(target.cwd)
        target = { ...target, openedAt: target.openedAt ?? Date.now() }
        await this.openCodex(codexLink(target, draft), draft)
      }
      await this.commit(demo, current => {
        const selected = this.requireCard(current, id)
        selected.status = 'handed-off'
        selected.prompt = draft
        selected.snoozedUntil = undefined
        selected.target = { ...target!, draft, progress: demo ? undefined : 'draft', openedAt: target!.openedAt ?? Date.now() }
        selected.updatedAt = Date.now()
        if (fromDesktop) current.desktopCooldownUntil = selected.updatedAt + DESKTOP_COOLDOWN_MS
      })
    } finally {
      this.launching.delete(id)
    }
  }

  private async matchesTarget(target: NonNullable<TaskCard['target']>, cwd: string) {
    if (directoryKey(target.cwd) === directoryKey(cwd) && !target.workspace) return true
    const expected = target.workspace ?? await this.workspaceAt(target.cwd)
    const current = expected && await gitWorkspace(cwd).catch(() => null)
    return Boolean(expected && current && directoryKey(current.repository) === directoryKey(expected.repository) &&
      current.prefix.startsWith(expected.prefix))
  }

  private async workspaceAt(projectRoot: string): Promise<CardWorkspace | undefined> {
    const workspace = await gitWorkspace(projectRoot)
    return workspace ? { projectRoot, repository: workspace.repository, prefix: workspace.prefix } : undefined
  }

  async threadsForCard(id: string) {
    if (this.settings().mode === 'demo') return []
    const card = this.requireCard(this.data, id)
    if (!card.target || !['handed-off', 'resolved'].includes(card.status)) throw new Error('请先交接卡牌')
    const client = this.createClient()
    try {
      await client.connect(this.settings().executable, { allowSignedOut: true })
      const locations = await projectWorkspaces(card.target.workspace?.projectRoot ?? card.target.cwd)
      const threads = await listLocalThreads(client, [...new Set([card.target.cwd, ...locations])], 2)
      const candidates = await Promise.all(threads.map(async thread => await this.matchesTarget(card.target!, thread.cwd) ? thread : null))
      return candidates.flatMap(thread => thread ? [{ id: thread.id, name: thread.name, updatedAt: thread.updatedAt, cwd: thread.cwd }] : [])
    } finally {
      client.close()
    }
  }

  async bindThread(id: string, threadId: string) {
    const choice = (await this.threadsForCard(id)).find(thread => thread.id === threadId)
    if (!choice?.cwd) throw new Error('请从项目工作区的会话列表选择')
    const snapshot = this.requireCard(this.data, id)
    const workspace = snapshot.target!.workspace ?? await this.workspaceAt(snapshot.target!.cwd)
    await this.commit(false, data => {
      const card = this.requireCard(data, id)
      if (this.launching.has(id) || !['handed-off', 'resolved'].includes(card.status) || !card.target || card.target.threadId || card.target.cwd !== snapshot.target!.cwd) throw new Error('卡牌位置已变化，请重试')
      card.target = { ...card.target, threadId, cwd: choice.cwd!, workspace }
    })
  }

  private async gitContext(id: string, cleanup = false) {
    if (this.settings().mode === 'demo') throw new Error('Git 操作需要真实项目')
    if (this.fileError) throw this.fileError
    const card = this.requireCard(this.data, id)
    if (!card.target || (!cleanup && (!card.target.threadId || card.target.workspace?.removed))) throw new Error('先把卡牌关联到执行它的 Codex 会话')
    let projectRoot = card.target.workspace?.projectRoot ?? card.target.cwd
    let scope = await gitWorkspace(projectRoot)
    if (!scope || (card.target.workspace && directoryKey(card.target.workspace.repository) !== directoryKey(scope.repository))) throw new Error('原 Git 仓库已不可用')
    if (!card.target.workspace) {
      const registered = this.data.projects.find(item => item.id === card.projectId)
      const project = registered && await gitWorkspace(registered.root).catch(() => null)
      if (registered && project && directoryKey(project.repository) === directoryKey(scope.repository) && scope.prefix.startsWith(project.prefix)) {
        projectRoot = registered.root
        scope = project
      }
    }
    return { card, projectRoot, scope, target: card.target }
  }

  async cardCommits(id: string) {
    const { scope, projectRoot, target } = await this.gitContext(id)
    const locations = [...new Map([target.cwd, projectRoot].map(cwd => [directoryKey(cwd), cwd])).values()]
    const commits = new Map<string, CardCommit>()
    // Prefer the project's checkout when the same commit is already there.
    for (const cwd of locations) {
      const location = await gitWorkspace(cwd).catch(() => null)
      if (!location || directoryKey(location.repository) !== directoryKey(scope.repository)) continue
      for (const commit of await commitCandidates(cwd, target.workspace?.base).catch(() => [])) commits.set(commit.sha, commit)
    }
    return [...commits.values()]
  }

  async bindCommit(id: string, sha: string, cwd: string) {
    const option = (await this.cardCommits(id)).find(commit => commit.sha === sha && commit.cwd === cwd)
    if (!option) throw new Error('请从项目和任务工作区的提交列表选择')
    const { card, scope, projectRoot, target } = await this.gitContext(id)
    const original = await verifyCardCommit(option.cwd, scope, option.sha)
    const applied = await gitAncestor(projectRoot, original.sha) ? { ...original, cwd: projectRoot } : undefined
    await this.commit(false, data => {
      const selected = this.requireCard(data, id)
      if (this.launching.has(id) || selected.git || selected.target?.threadId !== target.threadId) throw new Error('这张卡已关联提交或会话已变化')
      if (data.cards.some(item => item.id !== card.id && item.git?.original.sha === sha &&
        directoryKey(item.target?.workspace?.repository ?? item.git.original.cwd) === directoryKey(scope.repository))) {
        throw new Error('此提交已关联另一张卡牌')
      }
      selected.target!.workspace = { projectRoot, repository: scope.repository, prefix: scope.prefix, base: target.workspace?.base }
      selected.git = { original, applied }
    })
  }

  async previewCardGit(id: string, kind: GitCardAction) {
    this.gitPreviews.delete(id)
    const { card, projectRoot, scope } = await this.gitContext(id)
    if (!card.git || card.git.pending || card.git.undo) throw new Error('这张卡当前没有可操作的提交')
    if (kind === 'apply' && card.git.applied) throw new Error('改动已经纳入项目')
    const source = card.git.applied ?? card.git.original
    const preview = await previewGit(kind, kind === 'apply' ? projectRoot : source.cwd, scope, source.sha)
    if (!preview.blocked) {
      preview.confirmation = randomUUID()
      this.gitPreviews.set(id, preview)
    }
    return preview
  }

  private async withGitOperation<T>(id: string, run: (context: Awaited<ReturnType<TaskInbox['gitContext']>>) => Promise<T>, cleanup = false) {
    const context = await this.gitContext(id, cleanup)
    const key = directoryKey(context.scope.repository)
    if (this.repositoriesBusy.has(key) || this.launching.has(id)) throw new Error('此仓库正在处理另一项海克斯操作')
    this.repositoriesBusy.add(key)
    this.launching.add(id)
    const operation = run(context)
    this.gitOperations.add(operation)
    try { return await operation }
    finally {
      this.gitOperations.delete(operation)
      this.repositoriesBusy.delete(key)
      this.launching.delete(id)
    }
  }

  async cleanupWorktree(id: string, confirm: (root: string, branch: string) => Promise<boolean>) {
    await this.withGitOperation(id, async ({ scope }) => {
      const card = this.requireCard(this.data, id)
      const target = card.target
      if (card.status !== 'resolved' || !target?.workspace?.base || target.workspace.removed ||
        card.git?.pending || card.git?.undo?.history === 'pending' || (card.git && !card.git.applied && !card.git.undo)) {
        throw new Error('请先完成卡牌、处理关联提交并同步撤销记录')
      }
      const removed = await removeTaskWorktree(this.home, id, scope, target.cwd, async (root, branch) => {
        if (!await confirm(root, branch)) return false
        const client = this.createClient()
        try {
          await client.connect(this.settings().executable, { allowSignedOut: true })
          if (target.threadId) await checkThreadIdle(client, target.threadId)
          if ((await listLocalThreads(client, [target.cwd], 4)).some(thread => thread.active)) throw new Error('工作区还有运行中的会话')
          return true
        } finally { client.close() }
      })
      if (removed) await this.commit(false, data => {
        this.requireCard(data, id).target!.workspace!.removed = true
        this.gitPreviews.delete(id)
      })
    }, true)
  }

  async confirmCardGit(id: string, confirmation: string) {
    const preview = this.gitPreviews.get(id)
    if (!preview || preview.confirmation !== confirmation) throw new Error('预览已失效，请重新打开')
    this.gitPreviews.delete(id)
    await this.withGitOperation(id, async ({ card, scope, target }) => {
      if (!card.git || card.git.pending || card.git.undo) throw new Error('卡牌的 Git 状态已变化，请重新预览')
      const client = this.createClient()
      try {
        await client.connect(this.settings().executable, { allowSignedOut: true })
        const threadCwd = await checkThreadIdle(client, target.threadId!)
        if (!(await this.matchesTarget(target, threadCwd))) throw new Error('原 Codex 会话已经离开此仓库')
        await this.commit(false, data => {
          const selected = this.requireCard(data, id)
          if (selected.git?.pending || selected.git?.undo || !selected.git) throw new Error('卡牌的 Git 状态已变化')
          selected.git.pending = { ...preview, confirmation: undefined }
          selected.target!.cwd = threadCwd
        })
        let failure: unknown
        try { await executePreview(preview, scope) } catch (error) {
          if (error instanceof GitPreviewChanged) {
            await this.commit(false, data => { this.requireCard(data, id).git!.pending = undefined })
            throw error
          }
          failure = error
        }
        const recovered = await this.storeGitOutcome(id, scope)
        if (!recovered) throw failure ?? new Error('Git 操作没有生成新提交，请重新预览')
        if (preview.kind === 'undo') await this.syncHistory(id, client)
      } finally { client.close() }
    })
  }

  private async storeGitOutcome(id: string, scope: { repository: string; prefix: string }) {
    const card = this.requireCard(this.data, id)
    const pending = card.git?.pending
    if (!pending || !card.target?.threadId) throw new Error('没有待核对的 Git 操作')
    const result = await recoverGit(pending, scope)
    await this.commit(false, data => {
      const selected = this.requireCard(data, id)
      if (!selected.git || !selected.target?.threadId) throw new Error('卡牌 Git 记录不完整')
      if (result && pending.kind === 'apply') selected.git.applied = result
      if (result && pending.kind === 'undo') {
        selected.git.undo = { ...result, source: pending.source, threadId: selected.target.threadId, threadCwd: selected.target.cwd, history: 'pending' }
        selected.status = 'resolved'
      }
      selected.git.pending = undefined
      selected.updatedAt = Date.now()
    })
    return result
  }

  async recoverCardGit(id: string) {
    await this.withGitOperation(id, async ({ scope }) => { await this.storeGitOutcome(id, scope) })
  }

  async retryCardHistory(id: string) {
    await this.withGitOperation(id, async () => {
      const client = this.createClient()
      try {
        await client.connect(this.settings().executable, { allowSignedOut: true })
        await this.syncHistory(id, client)
      } finally { client.close() }
    })
  }

  private async syncHistory(id: string, client: CodexClient) {
    const card = this.requireCard(this.data, id)
    const undo = card.git?.undo
    if (!undo || !card.target) throw new Error('卡牌没有可同步的撤销记录')
    if (undo.history === 'synced') return
    try {
      const cwd = await checkThreadIdle(client, undo.threadId)
      if (!(await this.matchesTarget(card.target, cwd))) throw new Error('原 Codex 会话已经离开此仓库')
      await writeUndoHistory(client, undo.threadId, undo.sha)
      await this.commit(false, data => {
        const operation = this.requireCard(data, id).git?.undo
        if (operation?.sha === undo.sha && operation.threadId === undo.threadId) {
          operation.threadCwd = cwd
          operation.history = 'synced'
        }
      })
    } catch (error) {
      throw new Error(`代码已撤销，记录待同步：${(error as Error).message}`)
    }
  }

  resetMode() {
    this.details = { candidates: [], status: 'idle', message: '', running: false, quotaRemaining: null }
    this.publish()
    this.scheduleReminder()
  }

  private syncTarget(card: TaskCard) {
    const target = card.target
    if (!target || target.workspace?.removed || !(card.status === 'handed-off' || (card.status === 'resolved' && !target.threadId))) return false
    return !this.data.projects.some(project => project.inactive && (project.id === card.projectId ||
      directoryKey(project.root) === directoryKey(target.workspace?.projectRoot ?? target.cwd)))
  }

  async start() {
    if (this.settings().mode === 'demo') { await this.showDemo(); return }
    if (this.fileError) throw this.fileError
    if (!this.data.projects.some(project => !project.inactive) && !this.data.cards.some(card => this.syncTarget(card))) throw new Error('先添加一个 Codex 项目目录')
    this.details.running = this.settings().rescanMinutes !== 0
    await this.sync()
  }

  async stop() {
    this.details.running = false
    clearTimeout(this.timer)
    this.active?.controller.abort()
    this.active?.client.close()
    this.details.status = 'idle'
    this.details.message = ''
    this.publish()
    await this.current
    await Promise.allSettled(this.gitOperations)
    await this.writes
  }

  sync() {
    if (this.settings().mode === 'demo') return this.showDemo()
    if (this.fileError) return Promise.reject(this.fileError)
    if (this.current) return this.current
    clearTimeout(this.timer)
    const attempt = { controller: new AbortController(), client: this.createClient() }
    this.active = attempt
    this.current = this.scan(attempt).finally(() => {
      this.active = undefined
      this.current = undefined
      const interval = this.settings().rescanMinutes ?? 5
      if (this.details.running && interval > 0) this.timer = setTimeout(() => void this.sync(), interval * 60_000)
    })
    return this.current
  }

  private async scan({ controller, client }: NonNullable<TaskInbox['active']>) {
    const check = () => controller.signal.throwIfAborted()
    const settings = this.settings()
    this.details.status = 'syncing'
    this.details.message = '正在同步本机 Codex 会话…'
    this.publish()
    let inspected = 0
    let newCards = 0
    const started = Date.now()
    const trace: string[] = []
    const step = (event: string) => {
      trace.push(`+${Date.now() - started}ms ${event}`)
      if (trace.length > 60) trace.shift()
    }
    client.onRequest = step
    step('TaskInbox.scan → syncing')
    try {
      const projects = this.data.projects.filter(project => !project.inactive)
      step(`项目数=${projects.length}  模型=${settings.model || '默认'}`)
      const excluded = new Set(this.data.projects.filter(project => project.inactive).map(project => directoryKey(project.root)))
      for (const card of this.data.cards) {
        if (card.target?.workspace?.base && excluded.has(directoryKey(card.target.workspace.projectRoot))) excluded.add(directoryKey(card.target.cwd))
      }
      const locations = await Promise.all(projects.map(async project =>
        (await projectWorkspaces(project.root).catch(() => [project.root])).filter(root => !excluded.has(directoryKey(root)))))
      check()
      const roots = [...new Set([
        ...locations.flat(),
        ...this.data.cards.flatMap(card => this.syncTarget(card) && card.target && !excluded.has(directoryKey(card.target.cwd)) ? [card.target.cwd] : []),
      ])]
      if (!roots.length) { this.details.message = '添加一个 Codex 项目目录后即可同步'; return }
      const analysisRoot = path.join(this.home, 'card-analysis')
      await mkdir(analysisRoot, { recursive: true })
      check()
      step('连接 Codex')
      const account = await client.connect(settings.executable, { allowSignedOut: true, cwd: analysisRoot })
      check()
      const threads = await listLocalThreads(client, roots, 4)
      check()
      step(`关联草稿及核对执行状态  会话数=${threads.length}`)
      await this.reconcileDrafts(client, threads, check)
      await this.trackExecutions(client, threads, check)
      check()
      if (!account || !['chatgpt', 'chatgptAuthTokens'].includes(account.type)) throw new Error('请登录 ChatGPT 后生成卡牌')
      this.quotaBlocked = false
      const updateQuota = (value: any) => {
        const limit = value?.rateLimitsByLimitId?.codex ?? value?.rateLimits
        const windows = [limit?.primary, limit?.secondary].filter(window => Number.isFinite(window?.usedPercent) && (!window.resetsAt || window.resetsAt * 1000 > Date.now()))
        this.details.quotaRemaining = windows.length ? Math.max(0, 100 - Math.max(...windows.map(window => window.usedPercent))) : null
        this.quotaBlocked = this.details.quotaRemaining === 0 || Boolean(limit?.rateLimitReachedType)
      }
      client.onQuota = updateQuota
      await client.limits().catch(() => {})
      const configuration = await client.request('config/read', { includeLayers: false, cwd: analysisRoot })
      const config = {
        features: { shell_tool: false, apps: false, plugins: false, hooks: false, memories: false },
        memories: { use_memories: false, generate_memories: false },
        web_search: 'disabled',
        mcp_servers: Object.fromEntries(Object.keys(configuration?.config?.mcp_servers ?? {}).map(name => [name, { enabled: false }])),
      }
      // Give each project its newest changed chat before processing additional chats.
      const models = settings.model ? [] : await client.listModels()
      const model = settings.model || models.find(item => item.isDefault)?.model || models[0]?.model
      const cutoff = Math.floor(Date.now() / 1000) - 21 * 86400
      // Explicit registration wins. Shared worktrees otherwise belong to the first registered project.
      const owners = new Map(projects.map((project, index) => [directoryKey(project.root), index]))
      locations.forEach((paths, index) => {
        for (const cwd of paths) if (!owners.has(directoryKey(cwd))) owners.set(directoryKey(cwd), index)
      })
      const groups = projects.map(() => [] as LocalThread[])
      for (const thread of threads) {
        const owner = owners.get(directoryKey(thread.cwd))
        if (owner !== undefined && !thread.active && thread.updatedAt >= cutoff &&
          (this.data.reviewed[thread.id] ?? 0) < thread.updatedAt) groups[owner].push(thread)
      }
      const maxJobs = 6
      for (let index = 0; index < maxJobs && inspected < maxJobs; index++) {
        if (!groups.some(group => group[index])) break
        for (const [projectIndex, project] of projects.entries()) {
          check()
          const thread = groups[projectIndex][index]
          if (!thread || (this.data.reviewed[thread.id] ?? 0) >= thread.updatedAt || inspected >= maxJobs || this.quotaBlocked || this.limitReached(settings)) continue
          if (!this.data.projects.some(item => item.id === project.id && !item.inactive)) continue
          const excerpts = await readExcerpts(client, thread.id)
          check()
          if (!excerpts.length) {
            // A new thread may only have an unfinished turn. Allow it to be checked next sync.
            continue
          }
          const previous = this.data.cards.filter(card => card.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 35)
          await this.commit(false, data => {
            const today = day()
            data.usage = { day: today, calls: (data.usage.day === today ? data.usage.calls : 0) + 1 }
          })
          check()
          inspected++
          step(`分析第 ${inspected} 个会话`)
          const result = parseReview(await client.run(analysisRoot, reviewPrompt(project.notes, excerpts, previous, thread.id), {
            model, reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier,
            ephemeral: true, signal: controller.signal, schema: reviewSchema, config,
          }), excerpts)
          check()
          newCards += await this.commit(false, data => {
            if (!data.projects.some(item => item.id === project.id && !item.inactive)) return 0
            let added = 0
            for (const id of result.resolvedIds) {
              const card = data.cards.find(item => item.id === id && item.projectId === project.id)
              if (!card || !previous.some(item => item.id === id)) continue
              const sourceDone = openCard(card) && card.source?.threadId === thread.id && card.source.updatedAt < thread.updatedAt
              const targetDone = card.status === 'handed-off' && card.target?.threadId === thread.id &&
                card.target.progress === 'review' && excerpts.some(entry => entry.role === 'assistant' && entry.turnId === card.target?.executionTurn)
              if (sourceDone || targetDone) {
                card.status = 'resolved'
                card.updatedAt = Date.now()
              }
            }
            for (const suggestion of result.suggestions) {
              const source = { threadId: thread.id, threadName: thread.name, updatedAt: thread.updatedAt, turnId: excerpts[suggestion.excerpt].turnId, quote: suggestion.quote }
              const same = data.cards.find(card => card.projectId === project.id && card.source?.threadId === thread.id && (
                (card.id === suggestion.existingId && openCard(card)) ||
                (card.source.turnId === source.turnId && card.source.quote === source.quote && card.prompt === suggestion.prompt)
              ))
              if (same) {
                if (openCard(same) && (same.source?.updatedAt ?? 0) <= thread.updatedAt) {
                  Object.assign(same, { ...this.cardFields(suggestion), source, updatedAt: Date.now() })
                }
              } else {
                added++
                data.cards.push({ id: randomUUID(), projectId: project.id, ...this.cardFields(suggestion), source, status: 'ready', updatedAt: Date.now() })
              }
            }
            data.reviewed[thread.id] = thread.updatedAt
            return added
          })
        }
        if (this.quotaBlocked || this.limitReached(settings)) break
      }
      this.details.updatedAt = Date.now()
      this.details.message = this.quotaBlocked ? 'Codex 额度已用完，保留待处理会话'
        : this.limitReached(settings) ? '已达到今天的出牌次数上限'
          : newCards ? `新增 ${newCards} 张待办卡牌`
            : inspected ? '已检查更新的会话，暂无新待办'
              : threads.length ? '暂无需要重新检查的会话' : '已添加的目录还没有本机 Codex 会话'
    } catch (error) {
      if (controller.signal.aborted) return
      this.details.status = 'error'
      this.details.message = (error as Error).message
      step(`syncing → error  running=${this.details.running}  inspected=${inspected}  newCards=${newCards}`)
      this.details.lastSyncError = [
        new Date(started).toISOString(), ...trace,
        error instanceof Error ? error.stack || error.message : String(error),
      ].join('\n')
      console.error('[Hextech sync]', this.details.lastSyncError)
      if (/workspace routing discovery timed out/i.test(this.details.message)) {
        this.details.message = 'Codex 工作区路由查询超时，本轮同步未完成。可点击刷新重试。'
      }
    } finally {
      client.close()
      if (controller.signal.aborted) { this.details.status = 'idle'; this.details.message = ''; this.publish() } else {
        if (this.details.status !== 'error') this.details.status = 'waiting'
        this.publish()
      }
    }
  }

  private cardFields(suggestion: Pick<TaskCard, 'title' | 'reason' | 'prompt' | 'route' | 'choices'>) {
    return { title: suggestion.title, reason: suggestion.reason, prompt: suggestion.prompt, route: suggestion.route, choices: suggestion.choices }
  }

  private limitReached(settings: Settings) {
    return Boolean(settings.dailyLimit && this.data.usage.day === day() && this.data.usage.calls >= settings.dailyLimit)
  }

  private async trackExecutions(client: CodexClient, threads: LocalThread[], check: () => void) {
    for (const card of this.data.cards) {
      const target = card.target
      if (!this.syncTarget(card) || card.status !== 'handed-off' || !target?.threadId || !target.draft ||
        target.progress === 'review' || target.progress === 'failed' ||
        !threads.some(thread => thread.id === target.threadId && directoryKey(thread.cwd) === directoryKey(target.cwd))) continue
      check()
      const update = await executionProgress(client, target).catch(() => undefined)
      check()
      if (!update || target.progress === update.progress) continue
      await this.commit(false, data => {
        const current = this.requireCard(data, card.id)
        if (current.status !== 'handed-off' || current.target?.threadId !== target.threadId ||
          current.target?.draft !== target.draft || current.target?.baseline !== target.baseline) return
        Object.assign(current.target!, update)
        current.updatedAt = Date.now()
      })
    }
  }

  private async reconcileDrafts(client: CodexClient, threads: LocalThread[], check: () => void) {
    const pending = this.data.cards.filter(card => this.syncTarget(card) && card.target?.openedAt && !card.target.threadId && card.target.draft)
    if (!pending.length) return
    const known = new Set(this.data.cards.map(card => card.target?.threadId).filter(Boolean))
    const matches = new Map<string, string[]>()
    for (const thread of threads) {
      if (known.has(thread.id)) continue
      const candidates = pending.filter(card => directoryKey(card.target!.cwd) === directoryKey(thread.cwd) &&
        thread.createdAt >= Math.floor(card.target!.openedAt! / 1000))
      if (!candidates.length) continue
      check()
      const first = await firstUserMessage(client, thread.id).catch(() => '')
      check()
      const matching = candidates.filter(card => first && card.target!.draft === first)
      if (matching.length !== 1) continue
      const id = matching[0].id
      matches.set(id, [...(matches.get(id) ?? []), thread.id])
    }
    if ([...matches.values()].some(ids => ids.length === 1)) await this.commit(false, data => {
      for (const [id, ids] of matches) {
        const card = data.cards.find(item => item.id === id)
        if (!this.launching.has(id) && ids.length === 1 && card?.target && ['handed-off', 'resolved'].includes(card.status) && !card.target.threadId) card.target.threadId = ids[0]
      }
    })
  }
}
