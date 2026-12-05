import { setTimeout as delay } from 'node:timers/promises'
import type { CodexClient } from './codex'
import { validCommit } from './inbox-git'

type HistoryItem = { type: string; command?: string; exitCode?: number; aggregatedOutput?: string }
type HistoryTurn = { status: string; items?: HistoryItem[] }

async function readTurns(client: CodexClient, threadId: string, cursor?: string): Promise<{ data: HistoryTurn[]; nextCursor?: string }> {
  try { return await client.request('thread/turns/list', { threadId, cursor, limit: 25, itemsView: 'full', sortDirection: 'desc' }) }
  catch (error) {
    if (cursor || !/legacy|paginated|unknown method|unsupported/i.test((error as Error).message)) throw error
    const { thread } = await client.request('thread/read', { threadId, includeTurns: true })
    return { data: (thread?.turns ?? []).reverse() }
  }
}

export async function checkThreadIdle(client: CodexClient, threadId: string) {
  const { thread } = await client.request('thread/read', { threadId, includeTurns: false })
  if (!thread || typeof thread.cwd !== 'string') throw new Error('找不到原 Codex 会话')
  const recent = await readTurns(client, threadId)
  if (thread.status?.type === 'active' || recent.data[0]?.status === 'inProgress') throw new Error('原 Codex 会话仍在运行，请在该回合结束后重试')
  return thread.cwd as string
}

export async function writeUndoHistory(client: CodexClient, threadId: string, sha: string) {
  if (!validCommit(sha)) throw new Error('无效的撤销提交')
  // A standalone Codex shell turn is visible in desktop history. Only a fixed read-only command
  // with a validated object ID is sent, since thread/shellCommand runs outside the sandbox.
  const format = 'Hextech%x20Git%x20undo%ncommit%x20%H%n%n%B%nVerification:%x20expected%x20Git%x20tree%x20matched.'
  const command = `git --no-pager show --no-ext-diff --no-notes --no-renames --format=${format} --name-status ${sha}`
  const recorded = (turns: HistoryTurn[]) => turns.some(turn => turn.items?.some(item =>
    item.type === 'commandExecution' && item.command?.includes(command) &&
    item.exitCode === 0 && item.aggregatedOutput?.includes(sha),
  ))
  let cursor: string | undefined
  for (let page = 0; page < 8; page++) {
    const result = await readTurns(client, threadId, cursor)
    if (recorded(result.data)) return
    if (page === 0 && result.data[0]?.status === 'inProgress') throw new Error('原 Codex 会话正在运行')
    if (!result.nextCursor || result.nextCursor === cursor) break
    cursor = result.nextCursor
  }
  const { thread } = await client.request('thread/resume', { threadId, excludeTurns: true })
  if (thread?.id !== threadId || thread.status?.type === 'active') throw new Error('当前无法安全接续原 Codex 会话')
  await client.request('thread/shellCommand', { threadId, command, timeoutMs: 10_000 })
  for (let attempt = 0; attempt < 40; attempt++) {
    const latest = await readTurns(client, threadId)
    if (recorded(latest.data)) return
    if (latest.data[0]?.items?.some(item => item.command?.includes(command) && typeof item.exitCode === 'number' && item.exitCode !== 0)) {
      throw new Error('Codex 会话未能读取撤销提交，仍可重试同步')
    }
    await delay(250)
  }
  throw new Error('尚未在 Codex 历史中读到撤销记录，请稍后重试同步')
}
