import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CodexClient } from '../electron/codex'
import { parseReview, readExcerpts } from '../electron/inbox-codex'
import { DESKTOP_COOLDOWN_MS, TaskInbox } from '../electron/inbox'
import { gitWorkspace, previewGit } from '../electron/inbox-git'
import type { Settings } from '../src/shared'

const sourceId = randomUUID()
const newId = randomUUID()
const evidence = 'The installed application still needs its first launch verified.'
const sourceMessage = { type: 'agentMessage', text: evidence }
const review = (route: string = 'continue') => JSON.stringify({
  suggestions: [{ title: 'Verify installed launch?', reason: 'The setup is built.', prompt: 'Verify the first launch after installation.', route, existingId: '', excerpt: 0, quote: evidence }],
  resolvedIds: [],
})

class FakeCodex extends CodexClient {
  calls = 0
  scopes: string[][] = []
  response = ''
  route = 'continue'
  threads: { id: string; cwd: string; createdAt: number; updatedAt: number; status?: { type: string } }[] = []
  execution?: { id: string; status: string; items: object[] }
  firstMessage = ''
  history: { threadId: string; item: object }[] = []
  failHistoryOnce = false
  async connect() { return { type: 'chatgpt' } }
  async listModels() { return [] }
  async request(method: string, params?: any) {
    if (method === 'thread/list') this.scopes.push([params.cwd].flat())
    if (method === 'thread/list') return { data: this.threads.filter(thread => !params.cwd || [params.cwd].flat().includes(thread.cwd)) }
    if (method === 'thread/read') return { thread: this.threads.find(thread => thread.id === params.threadId) }
    if (method === 'thread/turns/list' && this.execution) return { data: [this.execution] }
    if (method === 'thread/turns/list') return { data: [...this.history.filter(entry => entry.threadId === params.threadId).map(entry => ({ status: 'completed', items: [entry.item] })), { status: 'completed', id: 'turn-1', items: params.threadId === newId
      ? [{ type: 'userMessage', content: [{ type: 'text', text: this.firstMessage }] }]
      : [sourceMessage] }] }
    if (method === 'thread/resume') return { thread: this.threads.find(thread => thread.id === params.threadId) }
    if (method === 'thread/shellCommand') {
      this.history.push({ threadId: params.threadId, item: {
        type: 'commandExecution', command: params.command, exitCode: 0, aggregatedOutput: params.command.split(' ').at(-1),
      } })
      if (this.failHistoryOnce) { this.failHistoryOnce = false; throw new Error('transport disconnected after writing') }
      return {}
    }
    if (method === 'config/read') return { config: { mcp_servers: { sample: {} } } }
    if (method === 'account/rateLimits/read') return {}
    throw new Error(`Unexpected RPC: ${method}`)
  }
  async run(cwd: string, prompt: string, options: Parameters<CodexClient['run']>[2]) {
    this.calls++
    assert.equal(path.basename(cwd), 'card-analysis')
    assert.match(prompt, /Windows launch first/)
    assert.equal(options.ephemeral, true)
    assert.deepEqual(options.config?.mcp_servers, { sample: { enabled: false } })
    return this.response || review(this.route)
  }
}

test('uses complete chat messages and checks every evidence quote against its excerpt', async () => {
  const excerpts = await readExcerpts({ request: async () => ({ data: [
    { id: 'unfinished', status: 'inProgress', items: [sourceMessage] },
    { id: 'finished', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'Please look into release readiness.' }] },
      { type: 'agentMessage', phase: 'commentary', text: 'Working on it' },
      { type: 'commandExecution', text: 'unrelated terminal output' },
      sourceMessage,
    ] },
  ] }) }, sourceId)
  assert.deepEqual(excerpts.map(({ role, turnId }) => [role, turnId]), [['user', 'finished'], ['assistant', 'finished']])
  assert.equal(parseReview(review(), excerpts).suggestions.length, 0)
  assert.equal(parseReview(review(), excerpts.slice(1)).suggestions.length, 1)
  const oversized = JSON.parse(review())
  oversized.suggestions[0].prompt = 'a'.repeat(401)
  assert.equal(parseReview(JSON.stringify(oversized), excerpts.slice(1)).suggestions.length, 0)
  const decision = JSON.parse(review())
  decision.suggestions[0].choices = [
    { label: 'Clean install', prompt: 'Verify a clean installation.' },
    { label: 'Existing install', prompt: 'Verify an update from the previous version.' },
  ]
  assert.deepEqual(parseReview(JSON.stringify(decision), excerpts.slice(1)).suggestions[0].choices, decision.suggestions[0].choices)
})

test('runs a card in its own worktree, applies and undoes just its commit, and reconciles history without repeating Git', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'hextech-git-inbox-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const project = path.join(temporary, 'project')
  const home = path.join(temporary, 'app')
  await mkdir(project)
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd, windowsHide: true })).stdout.trim()
  await git(project, 'init', '-b', 'main')
  await git(project, 'config', 'user.name', 'Hextech Test')
  await git(project, 'config', 'user.email', 'hextech@example.invalid')
  await git(project, 'config', 'core.autocrlf', 'false')
  await writeFile(path.join(project, 'feature.txt'), 'before\n')
  await git(project, 'add', 'feature.txt')
  await git(project, 'commit', '-m', 'Baseline')
  const before = await git(project, 'rev-parse', 'HEAD')
  const nativeWorktree = path.join(temporary, 'native-worktree')
  await git(project, 'worktree', 'add', '-b', 'native-task', nativeWorktree)
  const settings: Settings = { mode: 'codex', root: '', executable: '', model: '', allowWrite: false, floating: false }
  const fake = new FakeCodex()
  fake.route = 'project'
  const cwd = await realpath(project)
  const now = Math.floor(Date.now() / 1000)
  fake.threads = [{ id: sourceId, cwd: await realpath(nativeWorktree), createdAt: now, updatedAt: now }]
  const create = () => new TaskInbox(home, () => settings, () => {}, async () => {}, () => fake)
  const inbox = create()
  await inbox.load()
  await inbox.addProject(project)
  await inbox.saveNotes(inbox.state.projects[0].id, 'Windows launch first')
  await inbox.sync()
  const card = inbox.state.cards[0]
  await inbox.handoff(card.id, card.prompt)
  const worktree = inbox.state.cards[0].target!.cwd
  assert.notEqual(worktree, cwd)
  assert.equal(await git(worktree, 'rev-parse', 'HEAD'), before)
  assert.equal(inbox.state.cards[0].target!.workspace?.projectRoot, cwd)
  fake.threads.push({ id: newId, cwd: worktree, createdAt: now + 3, updatedAt: now + 3 })
  await inbox.bindThread(card.id, newId)
  await writeFile(path.join(worktree, 'feature.txt'), 'after\n')
  await git(worktree, 'add', 'feature.txt')
  await git(worktree, 'commit', '-m', 'Implement card')
  const taskSha = await git(worktree, 'rev-parse', 'HEAD')
  assert.equal(await readFile(path.join(project, 'feature.txt'), 'utf8'), 'before\n')
  const choice = (await inbox.cardCommits(card.id)).find(commit => commit.sha === taskSha)!
  await inbox.bindCommit(card.id, choice.sha, choice.cwd)

  await writeFile(path.join(project, 'local.txt'), 'user data')
  assert.match((await inbox.previewCardGit(card.id, 'apply')).blocked!, /未提交/)
  await rm(path.join(project, 'local.txt'))
  const apply = await inbox.previewCardGit(card.id, 'apply')
  assert.deepEqual(apply.files, ['feature.txt'])
  assert.ok(apply.confirmation, apply.blocked)
  await inbox.confirmCardGit(card.id, apply.confirmation)
  const applied = inbox.state.cards[0].git!.applied!.sha
  assert.equal(await readFile(path.join(project, 'feature.txt'), 'utf8'), 'after\n')

  const conflictTree = path.join(temporary, 'conflict-worktree')
  await git(project, 'worktree', 'add', '-b', 'conflict', conflictTree, applied)
  await writeFile(path.join(conflictTree, 'feature.txt'), 'later change\n')
  await git(conflictTree, 'add', 'feature.txt')
  await git(conflictTree, 'commit', '-m', 'Later change')
  const conflict = await previewGit('undo', conflictTree, (await gitWorkspace(project))!, applied)
  assert.match(conflict.blocked!, /冲突/)
  assert.deepEqual(conflict.conflicts, ['feature.txt'])
  assert.equal(await readFile(path.join(conflictTree, 'feature.txt'), 'utf8'), 'later change\n')
  assert.equal(await git(conflictTree, 'status', '--porcelain'), '')

  const stale = await inbox.previewCardGit(card.id, 'undo')
  await writeFile(path.join(project, 'local.txt'), 'keep this')
  await assert.rejects(inbox.confirmCardGit(card.id, stale.confirmation!), /未提交/)
  assert.equal(inbox.state.cards[0].git!.pending, undefined)
  assert.equal(await readFile(path.join(project, 'local.txt'), 'utf8'), 'keep this')
  await rm(path.join(project, 'local.txt'))
  const undo = await inbox.previewCardGit(card.id, 'undo')
  fake.failHistoryOnce = true
  await assert.rejects(inbox.confirmCardGit(card.id, undo.confirmation!), /记录待同步/)
  const reverted = inbox.state.cards[0].git!.undo!
  assert.equal(reverted.history, 'pending')
  assert.equal(reverted.source, applied)
  assert.equal(reverted.threadId, newId)
  assert.equal(await git(project, 'rev-parse', 'HEAD'), reverted.sha)
  assert.equal(await readFile(path.join(project, 'feature.txt'), 'utf8'), 'before\n')
  assert.equal(await readFile(path.join(worktree, 'feature.txt'), 'utf8'), 'after\n')
  const restored = create()
  await restored.load()
  await restored.retryCardHistory(card.id)
  assert.equal(restored.state.cards[0].git!.undo!.history, 'synced')
  assert.equal(fake.history.length, 1)
  await restored.cleanupWorktree(card.id, async () => false)
  assert.equal(await git(worktree, 'rev-parse', 'HEAD'), taskSha)
  const ignored = path.join(worktree, '.env')
  await writeFile(path.join(project, '.git', 'info', 'exclude'), '.env\n')
  await writeFile(ignored, 'private')
  await assert.rejects(restored.cleanupWorktree(card.id, async () => true), /被忽略/)
  assert.equal(await readFile(ignored, 'utf8'), 'private')
  await rm(ignored)
  await assert.rejects(restored.cleanupWorktree(card.id, async () => {
    await writeFile(path.join(worktree, 'draft.txt'), 'keep')
    return true
  }), /未提交/)
  await rm(path.join(worktree, 'draft.txt'))
  await restored.cleanupWorktree(card.id, async () => true)
  assert.equal(restored.state.cards[0].target?.workspace?.removed, true)
  await assert.rejects(realpath(worktree), { code: 'ENOENT' })
  assert.equal(await git(project, 'rev-parse', `hextech/card-${card.id}`), taskSha)
  assert.equal(await git(project, 'rev-parse', 'HEAD'), reverted.sha)
})

test('syncs changed project chats, hands off to the original thread, and persists decisions', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'hextech-inbox-test-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const workspace = path.join(await realpath(temporary), 'project')
  const home = path.join(temporary, 'app')
  await mkdir(workspace)
  const now = Math.floor(Date.now() / 1000)
  const fake = new FakeCodex()
  fake.threads = [{ id: sourceId, cwd: workspace, updatedAt: now, createdAt: now }]
  const opened: { url: string; draft?: string }[] = []
  const settings: Settings = { mode: 'codex', root: '', executable: '', model: '', allowWrite: false, floating: false }
  const create = () => new TaskInbox(home, () => settings, () => {}, async (url, draft) => { opened.push({ url, draft }) }, () => fake)
  const inbox = create()
  await inbox.load()
  await inbox.discoverProjects()
  assert.equal(inbox.state.candidates[0]?.root, workspace)
  await inbox.addProject(workspace)
  await inbox.saveNotes(inbox.state.projects[0].id, 'Windows launch first')
  await inbox.sync()
  assert.equal(inbox.state.status, 'waiting', inbox.state.message)
  const [card] = inbox.state.cards
  assert.equal(card.source?.quote, evidence)
  assert.equal(card.source?.threadId, sourceId)
  await inbox.sync()
  assert.equal(fake.calls, 1)
  await inbox.disposition(card.id, 'later')
  assert.equal(inbox.state.cards[0].status, 'later')
  await inbox.disposition(card.id, 'ready')
  await inbox.handoff(card.id, card.prompt)
  assert.equal(opened.at(-1)?.url, `codex://threads/${sourceId}`)
  assert.equal(opened.at(-1)?.draft, card.prompt)
  assert.equal(inbox.state.desktopCooldownUntil, undefined)

  await inbox.addTask('Draft a release note')
  const solo = inbox.state.cards.find(item => !item.projectId)!
  await inbox.handoff(solo.id, solo.prompt, undefined, false, true)
  const desktopSelection = inbox.state.cards.find(item => item.id === solo.id)!
  assert.equal(inbox.state.desktopCooldownUntil, desktopSelection.updatedAt + 10 * 60_000)
  assert.equal(DESKTOP_COOLDOWN_MS, 10 * 60_000)
  const url = new URL(opened.at(-1)!.url)
  const directory = url.searchParams.get('path')!
  assert.equal(url.searchParams.get('prompt'), solo.prompt)
  assert.equal(path.dirname(directory), path.join(await realpath(home), 'task-workspaces'))
  assert.deepEqual(await readdir(directory), [])
  fake.firstMessage = solo.prompt
  fake.threads.push({ id: newId, cwd: directory, updatedAt: now + 2, createdAt: now + 2 })
  await inbox.sync()
  assert.equal(inbox.state.cards.find(item => item.id === solo.id)?.target?.threadId, newId)
  const restored = create()
  await restored.load()
  assert.equal(restored.state.projects[0]?.notes, 'Windows launch first')
  assert.equal(restored.state.cards.find(item => item.id === card.id)?.status, 'handed-off')
  assert.equal(restored.state.cards.find(item => item.id === solo.id)?.target?.threadId, newId)
  assert.equal(restored.state.desktopCooldownUntil, desktopSelection.updatedAt + DESKTOP_COOLDOWN_MS)
  fake.threads[0].updatedAt++
  await restored.sync()
  assert.equal(restored.state.cards.length, 2)
  assert.equal(fake.calls, 2)
  const project = restored.state.projects[0]
  await restored.removeProject(project.id)
  assert.equal(restored.state.projects.length, 0)
  await restored.addProject(workspace)
  assert.equal(restored.state.projects[0].id, project.id)
  assert.equal(restored.state.projects[0].notes, 'Windows launch first')
})

test('uses a separate project for ambiguous work only after a location is selected', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'hextech-location-test-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = path.join(await realpath(temporary), 'source')
  const destination = path.join(await realpath(temporary), 'destination with spaces')
  await Promise.all([mkdir(root), mkdir(destination)])
  const now = Math.floor(Date.now() / 1000)
  const fake = new FakeCodex()
  fake.route = 'choose'
  fake.threads = [{ id: sourceId, cwd: root, updatedAt: now, createdAt: now }]
  const settings: Settings = { mode: 'codex', root: '', executable: '', model: '', allowWrite: false, floating: false }
  let opened = ''
  const inbox = new TaskInbox(path.join(temporary, 'app'), () => settings, () => {}, async url => { opened = url }, () => fake)
  await inbox.load()
  await inbox.addProject(root)
  await inbox.addProject(destination)
  await inbox.saveNotes(inbox.state.projects[0].id, 'Windows launch first')
  await inbox.sync()
  const card = inbox.state.cards[0]
  await assert.rejects(inbox.handoff(card.id, card.prompt), /工作位置/)
  await inbox.handoff(card.id, card.prompt, inbox.state.projects[1].id)
  assert.equal(new URL(opened).searchParams.get('path'), destination)
  assert.equal(inbox.state.cards[0].target?.cwd, destination)
})

async function scenario(t: import('node:test').TestContext) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'hextech-sync-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const cwd = await realpath(temp)
  const fake = new FakeCodex()
  const now = Math.floor(Date.now() / 1000)
  fake.threads = [{ id: sourceId, cwd, createdAt: now, updatedAt: now }]
  const inbox = new TaskInbox(path.join(cwd, 'app'), () => ({
    mode: 'codex', root: '', executable: '', model: '', allowWrite: false, floating: false,
  }), () => {}, async () => {}, () => fake)
  await inbox.load()
  await inbox.addProject(cwd)
  const project = inbox.state.projects[0]
  await inbox.saveNotes(project.id, 'Windows launch first')
  return { inbox, fake, project }
}

test('same titles and shared quotes do not merge distinct tasks or suppress another thread', async t => {
  const { inbox, fake } = await scenario(t)
  const result = JSON.parse(review())
  result.suggestions.push({ ...result.suggestions[0], prompt: 'Verify another module' })
  fake.response = JSON.stringify(result)
  await inbox.sync()
  assert.equal(inbox.state.cards.length, 2)
  for (const card of inbox.state.cards) await inbox.disposition(card.id, 'dismissed')
  fake.threads[0].updatedAt++
  fake.threads.push({ ...fake.threads[0], id: randomUUID() })
  await inbox.sync()
  assert.equal(inbox.state.cards.length, 4)
  assert.equal(inbox.state.cards.filter(card => card.status === 'ready').length, 2)
})

test('opening a draft is not execution; only the matching completed turn can resolve the card', async t => {
  const { inbox, fake } = await scenario(t)
  await inbox.sync()
  const card = inbox.state.cards[0]
  await inbox.handoff(card.id, card.prompt)
  fake.response = JSON.stringify({ suggestions: [], resolvedIds: [card.id] })
  fake.threads[0].updatedAt++
  await inbox.sync()
  assert.equal(inbox.state.cards[0].target?.progress, 'draft')
  fake.execution = { id: 'next', status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: card.prompt }] }] }
  fake.threads[0].status = { type: 'active' }
  await inbox.sync()
  assert.equal(inbox.state.cards[0].target?.progress, 'running')
  fake.execution.status = 'completed'
  fake.execution.items.push({ type: 'agentMessage', text: 'Launch verified.' })
  fake.threads[0].status = undefined
  fake.threads[0].updatedAt++
  await inbox.sync()
  assert.equal(inbox.state.cards[0].status, 'resolved')
})

test('overlapping worktrees are reviewed once under the explicitly registered directory', async t => {
  const { inbox, fake, project } = await scenario(t)
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: project.root, windowsHide: true })
  await git('init', '-b', 'main')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base')
  const second = path.join(project.root, 'second')
  await git('worktree', 'add', '-b', 'second', second)
  await inbox.addProject(second)
  const owner = inbox.state.projects[1]
  await inbox.saveNotes(owner.id, 'Windows launch first')
  fake.threads[0].cwd = owner.root
  await inbox.sync()
  assert.equal(fake.calls, 1)
  assert.equal(inbox.state.cards[0]?.projectId, owner.id)
  await inbox.removeProject(owner.id)
  fake.threads[0].updatedAt++
  await inbox.sync()
  assert.deepEqual(fake.scopes.at(-1), [project.root])
  assert.equal(fake.calls, 1)
})

test('removed projects cannot be reintroduced by pending drafts; re-adding resumes matching', async t => {
  const { inbox, fake, project } = await scenario(t)
  await inbox.addTask('Draft', project.id)
  const card = inbox.state.cards[0]
  await inbox.handoff(card.id, card.prompt)
  fake.firstMessage = card.prompt
  fake.threads = [{ ...fake.threads[0], id: newId, createdAt: fake.threads[0].createdAt + 5 }]
  await inbox.removeProject(project.id)
  await inbox.sync()
  assert.equal(fake.scopes.length, 0)
  assert.equal(inbox.state.cards[0].target?.threadId, undefined)
  await inbox.addProject(project.root)
  await inbox.sync()
  assert.equal(inbox.state.cards.find(item => item.id === card.id)?.target?.threadId, newId)
})

test('routing timeout retains the RPC caller and scheduler state without dispatching a task', async t => {
  const { inbox, fake } = await scenario(t)
  const wire = new CodexClient()
  const transport = wire as unknown as { send(payload: { id: number }): void; receive(payload: unknown): void }
  transport.send = ({ id }) => queueMicrotask(() => transport.receive({
    id, error: { code: -32000, message: 'workspace routing discovery timed out' },
  }))
  fake.connect = async () => {
    wire.onRequest = fake.onRequest
    return wire.request('account/read', { privateInput: 'never-print-this' })
  }
  const log = t.mock.method(console, 'error', () => {})
  t.after(() => inbox.stop())
  await inbox.start()
  const { status, running, lastSyncError, message } = inbox.state
  assert.equal(status, 'error')
  assert.equal(running, true)
  assert.equal(fake.calls, 0)
  assert.match(message, /路由查询超时/)
  assert.match(lastSyncError!, /account\/read FAILED/)
  assert.match(lastSyncError!, /CodexRPCError\(-32000\)/)
  assert.match(lastSyncError!, /TaskInbox.scan/)
  assert.doesNotMatch(lastSyncError!, /never-print-this/)
  assert.equal(log.mock.callCount(), 1)
  await inbox.stop()
  assert.equal(inbox.state.running, false)
  assert.equal(inbox.state.status, 'idle')
})

test('history paging keeps both ends of long messages without changing stored turns', async () => {
  const text = 'start' + 'x'.repeat(9000) + 'end'
  const item = { type: 'agentMessage', text }
  let report = ''
  const excerpts = await readExcerpts({ request: async (_, params: any) => params.cursor
    ? { data: [{ id: 'older', status: 'completed', items: [sourceMessage] }] }
    : { data: [{ id: 'latest', status: 'completed', items: [item] }], nextCursor: 'more' }
  }, sourceId, value => { report = value })
  assert.equal(excerpts[0].text, evidence)
  assert.match(excerpts[1].text, /^start.*已截取.*end$/s)
  assert.match(report, /有截取/)
  assert.equal(item.text, text)
})

test('plans on unchanged conversations, validates evidence and honors cooldown and mute', async t => {
  const { inbox, fake, project } = await scenario(t)
  const memory = { goals: [evidence], decisions: [], pending: [], rejected: [], done: [], problems: [], opportunities: [] }
  let plans = 0
  fake.run = async (_, prompt, options) => {
    if (!('ideas' in (options.schema as any).properties)) return JSON.stringify({ memory, suggestions: [], resolvedIds: [] })
    assert.ok(prompt.includes(evidence))
    plans++
    return JSON.stringify({ ideas: [95,80,65,55,99,100].map((score,i) => ({
      title: 'Idea '+plans+i, prompt: 'Test '+plans+i, basis: i===4 ? 'invented' : evidence, score,
      threadId: sourceId, reason: 'test', kind: i===5 ? '联动' : i===1 ? '探索' : '优化',
    })) })
  }
  await inbox.planningPreference(true)
  await inbox.sync()
  assert.equal(inbox.state.projects[0].memories?.length, 1)
  assert.equal(plans, 0)
  await inbox.planningPreference(false)
  await inbox.sync()
  assert.deepEqual(inbox.state.cards.map(c => c.idea?.score).sort(), [65,80,95])
  await inbox.muteIdea(inbox.state.cards.find(c => c.idea?.kind === '探索')!.id, true)
  await inbox.sync()
  assert.equal(plans, 1)
  await inbox.sync(project.id)
  assert.equal(plans, 2)
  assert.deepEqual(inbox.state.cards.filter(c => c.status === 'ready').map(c => c.idea?.kind), ['优化','优化'])
})

test('executes exactly the selected prompt in the original thread and waits for acceptance', async t => {
  const { inbox, fake } = await scenario(t)
  await inbox.sync()
  const id = inbox.state.cards[0].id
  const draft = 'long '.repeat(400).trim()
  fake.run = async (_, prompt, options) => {
    assert.equal(options.resume, sourceId)
    assert.equal(options.write, false)
    assert.equal(prompt, draft)
    await options.beforeTurn!(sourceId)
    await options.onTurn!('turn-2')
    return 'verified'
  }
  await inbox.handoff(id, draft, undefined, false, false, false, true)
  for (let i=0; i<200 && inbox.state.executing?.length; i++) await new Promise(resolve => setTimeout(resolve,10))
  const card = inbox.state.cards[0]
  assert.equal(card.failure, undefined)
  assert.equal(card.result, 'verified')
  assert.equal(card.target?.executionTurn, 'turn-2')
  assert.equal(card.target?.progress, 'review')
  await inbox.disposition(id,'resolved')
  assert.equal(inbox.state.cards[0].status,'resolved')
})

test('cancel interrupts only the selected turn and keeps failure visible', async t => {
  const { inbox, fake } = await scenario(t)
  await inbox.sync()
  const id = inbox.state.cards[0].id
  const request = fake.request.bind(fake)
  let interrupted: unknown
  fake.request = async (method, params) => {
    if (method === 'turn/interrupt') { interrupted = params; return {} }
    return request(method,params)
  }
  fake.run = async (_, __, options) => {
    await options.beforeTurn!(sourceId)
    await options.onTurn!('turn-3')
    return new Promise<string>((_,reject) => options.signal.addEventListener('abort', () => reject(new Error('stop'))))
  }
  await inbox.handoff(id,'test',undefined,false,false,false,true)
  for (let i=0; i<200 && !inbox.state.cards[0].target?.executionTurn; i++) await new Promise(resolve => setTimeout(resolve,10))
  await inbox.cancelExecution(id)
  assert.deepEqual(interrupted,{threadId:sourceId,turnId:'turn-3'})
  assert.equal(inbox.state.cards[0].target?.progress,'failed')
  assert.match(inbox.state.cards[0].failure!,/停止/)
  assert.deepEqual(inbox.state.executing,[])
})
