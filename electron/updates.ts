export const releases = 'https://github.com/Tianlang-2000/hextechAgent/releases'

// The repository publishes Windows installers as GitHub pre-releases.
export function latestVersion(feed: string) {
  const versions = [...feed.matchAll(/<link\b[^>]*\bhref="https:\/\/github\.com\/Tianlang-2000\/hextechAgent\/releases\/tag\/v(\d{1,8}\.\d{1,8}\.\d{1,8})"/g)]
    .map(match => match[1])
  if (!versions.length || !feed.includes('</feed>')) throw new Error('无法识别版本列表')
  return versions.sort(compareVersions).at(-1)!
}

export function compareVersions(left: string, right: string) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

export async function fetchVersion(request: typeof fetch) {
  const response = await request(releases + '.atom', {
    signal: AbortSignal.timeout(12000), cache: 'no-store', credentials: 'omit',
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return latestVersion(await response.text())
}
