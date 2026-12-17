import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CardCommit, CardWorkspace, GitCardAction, GitPreview, InboxProject, InboxState, Settings, TaskCard } from '../src/shared'
import { CodexClient } from './codex'
import { validId, codexLink, directoryKey, executionProgress, firstUserMessage, listLocalThreads, parseReview, readExcerpts, reviewPrompt, reviewSchema, type LocalThread } from './inbox-codex'
import { commitCandidates, executePreview, gitAncestor, gitHead, GitPreviewChanged, gitWorkspace, previewGit, projectWorkspaces, recoverGit, removeTaskWorktree, taskWorktree, verifyCardCommit } from './inbox-git'
import { checkThreadIdle, writeUndoHistory } from './inbox-history'

import { planningPrompt, planningSchema, rankIdeas } from './planning'

interface InboxFile {
  memoryVersion?: number
  pausedPlanning?: boolean
  events?: string[]
  version: 1
  projects: InboxProject[]
  cards: TaskCard[]
  reviewed: Record<string, number>
  usage: { day: string; calls: number }
  desktopCooldownUntil?: number
}
export const DESKTOP_COOLDOWN_MS = 10 * 60_000

const emptyFile = (): InboxFile => ({ memoryVersion: 1, version: 1, projects: [], cards: [], reviewed: {}, usage: { day: '', calls: 0 } })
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
  private executions = new Map<string, { client: CodexClient; controller: AbortController; done: Promise<void> }>()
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
      if (!parsed.memoryVersion) {
        parsed.reviewed = {}
        parsed.memoryVersion = 1
      }
      for (const card of parsed.cards) {
        if (card.automatic && card.target?.progress === 'running') {
          card.target.progress = 'failed'
          card.failure = '上次退出时任务未确认结束，请核对会话再重试。'
        }
      }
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
    return Boolean(this.executions.size || this.active || this.gitOperations.size || this.launching.size)
  }

  get state(): InboxState {
    const demo = this.settings().mode === 'demo'
    const { projects, cards, usage, desktopCooldownUntil, events, pausedPlanning } = demo ? this.demo : this.data
    return structuredClone({
      ...this.details, events, pausedPlanning, executing: [...this.executions.keys()], projects: projects.filter(project => !project.inactive), cards: cards.map(card => {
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
    const text = prompt.trim()
    if (text.length > 16000) throw new Error('任务超过 16000 字符，请拆分')
    if (!text) throw new Error('请输入要做的事')
    await this.commit(this.settings().mode === 'demo', data => {
      if (projectId && !data.projects.some(project => project.id === projectId && !project.inactive)) throw new Error('项目已移出同步')
      data.cards.push({ id: randomUUID(), projectId: projectId ?? null, title: text.split('\n')[0].slice(0, 80), reason: '', prompt: text, route: projectId ? 'project' : 'standalone', status: 'ready', updatedAt: Date.now() })
    })
  }

  async disposition(id: string, status: 'ready' | 'later' | 'dismissed' | 'resolved') {
    await this.commit(this.settings().mode === 'demo', data => {
      if (this.launching.has(id) || this.executions.has(id)) throw new Error('卡牌正在交接或执行')
      const card = this.requireCard(data, id)
      if (status === 'ready' && (card.git || card.target?.workspace?.removed)) throw new Error('这张卡保留 Git 记录，请新建任务继续工作')
      if (status === 'resolved' && card.projectId) {
        const project = data.projects.find(p => p.id === card.projectId)
        if (project) project.plannedAt = undefined
        this.record(data, '验收完成 · ' + card.title)
      }
      card.status = status
      card.snoozedUntil = status === 'later' ? Date.now() + 60 * 60 * 1000 : undefined
      card.updatedAt = Date.now()
      if (status === 'ready') { card.target = undefined; card.automatic = undefined; card.failure = card.result = undefined }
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

  async handoff(id: string, prompt: string, projectId?: string, standalone = false, fromDesktop = false, direct = false, execute = false, write = false) {
    if (this.launching.has(id) || this.executions.has(id)) throw new Error('卡牌正在交接或执行')
    const demo = this.settings().mode === 'demo'
    const data = demo ? this.demo : this.data
    const card = this.requireCard(data, id)
    if (card.status === 'dismissed' || card.status === 'resolved') throw new Error('请先将卡牌放回待办')
    const draft = prompt.trim()
    if (draft.length > 16000) throw new Error('任务超过 16000 字符，请拆分')
    if (!draft) throw new Error('请输入要交给 Codex 的事项')
    if (execute && !demo && (this.executions.size || this.launching.size)) throw new Error('请等待当前任务结束')
    if (execute && card.target?.progress === 'review') throw new Error('执行已结束，请先验收')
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
        if (!execute && target.threadId) {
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
        if (execute) {
          await this.beginExecution(id, target, draft, write, fromDesktop)
          return
        }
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

  async cancelExecution(id: string) {
    const task = this.executions.get(id)
    if (!task) return
    const target = this.data.cards.find(c => c.id === id)?.target
    if (target?.threadId && target.executionTurn) {
      await task.client.request('turn/interrupt', { threadId: target.threadId, turnId: target.executionTurn }).catch(() => {})
    }
    task.controller.abort()
    task.client.close()
    await task.done
  }

  async shutdown() {
    await Promise.all([...this.executions.keys()].map(id => this.cancelExecution(id)))
    await this.stop()
  }

  private async beginExecution(id: string, target: NonNullable<TaskCard['target']>, draft: string, write: boolean, desktop: boolean) {
    const settings = this.settings()
    if (this.limitReached(settings) || this.quotaBlocked) throw new Error('调用次数或账号额度已用完')
    const client = this.createClient()
    const controller = new AbortController()
    const trace: string[] = []
    client.onRequest = event => { trace.push(event); if (trace.length > 30) trace.shift() }
    client.onProgress = stage => {
      if (this.details.executionStage !== stage) {
        this.details.executionStage = stage
        this.publish()
      }
    }
    const job = { client, controller, done: Promise.resolve() }
    this.executions.set(id, job)
    const run = async () => {
      try {
        client.onProgress('正在连接 Codex…')
        await client.connect(settings.executable, { cwd: target.cwd })
        controller.signal.throwIfAborted()
        if (target.threadId) {
          const cwd = await existingDirectory(await checkThreadIdle(client, target.threadId))
          if (!await this.matchesTarget(target, cwd)) throw new Error('执行会话不在预期项目内')
          target = { ...target, cwd }
        }
        const configuration = await client.request('config/read', { includeLayers: false, cwd: target.cwd })
        const result = await client.run(target.cwd, draft, {
          model: settings.model, reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier,
          signal: controller.signal, write, resume: target.threadId,
          config: {
            features: { apps: false, plugins: false, hooks: false }, web_search: 'disabled',
            mcp_servers: Object.fromEntries(Object.keys(configuration?.config?.mcp_servers ?? {}).map(key => [key, { enabled: false }])),
          },
          beforeTurn: async threadId => {
            if (!validId(threadId)) throw new Error('无效执行会话')
            controller.signal.throwIfAborted()
            await this.reserveCall(settings)
            await this.commit(false, data => {
              const card = this.requireCard(data, id)
              card.target!.threadId = threadId
              this.record(data, '发送任务 · ' + card.title + (write ? ' · 工作区写入' : ' · 只读'))
            })
          },
          onTurn: async turn => {
            client.onProgress('Codex 已接收，正在执行…')
            await this.commit(false, data => { this.requireCard(data, id).target!.executionTurn = turn })
          },
        })
        controller.signal.throwIfAborted()
        await this.commit(false, data => {
          const card = this.requireCard(data, id)
          card.result = result.length > 12000 ? result.slice(0, 6000) + '\n[…已截取，请打开原会话查看全文…]\n' + result.slice(-6000) : result
          card.target!.progress = 'review'
          card.updatedAt = Date.now()
          this.record(data, '执行回合结束，等待验收 · ' + card.title)
        })
      } catch (error) {
        await this.commit(false, data => {
          const card = this.requireCard(data, id)
          card.failure = controller.signal.aborted ? '已请求停止，请核对会话中的执行结果' : (error as Error).message
          card.target!.progress = 'failed'
          card.updatedAt = Date.now()
          const stack = controller.signal.aborted ? '' : (error as Error).stack
          if (stack) console.error('[Hextech execution]', stack)
          this.record(data, ['任务中断 · ' + card.title + ' · ' + card.failure, ...trace, stack].join('\n'))
        })
      }
    }
    try {
      await this.commit(false, data => {
        const card = this.requireCard(data, id)
        card.automatic = true
        card.prompt = draft
        card.result = card.failure = undefined
        card.status = 'handed-off'
        card.updatedAt = Date.now()
        card.target = { ...target, draft, openedAt: Date.now(), executionTurn: undefined, progress: 'running' }
        if (desktop) data.desktopCooldownUntil = card.updatedAt + DESKTOP_COOLDOWN_MS
        this.record(data, '开始连接 · ' + card.title)
      })
    } catch (error) { this.executions.delete(id); throw error }
    job.done = run().catch(error => console.error('任务记录保存失败', error)).finally(() => {
      client.close()
      this.executions.delete(id)
      this.details.executionStage = undefined
      this.publish()
    })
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
    if (this.repositoriesBusy.has(key) || this.launching.has(id) || this.executions.has(id)) throw new Error('此仓库正在处理另一项海克斯操作')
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

  async planningPreference(paused: boolean) {
    if (this.settings().mode === 'demo') return
    await this.commit(false, data => { data.pausedPlanning = paused })
  }

  async muteIdea(id: string, muted: boolean) {
    await this.commit(false, data => {
      const card = this.requireCard(data, id)
      const project = data.projects.find(p => p.id === card.projectId)
      if (!project || !card.idea) throw new Error('找不到建议方向')
      const kinds = new Set(project.muted)
      if (muted) kinds.add(card.idea.kind)
      else kinds.delete(card.idea.kind)
      project.muted = [...kinds]
      if (muted) for (const other of data.cards) {
        if (other.projectId === project.id && other.idea?.kind === card.idea.kind && openCard(other)) other.status = 'dismissed'
      }
    })
  }

  private record(data: InboxFile, text: string) {
    data.events = [new Date().toLocaleString('zh-CN') + '  ' + text, ...(data.events ?? [])].slice(0, 120)
  }

  private async reserveCall(settings: Settings) {
    await this.commit(false, data => {
      const today = day()
      const calls = data.usage.day === today ? data.usage.calls : 0
      if (settings.dailyLimit && calls >= settings.dailyLimit) throw new Error('已达到每日调用上限')
      data.usage = { day: today, calls: calls + 1 }
    })
  }

  sync(refresh?: string) {
    if (this.settings().mode === 'demo') return this.showDemo()
    if (this.fileError) return Promise.reject(this.fileError)
    if (this.current) return this.current
    clearTimeout(this.timer)
    const attempt = { controller: new AbortController(), client: this.createClient() }
    this.active = attempt
    this.current = this.scan(attempt, refresh).finally(() => {
      this.active = undefined
      this.current = undefined
      const interval = this.settings().rescanMinutes ?? 5
      if (this.details.running && interval > 0) this.timer = setTimeout(() => void this.sync(), interval * 60_000)
    })
    return this.current
  }

  private async scan({ controller, client }: NonNullable<TaskInbox['active']>, refresh?: string) {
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
      const connect = () => client.connect(settings.executable, { allowSignedOut: true, cwd: analysisRoot })
      const account = await connect().catch(async error => {
        check()
        if (!/workspace routing discovery timed out/i.test(error.message)) throw error
        step('工作区路由超时，仅重试连接一次')
        await new Promise(resolve => setTimeout(resolve, 500))
        check()
        return connect()
      })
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

      // Explicit registration wins. Shared worktrees otherwise belong to the first registered project.
      const owners = new Map(projects.map((project, index) => [directoryKey(project.root), index]))
      locations.forEach((paths, index) => {
        for (const cwd of paths) if (!owners.has(directoryKey(cwd))) owners.set(directoryKey(cwd), index)
      })
      const groups = projects.map(() => [] as LocalThread[])
      for (const thread of threads) {
        const owner = owners.get(directoryKey(thread.cwd))
        if (owner !== undefined && !thread.active &&
          (this.data.reviewed[thread.id] ?? 0) < thread.updatedAt) groups[owner].push(thread)
      }
      const maxJobs = 6
      step(`待分析 ${groups.flat().length} · 忙碌 ${threads.filter(t => t.active).length} · 未更新或未归属 ${threads.filter(t => !t.active).length - groups.flat().length}`)
      for (let index = 0; inspected < maxJobs; index++) {
        if (!groups.some(group => group[index])) break
        for (const [projectIndex, project] of projects.entries()) {
          check()
          const thread = groups[projectIndex][index]
          if (!thread || (this.data.reviewed[thread.id] ?? 0) >= thread.updatedAt || inspected >= maxJobs || this.quotaBlocked || this.limitReached(settings)) continue
          if (!this.data.projects.some(item => item.id === project.id && !item.inactive)) continue
          let coverage = ''
          const excerpts = await readExcerpts(client, thread.id, summary => { coverage = summary; step(project.name + ' · ' + summary) })
          check()
          if (!excerpts.length) {
            // A new thread may only have an unfinished turn. Allow it to be checked next sync.
            continue
          }
          const previous = this.data.cards.filter(card => card.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 35)
          await this.reserveCall(settings)
          check()
          inspected++
          step(`分析第 ${inspected} 个会话`)
          const result = parseReview(await client.run(analysisRoot, reviewPrompt(project.notes, excerpts, previous, thread.id, project.memories?.find(m => m.threadId === thread.id)), {
            model, reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier,
            ephemeral: true, signal: controller.signal, schema: reviewSchema, config,
          }), excerpts)
          check()
          newCards += await this.commit(false, data => {
            const current = data.projects.find(item => item.id === project.id && !item.inactive)
            if (!current) return 0
            if (result.memory) {
              current.memories = [{ ...result.memory, threadId: thread.id, name: thread.name, updatedAt: thread.updatedAt, coverage },
                ...(current.memories ?? []).filter(m => m.threadId !== thread.id)].sort((a,b) => b.updatedAt - a.updatedAt).slice(0, 100)
            }
            let added = 0
            for (const id of result.resolvedIds) {
              const card = data.cards.find(item => item.id === id && item.projectId === project.id)
              if (!card || !previous.some(item => item.id === id)) continue
              const sourceDone = openCard(card) && card.source?.threadId === thread.id && card.source.updatedAt < thread.updatedAt
              const targetDone = !card.automatic && card.status === 'handed-off' && card.target?.threadId === thread.id &&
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
            step(`${project.name} · 已分析 · 建议 ${result.suggestions.length} · 新增 ${added} · 更新或重复 ${result.suggestions.length - added}`)
            data.reviewed[thread.id] = thread.updatedAt
            return added
          })
        }
        if (this.quotaBlocked || this.limitReached(settings)) break
      }
      // Plan from durable summaries even if every thread is unchanged.
      const ready = this.state.cards.filter(card => card.status === 'ready' && (!refresh || refresh === 'all' || card.projectId === refresh))
      const eligible = this.data.projects.filter(p => !p.inactive && p.memories?.length &&
        (!refresh || refresh === 'all' || refresh === p.id) &&
        (refresh || Date.now() - (p.plannedAt ?? 0) >= 6 * 3600_000))
        .sort((a,b) => (a.plannedAt ?? 0) - (b.plannedAt ?? 0))
      const plan = eligible[0]
      let planned = false
      if (plan && (!this.data.pausedPlanning || refresh) && (refresh || ready.length < 3) &&
        !this.quotaBlocked && !this.limitReached(settings)) {
        check()
        const previous = this.data.cards.filter(c => c.projectId === plan.id).sort((a,b) => b.updatedAt - a.updatedAt)
        await this.reserveCall(settings)
        check()
        step(`${plan.name} · 主动规划 · 最近 ${Math.min(12,plan.memories!.length)} 份摘要`)
        const raw = await client.run(analysisRoot, planningPrompt(plan, previous), {
          model, reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier,
          ephemeral: true, signal: controller.signal, schema: planningSchema, config,
        })
        check()
        planned = true
        newCards += await this.commit(false, data => {
          const current = data.projects.find(p => p.id === plan.id && !p.inactive)
          if (!current || (data.pausedPlanning && !refresh)) return 0
          const { total, ranked } = rankIdeas(raw, current, data.cards.filter(c => c.projectId === plan.id))
          const picks = ranked.slice(0, refresh ? 3 : 3 - ready.length)
          step(`候选 ${total} · 重复、低分或无依据 ${total-ranked.length} · 出牌 ${picks.length}`)
          current.plannedAt = Date.now()
          if (refresh && picks.length) for (const old of data.cards) {
            if (old.idea && old.projectId === plan.id && openCard(old) && ready.some(c => c.id === old.id) && !this.launching.has(old.id)) {
              old.status = 'later'
              old.snoozedUntil = Date.now() + 24 * 3600_000
            }
          }
          for (const [index, pick] of picks.entries()) data.cards.push({
            ...pick, id: randomUUID(), projectId: plan.id, status: 'ready', route: 'project', updatedAt: Date.now() - index,
          })
          return picks.length
        })
      } else step(this.data.pausedPlanning ? '主动规划已暂停' : !plan ? '暂无摘要或规划冷却中' : '已有三张待办或额度受限')
      this.details.updatedAt = Date.now()
      this.details.message = this.quotaBlocked ? 'Codex 额度已用完，保留待处理会话'
        : this.limitReached(settings) ? '已达到今天的出牌次数上限'
          : newCards ? `新增 ${newCards} 张待办卡牌`
            : planned ? '已规划，暂无新方向，保留原卡牌'
              : refresh && !plan ? '暂无可用摘要，请先同步项目会话'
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
      const summary = controller.signal.aborted ? '同步取消' : this.details.message
      await this.commit(false, data => this.record(data, [summary, ...trace].join('\n'))).catch(() => {})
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
      if (card.automatic || !this.syncTarget(card) || card.status !== 'handed-off' || !target?.threadId || !target.draft ||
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
    const pending = this.data.cards.filter(card => !card.automatic && this.syncTarget(card) && card.target?.openedAt && !card.target.threadId && card.target.draft)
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
