import assert from 'node:assert/strict'
import test from 'node:test'
import { latestVersion, compareVersions, fetchVersion, releases } from '../electron/updates'

const link = (version: string) => '<link rel="alternate" href="' + releases + '/tag/v' + version + '"/>'
test('updates use the highest numeric release from the project feed only', async () => {
  const feed = '<feed>' + link('0.10.1') + link('0.9.9') + link('2.0.0-beta') +
    link('9.0.0').replace('hextechAgent', 'other') + '</feed>'
  assert.equal(await fetchVersion(async (url, init) => {
    assert.equal(url, releases + '.atom')
    assert.equal(init?.credentials, 'omit')
    return new Response(feed)
  }), '0.10.1')
  assert.ok(compareVersions('0.10.1', '0.9.9') > 0)
  assert.ok(compareVersions('0.5.0', '0.5.1') < 0)
  assert.equal(compareVersions('0.5.0', '0.5.0'), 0)
})
test('update errors never masquerade as an up-to-date result', async () => {
  assert.throws(() => latestVersion('<html>login</html>'))
  assert.throws(() => latestVersion('<feed>' + link('3.0.0')))
  await assert.rejects(fetchVersion(async () => new Response('', { status: 403 })), /403/)
})

import { AppUpdater } from '../electron/app-updater'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { UpdateState } from '../src/shared'

async function fixture(t: import('node:test').TestContext) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'hextech-update-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const phases: UpdateState[] = []
  const name = 'Hextech-Agent-Setup-0.6.0-x64.exe'
  const body = 'test installer'
  const hash = createHash('sha256').update(body).digest('hex')
  const source = {
    version: '0.6.0', sums: hash + '  ' + name,
    get: async (_signal: AbortSignal) => new Response(body, { headers: { 'content-length': String(body.length) } }),
  }
  const updater = new AppUpdater('0.5.3', folder, async (url, init) => {
    assert.equal(init?.credentials, 'omit')
    if (url === releases + '.atom') return new Response('<feed>' + link(source.version) + '</feed>')
    const prefix = releases + '/download/v0.6.0/'
    if (url === prefix + 'SHA256SUMS.txt') return new Response(source.sums)
    assert.equal(url, prefix + name)
    return source.get(init!.signal!)
  }, state => phases.push(state))
  await updater.check(true)
  return { folder, file: path.join(folder, name), source, updater, phases, body }
}

test('updates require explicit download and install, with progress and verified bytes', async t => {
  const { folder, file, updater, phases, body } = await fixture(t)
  assert.deepEqual(await readdir(folder), [])
  await Promise.all([updater.download(), updater.download()])
  assert.equal(updater.state.phase, 'ready')
  assert.ok(phases.some(state => state.received === body.length && state.total === body.length))
  let launches = 0
  const launch = async (exe: string) => {
    assert.equal(exe, file)
    assert.equal(await readFile(exe, 'utf8'), body)
    launches++
  }
  await Promise.all([updater.install(launch), updater.install(launch)])
  assert.equal(launches, 1)
})
test('reject mismatched metadata, corrupt downloads and changes after verification', async t => {
  const { folder, file, updater, source } = await fixture(t)
  const sums = source.sums
  source.sums = sums.replace('0.6.0','0.6.1')
  await updater.download()
  assert.equal(updater.state.phase, 'error')
  source.sums = sums
  const good = source.get
  source.get = async () => new Response('wrong')
  await updater.download()
  assert.deepEqual(await readdir(folder), [])
  source.get = good
  await updater.download()
  assert.equal(await readFile(file, 'utf8'), 'test installer')
  await writeFile(file, 'changed')
  let launched = false
  await updater.install(async () => { launched = true })
  assert.equal(launched, false)
  assert.match(updater.state.error!, /校验失败/)
})
test('cancel and retry, never download a downgrade', async t => {
  const { folder, updater, source } = await fixture(t)
  const good = source.get
  source.get = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
    updater.cancel()
  })
  await updater.download()
  assert.equal(updater.state.phase, 'available')
  assert.deepEqual(await readdir(folder), [])
  source.get = good
  await updater.download()
  assert.equal(String(updater.state.phase), 'ready')
  const other = await fixture(t)
  other.source.sums = ''
  await other.updater.download()
  other.source.version = '0.4.0'
  await other.updater.check(true)
  await other.updater.download()
  assert.equal(other.updater.state.phase, 'current')
  assert.deepEqual(await readdir(other.folder), [])
})
