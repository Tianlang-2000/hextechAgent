import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { access, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import pkg from '../package.json'
import os from 'node:os'
import { parseModels, turnGeneration, validateGeneration, type GenerationOptions } from './models'
import type { ModelOption } from '../src/shared'

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
export async function findCodex(): Promise<string> {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates: string[] = []
  if (resources) candidates.push(path.join(resources, 'codex', 'vendor', triple, 'bin', name), path.join(resources, 'codex', 'vendor', triple, 'codex', name))
  // A previous packaging run may have staged an older model catalog.
  candidates.push(path.resolve(`node_modules/@openai/codex-${process.platform}-${process.arch}/vendor`, triple, 'bin', name))
  candidates.push(path.resolve(`node_modules/@openai/codex-${process.platform}-${process.arch}/vendor`, triple, 'codex', name))
  candidates.push(path.resolve('build/codex-runtime/vendor', triple, 'bin', name))
  candidates.push(path.resolve('build/codex-runtime/vendor', triple, 'codex', name))
  candidates.push(...(process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, name)))
  if (process.platform === 'win32') {
    const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
    const platformPackage = `codex-win32-${process.arch}`
    const prefixes = [...(process.env.PATH ?? '').split(path.delimiter), path.join(process.env.APPDATA || '', 'npm')]
    for (const prefix of prefixes) {
      const base = path.join(prefix,'node_modules','@openai','codex')
      candidates.push(path.join(base,'vendor',triple,'bin',name))
      candidates.push(path.join(base,'node_modules','@openai',platformPackage,'vendor',triple,'bin',name))
      candidates.push(path.join(prefix,'node_modules','@openai',platformPackage,'vendor',triple,'bin',name))
      candidates.push(path.join(base,'vendor',triple,'codex',name))
      candidates.push(path.join(base,'node_modules','@openai',platformPackage,'vendor',triple,'codex',name))
      candidates.push(path.join(prefix,'node_modules','@openai',platformPackage,'vendor',triple,'codex',name))
    }
  }
  if (process.platform === 'win32') {
    const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin')
    try {
      const dirs = await readdir(base)
      const sorted = await Promise.all(dirs.map(async dir => ({ file: path.join(base, dir, name), mtime: (await stat(path.join(base, dir))).mtimeMs })))
      candidates.push(...sorted.sort((a,b) => b.mtime-a.mtime).map(item => item.file))
    } catch { /* CLI can also be installed on PATH. */ }
  }
  for (const file of candidates) { try { await access(file); return file } catch { /* Try next installation. */ } }
  throw new Error('连接组件缺失。请重新安装海克斯 Agent；开发环境请先准备运行组件。')
}

export class CodexClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private modelCache: ModelOption[] | null = null
  private active: { thread: string; turnId?: string; pending?: any[]; resolve: (value: string) => void; reject: (error: Error) => void; text: string; timer: ReturnType<typeof setTimeout> } | null = null
  onQuota: (value: any) => void = () => {}
  onProgress: (value: string) => void = () => {}
  onRequest: (event: string) => void = () => {}
  onLogin: (value: { loginId: string | null; success: boolean; error?: string | null }) => void = () => {}

  async connect(executable = '', options: { allowSignedOut?: boolean; cwd?: string } = {}) {
    this.close()
    const child = spawn(executable || await findCodex(), ['app-server', '--listen', 'stdio://'], { cwd: options.cwd, stdio: 'pipe', windowsHide: true })
    this.child = child
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child) return
      try { this.receive(JSON.parse(line)) } catch { /* Non-JSON diagnostics never become model results. */ }
    })
    let diagnostic = ''
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2000) })
    child.on('error', error => { if (this.child === child) this.fail(error) })
    child.stdin.on('error', error => { if (this.child === child) this.fail(error) })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      this.fail(new Error(`Codex 连接已退出。${diagnostic.slice(-600)}`))
    })
    await this.request('initialize', { clientInfo: { name: 'hextech_agent', title: 'Hextech Agent', version: pkg.version } })
    this.send({ method: 'initialized', params: {} })
    const account = await this.request('account/read', {})
    if (!options.allowSignedOut && (!account.account || !['chatgpt', 'chatgptAuthTokens'].includes(account.account.type))) {
      this.close()
      throw new Error('请先在「连接与设置」中点击「登录 ChatGPT」，完成浏览器授权后再开始。')
    }
    return account.account
  }

  private send(message: unknown) {
    if (!this.child || !this.child.stdin.writable) throw new Error('Codex 尚未连接')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  async request(method: string, params: unknown = {}): Promise<any> {
    const id = this.nextId++
    const started = Date.now()
    const label = `RPC #${id} ${method}`
    // Capture the caller before the response arrives on the stdio event loop.
    const caller = new Error(label)
    this.onRequest(label + ' start')
    const pending = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex 请求超时：${method}`)) }, 30000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.send({ id, method, params }) } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error) }
    })
    try {
      const result = await pending
      this.onRequest(`${label} OK ${Date.now() - started}ms`)
      return result
    } catch (error) {
      this.onRequest(`${label} FAILED ${Date.now() - started}ms`)
      if (error instanceof Error) error.stack = `${error.stack}\n请求发起位置\n${caller.stack}`
      throw error
    }
  }
  private receive(message: any) {
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer); this.pending.delete(message.id)
      if (message.error) {
        const error = new Error(message.error.message || 'Codex 请求失败')
        if (typeof message.error.code === 'number') error.name = `CodexRPCError(${message.error.code})`
        pending.reject(error)
      }
      else pending.resolve(message.result)
      return
    }
    if (message.id !== undefined && message.method) {
      // This demo never silently approves tools or relays requests to other services.
      const result = message.method.includes('requestApproval') ? { decision: 'decline' } : null
      this.send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'Interactive tool unsupported by Hextech demo' } })
      return
    }
    const p = message.params || {}
    if (message.method === 'account/login/completed') this.onLogin(p)
    if (message.method === 'account/rateLimits/updated') this.onQuota(p)
    if (!this.active || p.threadId !== this.active.thread) return
    if (this.active.pending) {
      if (message.method === 'turn/completed' || (message.method === 'item/completed' && p.item?.type === 'agentMessage')) this.active.pending.push(message)
      return
    }
    const turnId = p.turnId ?? p.turn?.id
    if (turnId && this.active.turnId && turnId !== this.active.turnId) return
    if (message.method === 'item/agentMessage/delta') this.onProgress('Codex 正在整理结果…')
    if (message.method === 'item/started' && p.item?.type === 'commandExecution') this.onProgress('Codex 正在检查文件与证据…')
    if (message.method === 'item/completed' && p.item?.type === 'agentMessage') this.active.text = p.item.text
    if (message.method === 'turn/completed') {
      const active = this.active; this.active = null; clearTimeout(active.timer)
      if (p.turn?.status === 'completed') active.resolve(active.text || p.turn.items?.filter((x: any) => x.type === 'agentMessage').at(-1)?.text || '')
      else active.reject(new Error(p.turn?.error?.message || `Codex 回合状态：${p.turn?.status}`))
    }
  }
  async limits() { const result = await this.request('account/rateLimits/read'); this.onQuota(result); return result }
  async listModels(): Promise<ModelOption[]> {
    if (this.modelCache) return this.modelCache
    const models = new Map<string,ModelOption>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page=0;page<20;page++) {
      const result = await this.request('model/list',{includeHidden:false,...(cursor?{cursor}:{})})
      for (const model of parseModels(result.data)) models.set(model.model,model)
      if (!result.nextCursor) { this.modelCache=[...models.values()]; return this.modelCache }
      const next: unknown = result.nextCursor
      if (typeof next!=='string'||cursors.has(next)) throw new Error('模型目录分页异常，请重新连接')
      cursor=next; cursors.add(next)
    }
    throw new Error('模型目录页数超出限制，请重新连接')
  }
  async run(cwd: string, prompt: string, options: GenerationOptions & {
    resume?: string
    beforeTurn?: (thread: string) => Promise<void>
    onTurn?: (id: string) => Promise<void>
    write?: boolean; schema?: unknown; signal: AbortSignal; ephemeral?: boolean; config?: Record<string, unknown> }) {
    if (options.signal.aborted) throw new Error('任务已取消')
    const needsCatalog = !!(options.model || options.reasoningEffort || (options.serviceTier && options.serviceTier!=='default'))
    const models = needsCatalog ? await this.listModels() : []
    if (options.signal.aborted) throw new Error('任务已取消')
    if (options.model) validateGeneration(options,models)
    const result = await this.request(options.resume ? 'thread/resume' : 'thread/start', {
      ...(options.resume ? { threadId: options.resume, excludeTurns: true } : {}),
      cwd, approvalPolicy: 'never', sandbox: options.write ? 'workspace-write' : 'read-only',
      ...(options.ephemeral ? { ephemeral: true } : {}),
      ...(options.config ? { config: options.config } : {}),
      ...(options.model ? { model: options.model } : {}),
    })
    if (options.signal.aborted) throw new Error('任务已取消')
    validateGeneration(options,models,result.model)
    const thread = result.thread.id
    if (options.resume && (thread !== options.resume || result.thread.status?.type === 'active')) throw new Error('执行会话已变化或仍在运行')
    await options.beforeTurn?.(thread)
    if (options.signal.aborted) throw new Error('任务已取消')
    return new Promise<string>((resolve, reject) => {
      const cleanup = () => options.signal.removeEventListener('abort', abort)
      const abort = () => { this.close(); cleanup(); reject(new Error('任务已取消')) }
      options.signal.addEventListener('abort', abort, { once: true })
      this.active = {
        thread, text: '', pending: [],
        resolve: value => { cleanup(); resolve(value) },
        reject: error => { cleanup(); reject(error) },
        timer: setTimeout(() => { cleanup(); reject(new Error('Codex 等待超时，请核对会话后再重试')); this.close() }, options.beforeTurn ? 1800000 : 300000),
      }
      const current = this.active
      this.request('turn/start', {
        threadId: thread, input: [{ type: 'text', text: prompt }],
        ...turnGeneration(options),
        sandboxPolicy: options.write
          ? { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false }
          : { type: 'readOnly', networkAccess: false },
        ...(options.schema ? { outputSchema: options.schema } : {}),
      }).then(async response => {
        if (this.active !== current) return
        current.turnId = response?.turn?.id
        if (options.onTurn) {
          if (!current.turnId) throw new Error('未收到执行回合编号，请核对会话')
          await options.onTurn(current.turnId)
        }
        if (this.active !== current) return
        const pending = current.pending
        current.pending = undefined
        for (const event of pending ?? []) this.receive(event)
      }).catch(error => {
        const active = this.active
        if (active === current) { clearTimeout(active.timer); this.active = null }
        cleanup(); reject(error)
      })
    })
  }
  private fail(error: Error) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error) }
    this.pending.clear()
    if (this.active) { const active = this.active; this.active = null; clearTimeout(active.timer); active.reject(error) }
  }
  close() {
    this.modelCache = null
    const child = this.child; this.child = null
    this.fail(new Error('Codex 连接已停止'))
    child?.stdin.end()
    if (child?.pid && process.platform === 'win32') {
      // Include command descendants when the user stops an execution.
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => { child.kill() })
    } else child?.kill()
  }
}
