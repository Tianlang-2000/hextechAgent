import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { UpdateState } from '../src/shared'
import { compareVersions, fetchVersion, releases } from './updates'

const limit = 1024 ** 3
const filename = (version: string) => `Hextech-Agent-Setup-${version}-x64.exe`

async function verify(file: string, expected: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== expected) throw new Error('安装包校验失败，请重新下载')
}

export class AppUpdater {
  state: UpdateState
  private controller?: AbortController
  private verified?: { file: string; hash: string }

  constructor(current: string, private directory: string, private request: typeof fetch,
    private notify: (state: UpdateState, show: boolean) => void) {
    this.state = { current, phase: 'idle' }
  }

  private set(phase: UpdateState['phase'], fields: Partial<UpdateState> = {}, show = false) {
    this.state = { current: this.state.current, version: this.state.version, phase, ...fields }
    this.notify(this.state, show)
  }

  async check(manual: boolean) {
    if (!['idle', 'current', 'error'].includes(this.state.phase)) {
      if (manual) this.notify(this.state, true)
      return
    }
    this.set('checking', { version: undefined }, manual)
    try {
      const version = await fetchVersion(this.request)
      if (compareVersions(version, this.state.current) <= 0) return this.set('current')
      this.set('available', { version }, true)
    } catch {
      this.set('error', { error: '无法连接 GitHub，请检查网络后重试。' })
    }
  }

  cancel() { this.controller?.abort() }

  async download() {
    const { version, phase } = this.state
    if (!version || !['available', 'error'].includes(phase) || this.controller) return
    const name = filename(version)
    const url = releases + '/download/v' + version + '/'
    const file = path.join(this.directory, name)
    const partial = file + '.part'
    const controller = this.controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)])
    const get = async (asset: string, timeout: AbortSignal) => {
      const response = await this.request(url + asset, { credentials: 'omit', cache: 'no-store', signal: timeout })
      if (response.status !== 200 || !response.body) throw new Error('下载失败，请检查网络后重试')
      return response
    }
    this.set('downloading', { received: 0 })
    try {
      const sums = await get('SHA256SUMS.txt', AbortSignal.any([signal, AbortSignal.timeout(20000)]))
      const [hash, asset, extra] = (await sums.text()).trim().split(/\s+/)
      if (!/^[a-f0-9]{64}$/i.test(hash) || asset !== name || extra) throw new Error('版本校验信息无效')
      await mkdir(this.directory, { recursive: true })
      await rm(partial, { force: true })
      const response = await get(name, signal)
      const total = Number(response.headers.get('content-length')) || undefined
      if (total && (total < 0 || total > limit)) throw new Error('安装包大小异常')
      let received = 0, last = 0
      const progress = () => this.set('downloading', { received, total })
      const reader = response.body!.getReader()
      await pipeline(async function* () {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          received += value.byteLength
          if (received > limit) throw new Error('安装包大小异常')
          if (Date.now() - last >= 200) { progress(); last = Date.now() }
          yield value
        }
      }, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal })
      if (!received || (total && total !== received)) throw new Error('安装包下载不完整')
      this.set('verifying')
      await verify(partial, hash.toLowerCase())
      signal.throwIfAborted()
      await rename(partial, file)
      this.verified = { file, hash: hash.toLowerCase() }
      this.set('ready', {}, true)
    } catch (error) {
      const cancelled = controller.signal.aborted
      controller.abort()
      await rm(partial, { force: true }).catch(() => {})
      if (cancelled) this.set('available')
      else this.set('error', { error: '更新失败，请重试。' + (error as Error).message }, true)
    } finally { this.controller = undefined }
  }

  async install(launch: (file: string) => Promise<void>) {
    if (!this.verified || this.state.phase !== 'ready') return
    const { file, hash } = this.verified
    this.set('installing')
    try {
      await verify(file, hash)
      await launch(file)
    } catch (error) {
      this.verified = undefined
      this.set('error', { error: (error as Error).message }, true)
    }
  }
}
