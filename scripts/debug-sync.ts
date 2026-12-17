import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { CodexClient, findCodex } from '../electron/codex'
import { listLocalThreads } from '../electron/inbox-codex'
import { projectWorkspaces } from '../electron/inbox-git'
import type { InboxProject, Settings } from '../src/shared'

// Read-only preflight. No task-inbox writes, chat content, prompts or model turns.
const client = new CodexClient()
const started = Date.now()
client.onRequest = event => console.log(`+${Date.now() - started}ms ${event}`)
try {
  const home = path.join(process.env.APPDATA!, 'hextech-agent')
  const settings: Settings = JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8'))
  const { projects }: { projects: InboxProject[] } = JSON.parse(await readFile(path.join(home, 'task-inbox.json'), 'utf8'))
  const active = projects.filter(p => !p.inactive)
  const excluded = new Set(projects.filter(p => p.inactive).map(p => p.root.toLowerCase()))
  const roots = [...new Set((await Promise.all(active.map(p => projectWorkspaces(p.root).catch(() => [p.root]))))
    .flat().filter(root => !excluded.has(root.toLowerCase())))]
  if (!roots.length) throw new Error('没有启用同步的项目')
  const cwd = path.join(home, 'card-analysis')
  const executable = settings.executable || await findCodex()
  console.log('只读同步诊断', new Date().toISOString(), { executable, projects: active.length, model: settings.model, interval: settings.rescanMinutes })
  const account = await client.connect(executable, { cwd: await stat(cwd).then(() => cwd, () => undefined), allowSignedOut: true })
  const threads = await listLocalThreads(client, roots, 4)
  console.log('本机会话数', threads.length)
  if (!account || !['chatgpt', 'chatgptAuthTokens'].includes(account.type)) throw new Error('请先登录 ChatGPT')
  await client.limits().catch(error => console.warn('额度查询失败，同步可继续', error.stack))
  await client.request('config/read', { includeLayers: false, cwd })
  const models = await client.listModels()
  console.log('模型数', models.length, '选定模型在目录中', !settings.model || models.some(m => m.model === settings.model))
  console.log('只读检查结束，未启动模型分析或发送卡牌。')
} catch (error) {
  console.error(error instanceof Error ? error.stack : error)
  process.exitCode = 1
} finally { client.close() }
