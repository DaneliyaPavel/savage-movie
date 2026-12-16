import { createHmac } from 'node:crypto'
import { logger } from '@/lib/utils/logger'
import type { AiCourseTier } from './ai-course'

// Best effort after the form has already delivered. Never forward contact fields or UTM.
export async function notifyByturn(token: unknown, ref: string, tier: AiCourseTier) {
  const key = process.env.BYTURN_REGISTRATION_KEY
  const endpoint = process.env.BYTURN_REGISTRATION_URL
  if (!endpoint || !key || typeof token !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(token)) return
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
    const body = JSON.stringify({ token, ref, tier, at: Date.now() })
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
        if (reply.ok) return
        if (reply.status < 500) break
      } catch {
        // A timeout may follow a successful insert. Retries carry the same signed event.
      }
    }
  } catch {
    // A bad configuration must not turn a delivered submission into an error.
  }
  logger.warn('Не удалось передать номер заявки в byturn', { route: '/api/contact' })
}
