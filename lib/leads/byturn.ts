import { writeFile, rename, unlink } from 'node:fs/promises'
import { createHash, createHmac } from 'node:crypto'
import { logger } from '@/lib/utils/logger'
import type { AiCourseTier } from './ai-course'

// Explicit contact delivery only for the dedicated course handler.
export async function notifyByturn(
  directRef: unknown,
  ref: string,
  tier: AiCourseTier,
  name: string,
  telegram: string | null,
  notified: boolean,
  contacts?: {
    telegram?: string
    instagram?: string
    consent: { personalData: true; announcements: boolean }
  }
) {
  const key = process.env.BYTURN_REGISTRATION_KEY
  const endpoint = process.env.BYTURN_REGISTRATION_URL
  if (!endpoint || !key) return
  const token =
    typeof directRef === 'string' && /^[A-Za-z0-9_-]{64}$/.test(directRef) ? directRef : undefined
  const handleHash = telegram
    ? createHash('sha256').update(telegram.replace(/^@/, '').toLowerCase()).digest('hex')
    : undefined
  const data = { token, ref, tier, name, handleHash, notified, ...contacts }
  let queued = false
  const dir = process.env.BYTURN_OUTBOX
  const file =
    dir && /^AI-[0-9]{6}-[0-9]{4}-[A-Z0-9]{4}$/.test(ref) ? dir + '/' + ref + '.json' : null
  if (file) {
    try {
      await writeFile(file + '.tmp', JSON.stringify(data), { mode: 0o600, flag: 'wx' })
      await rename(file + '.tmp', file)
      queued = true
    } catch {
      logger.warn('Не удалось сохранить заявку для повторной передачи', { route: '/api/contact' })
    }
  }
  try {
    const url = new URL(endpoint)
    if (
      !/^[a-f0-9]{64}$/.test(key) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/v1/course-registration'
    )
      throw new Error()
    const body = JSON.stringify({ ...data, at: Date.now() })
    const signature = createHmac('sha256', key)
      .update('registration-v1\n' + body)
      .digest('hex')
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const reply = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'content-type': 'application/json', 'x-byturn-signature': signature },
          body,
          signal: AbortSignal.timeout(1200),
        })
        await reply.body?.cancel()
        if (reply.ok) {
          if (file) await unlink(file).catch(() => undefined)
          return true
        }
        if (reply.status < 500) break
      } catch {
        // A timeout may follow a successful insert. Retries carry the same signed event.
      }
    }
  } catch {
    // A bad configuration must not turn a delivered submission into an error.
  }
  logger.warn('Не удалось передать номер заявки в byturn', { route: '/api/contact' })
  return queued
}
