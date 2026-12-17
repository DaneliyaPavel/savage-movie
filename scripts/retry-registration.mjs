// Run inside the isolated contact container, using its existing environment.
import { createHmac } from 'node:crypto'
import { readFile, readdir, stat, unlink } from 'node:fs/promises'
const {
  BYTURN_OUTBOX: dir,
  BYTURN_REGISTRATION_KEY: key,
  BYTURN_REGISTRATION_URL: endpoint,
} = process.env
const url = new URL(endpoint)
if (
  !dir ||
  !key ||
  url.protocol !== 'https:' ||
  url.pathname !== '/v1/course-registration' ||
  url.username ||
  url.password ||
  url.search ||
  url.hash
)
  throw Error('configuration')
let failures = 0
for (const entry of await readdir(dir)) {
  if (!/^AI-[0-9]{6}-[0-9]{4}-[A-Z0-9]{4}\.json$/.test(entry)) continue
  const file = dir + '/' + entry
  try {
    if (Date.now() - (await stat(file)).mtimeMs < 60000) continue
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (data.ref + '.json' !== entry) throw Error('ref')
    const body = JSON.stringify({ ...data, at: Date.now() })
    const signature = createHmac('sha256', key)
      .update('registration-v1\n' + body)
      .digest('hex')
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-byturn-signature': signature },
      body,
      signal: AbortSignal.timeout(5000),
    })
    await res.body?.cancel()
    if (res.ok) await unlink(file)
    else failures++
  } catch {
    failures++
  }
}
if (failures) {
  console.error('pending submissions', failures)
  process.exitCode = 1
}
