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
