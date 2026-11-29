import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CodexClient } from '../electron/codex'
import { parseReview, readExcerpts } from '../electron/inbox-codex'
import { DESKTOP_COOLDOWN_MS, TaskInbox } from '../electron/inbox'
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
  route = 'continue'
  threads: { id: string; cwd: string; createdAt: number; updatedAt: number; status?: { type: string } }[] = []
  firstMessage = ''
  async connect() { return { type: 'chatgpt' } }
  async listModels() { return [] }
  async request(method: string, params?: any) {
    if (method === 'thread/list') return { data: this.threads.filter(thread => !params.cwd || [params.cwd].flat().includes(thread.cwd)) }
    if (method === 'thread/read') return { thread: this.threads.find(thread => thread.id === params.threadId) }
    if (method === 'thread/turns/list') return { data: [{ status: 'completed', id: 'turn-1', items: params.threadId === newId
      ? [{ type: 'userMessage', content: [{ type: 'text', text: this.firstMessage }] }]
      : [sourceMessage] }] }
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
    return review(this.route)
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
  const decision = JSON.parse(review())
  decision.suggestions[0].choices = [
    { label: 'Clean install', prompt: 'Verify a clean installation.' },
    { label: 'Existing install', prompt: 'Verify an update from the previous version.' },
  ]
  assert.deepEqual(parseReview(JSON.stringify(decision), excerpts.slice(1)).suggestions[0].choices, decision.suggestions[0].choices)
})

test('syncs changed project chats, hands off to the original thread, and persists decisions', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'hextech-inbox-test-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const workspace = path.join(temporary, 'project')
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

  await inbox.addStandalone('Draft a release note')
  const solo = inbox.state.cards.find(item => !item.projectId)!
  await inbox.handoff(solo.id, solo.prompt, undefined, false, true)
  const desktopSelection = inbox.state.cards.find(item => item.id === solo.id)!
  assert.equal(inbox.state.desktopCooldownUntil, desktopSelection.updatedAt + 10 * 60_000)
  assert.equal(DESKTOP_COOLDOWN_MS, 10 * 60_000)
  const url = new URL(opened.at(-1)!.url)
  const directory = url.searchParams.get('path')!
  assert.equal(url.searchParams.get('prompt'), solo.prompt)
  assert.equal(path.dirname(directory), path.join(home, 'task-workspaces'))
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
  const root = path.join(temporary, 'source')
  const destination = path.join(temporary, 'destination with spaces')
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
