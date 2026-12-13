import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { CardCommit, GitCardAction, GitPreview } from '../src/shared'
import { directoryKey, validId } from './inbox-codex'

const execute = promisify(execFile)
export const validCommit = (sha: unknown): sha is string => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)

async function git(cwd: string, ...args: string[]) {
  // A Git process inherited from a terminal must use the worktree we explicitly selected.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return (await execute('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  })).stdout
}

export interface GitWorkspace { root: string; repository: string; prefix: string }

export async function gitWorkspace(cwd: string): Promise<GitWorkspace | null> {
  let result: string
  try { result = await git(cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-prefix') }
  catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string }
    if (failure.code === 'ENOENT' || /not a git repository|must be run in a work tree/i.test(failure.stderr ?? '')) return null
    throw error
  }
  const [root, common, prefix = ''] = result.split(/\r?\n/)
  return { root: await realpath(root), repository: await realpath(common), prefix }
}

export async function projectWorkspaces(cwd: string) {
  const workspace = await gitWorkspace(cwd)
  if (!workspace) return [cwd]
  const list = await git(workspace.root, 'worktree', 'list', '--porcelain', '-z')
  const roots = list.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9))
  const locations = await Promise.all(roots.map(root => realpath(path.join(root, workspace.prefix)).catch(() => '')))
  return [...new Map([...locations.filter(Boolean), cwd].map(item => [directoryKey(item), item])).values()]
}

export async function taskWorktree(cwd: string, project: GitWorkspace, home: string, id: string) {
  if (!validId(id)) throw new Error('无效卡牌 ID')
  const folder = path.join(home, 'git-worktrees')
  await mkdir(folder, { recursive: true })
  const root = path.join(folder, id)
  const branch = `hextech/card-${id}`
  if (!(await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error }))) {
    const base = await git(cwd, 'rev-parse', '--verify', 'HEAD').catch(() => { throw new Error('项目需要先有一次提交，或在交接时选择直接使用项目目录') })
    await git(project.root, 'worktree', 'add', '-b', branch, root, base.trim())
  }
  const bound = await gitWorkspace(root)
  if (!bound || directoryKey(bound.repository) !== directoryKey(project.repository) ||
    directoryKey(bound.root) !== directoryKey(root) || (await git(root, 'branch', '--show-current')).trim() !== branch) {
    throw new Error('海克斯工作区与预期的仓库或分支不一致')
  }
  const target = path.join(bound.root, project.prefix)
  if (!(await stat(target).catch(() => null))?.isDirectory()) throw new Error('项目子目录不在 Git 检出中，请选择直接使用项目目录')
  return target
}

export async function commitCandidates(cwd: string, base?: string): Promise<CardCommit[]> {
  const list = await git(cwd, 'log', '-30', '--no-merges', '--format=%H%x00%s', ...(validCommit(base) ? [`${base}..HEAD`] : []))
  return list.trimEnd().split(/\r?\n/).flatMap(line => {
    const [sha, title] = line.split('\0')
    return validCommit(sha) ? [{ cwd, sha, title: title?.slice(0, 140) || sha }] : []
  })
}

async function readCommit(cwd: string, sha: string) {
  if (!validCommit(sha)) throw new Error('无效提交 ID')
  const raw = await git(cwd, 'show', '-s', '--format=%H%x00%P%x00%s%x00%T%x00%B', sha)
  const [actual, parents, title, tree, message] = raw.split('\0')
  if (actual !== sha || !validCommit(tree)) throw new Error('无法读取提交')
  return { cwd, sha, title, tree, message, parents: parents.split(' ').filter(Boolean) }
}

export async function gitHead(cwd: string) { return (await git(cwd, 'rev-parse', '--verify', 'HEAD')).trim() }

export async function gitAncestor(cwd: string, sha: string, head = 'HEAD') {
  if (!validCommit(sha) || (head !== 'HEAD' && !validCommit(head))) throw new Error('无效提交 ID')
  try { await git(cwd, 'merge-base', '--is-ancestor', sha, head); return true }
  catch (error) { if ((error as { code?: number }).code === 1) return false; throw error }
}

async function changedPaths(root: string, from: string, to: string, additions = false) {
  const result = await git(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...(additions ? ['--diff-filter=A'] : []), from, to, '--')
  return result.split('\0').filter(Boolean)
}

function assertScope(prefix: string, files: string[]) {
  if (!files.length) throw new Error('此提交在目标工作区没有可操作的文件改动')
  if (prefix && files.some(file => !file.startsWith(prefix))) throw new Error('这次 Git 操作涉及登记项目目录之外的文件')
}

export async function verifyCardCommit(cwd: string, scope: GitWorkspace, sha: string) {
  const commit = await readCommit(cwd, sha)
  if (commit.parents.length !== 1) throw new Error('请选择一个普通的独立提交')
  assertScope(scope.prefix, await changedPaths(scope.root, commit.parents[0], sha))
  return { cwd, sha, title: commit.title.slice(0, 140) }
}

async function checkoutState(cwd: string) {
  const before = await gitHead(cwd)
  const branch = (await git(cwd, 'branch', '--show-current')).trim()
  const status = await git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'rebase-merge', 'rebase-apply', 'BISECT_START']
  const active = await Promise.all(markers.map(async marker => {
    const absolute = (await git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', marker)).trim()
    return Boolean(await lstat(absolute).catch(error => { if (error.code !== 'ENOENT') throw error }))
  }))
  return { before, branch, clean: !status && !active.some(Boolean) }
}

export async function previewGit(kind: GitCardAction, cwd: string, expected: { repository: string; prefix: string }, source: string): Promise<GitPreview> {
  const workspace = await gitWorkspace(cwd)
  if (!workspace || directoryKey(workspace.repository) !== directoryKey(expected.repository)) throw new Error('目标工作区已不属于该 Git 仓库')
  const { root } = workspace
  const { before, branch, clean } = await checkoutState(root)
  const commit = await readCommit(root, source)
  if (commit.parents.length !== 1) throw new Error('请选择一个普通的独立提交')
  const parent = commit.parents[0]
  const applied = await gitAncestor(root, source, before)
  const preview: GitPreview = { kind, cwd, branch, before, source, tree: '', files: await changedPaths(root, parent, source), conflicts: [] }
  assertScope(expected.prefix, preview.files)
  if (!clean) return { ...preview, blocked: '目标工作区有未提交改动或进行中的 Git 操作，请先处理' }
  if (!branch) return { ...preview, blocked: '目标工作区处于 detached HEAD，请先在 Codex 中创建分支' }
  if (kind === 'apply' && applied) return { ...preview, blocked: '这个提交已经在目标分支历史里' }
  if (kind === 'undo' && !applied) return { ...preview, blocked: '要撤销的提交不在当前分支历史里' }
  const base = kind === 'apply' ? parent : source
  const incoming = kind === 'apply' ? source : parent
  let tree: string
  try { tree = (await git(root, 'merge-tree', '--write-tree', '--no-messages', `--merge-base=${base}`, before, incoming)).trim() }
  catch (error) {
    const failure = error as { code?: number; stdout?: string }
    if (failure.code === 129) return { ...preview, blocked: '当前 Git 不支持三方预览，请升级 Git 后重试' }
    if (failure.code !== 1) throw error
    const conflicts = (failure.stdout ?? '').split(/\r?\n/).slice(1).flatMap(line => line.includes('\t') ? [line.split('\t').slice(1).join('\t')] : [])
    return { ...preview, conflicts: [...new Set(conflicts)], blocked: '预览发现冲突，工作区未改动' }
  }
  if (!validCommit(tree)) throw new Error('Git 未返回有效的预览文件树')
  const files = await changedPaths(root, before, tree)
  if (!files.length) return { ...preview, blocked: '目标内容已经包含这次操作的结果' }
  assertScope(expected.prefix, files)
  for (const file of await changedPaths(root, before, tree, true)) {
    if (await lstat(path.join(root, file)).catch(error => { if (error.code !== 'ENOENT') throw error })) {
      return { ...preview, blocked: `目标已有一个 Git 未跟踪的同名文件：${file}` }
    }
  }
  return { ...preview, tree, files }
}

export class GitPreviewChanged extends Error {}

export async function executePreview(preview: GitPreview, expected: { repository: string; prefix: string }) {
  const current = await previewGit(preview.kind, preview.cwd, expected, preview.source)
    .catch(error => { throw new GitPreviewChanged((error as Error).message) })
  if (current.blocked || !preview.tree || current.before !== preview.before || current.branch !== preview.branch || current.tree !== preview.tree) {
    throw new GitPreviewChanged(current.blocked || '目标分支已变化，请重新预览')
  }
  await git(preview.cwd, ...(preview.kind === 'apply'
    ? ['cherry-pick', '-x', preview.source] : ['revert', '--no-edit', preview.source]))
}

export async function recoverGit(preview: GitPreview, expected: { repository: string; prefix: string }) {
  const workspace = await gitWorkspace(preview.cwd)
  if (!workspace || directoryKey(workspace.repository) !== directoryKey(expected.repository)) throw new Error('待核对的工作区已不属于原 Git 仓库')
  const state = await checkoutState(preview.cwd)
  if (state.branch !== preview.branch || !state.clean) throw new Error('请先回到原分支并处理未提交改动或进行中的 Git 操作，再核对结果')
  if (state.before === preview.before) return null
  const next = (await git(preview.cwd, 'rev-list', '--first-parent', '--reverse', `${preview.before}..${state.before}`)).trim().split(/\r?\n/)[0]
  const commit = await readCommit(preview.cwd, next)
  if (commit.parents.length !== 1 || commit.parents[0] !== preview.before || commit.tree !== preview.tree || !commit.message.includes(preview.source)) {
    throw new Error('当前提交与这次预览不匹配，请先在 Git 中核对')
  }
  return { cwd: preview.cwd, sha: commit.sha, title: commit.title.slice(0, 140) }
}

export async function removeTaskWorktree(home: string, id: string, project: GitWorkspace, cwd: string,
  confirm: (root: string, branch: string) => Promise<boolean>) {
  if (!validId(id)) throw new Error('无效卡牌 ID')
  const root = path.join(home, 'git-worktrees', id)
  const branch = `hextech/card-${id}`
  const verify = async () => {
    const workspace = await gitWorkspace(root)
    if (!workspace || directoryKey(workspace.root) !== directoryKey(root) ||
      directoryKey(project.root) === directoryKey(root) || directoryKey(workspace.repository) !== directoryKey(project.repository) ||
      directoryKey(path.join(root, project.prefix)) !== directoryKey(cwd) || !(await lstat(path.join(root, '.git'))).isFile()) {
      throw new Error('只能清理海克斯为这张卡创建的独立工作区')
    }
    const state = await checkoutState(root)
    if (state.branch !== branch) throw new Error('工作区分支已变化')
    if (!state.clean || await git(root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z')) {
      throw new Error('请先处理未提交、未跟踪、被忽略的文件或进行中的 Git 操作')
    }
    return state.before
  }
  const head = await verify()
  if (!await confirm(root, branch)) return false
  if (head !== await verify()) throw new Error('工作区提交已变化，请重新确认')
  await git(project.root, 'worktree', 'remove', root)
  return true
}
