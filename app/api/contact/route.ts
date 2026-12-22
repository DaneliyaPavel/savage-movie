/**
 * API route для обработки контактной формы
 * Основной канал — email на hello@savagemovie.ru (Resend).
 * Telegram — дополнительный канал, работает только если настроен.
 */
import { NextRequest, NextResponse } from 'next/server'
import { sendEmail } from '@/lib/integrations/resend/client'
import { isSmtpConfigured, sendSmtpMail } from '@/lib/integrations/smtp/client'
import {
  escapeTelegram,
  isTelegramConfigured,
  sendTelegramMessage,
} from '@/lib/integrations/telegram/client'
import {
  buildAiCourseMail,
  courseCardTime,
  parseAiCourseLead,
  isEarly,
  type AiCourseLead,
} from '@/lib/leads/ai-course'
import { notifyByturn } from '@/lib/leads/byturn'
import { mailtoHref } from '@/lib/leads/mailto'
import { readJsonBody } from '@/lib/leads/read-json-body'
import { logger } from '@/lib/utils/logger'

/** Почта, на которую падают все заявки с сайта */
const DEFAULT_CONTACT_EMAIL = 'hello@savagemovie.ru'
const CONTACT_EMAIL = process.env.ADMIN_EMAIL || DEFAULT_CONTACT_EMAIL

/**
 * Потолок тела запроса. nginx уже режет /api/contact на 16 КБ; порог приложения
 * вдвое выше, поэтому на корректных заявках (до ~7 КБ даже с блоком ai-course)
 * ничего не меняет, а прямой запрос в обход nginx не буферизуется без предела.
 */
const MAX_BODY_BYTES = 32 * 1024

interface ContactFormBody {
  name?: unknown
  email?: unknown
  phone?: unknown
  telegram?: unknown
  company?: unknown
  message?: unknown
  budget?: unknown
  projectType?: unknown
  /** 'ai-course': предзапись с лендинга ai.savagemovie.ru, см. lib/leads/ai-course.ts */
  source?: unknown
  lead?: unknown
  directRef?: unknown
  instagram?: unknown
}

interface ContactSubmission {
  name: string
  email: string | null
  phone: string | null
  telegram: string | null
  company: string | null
  message: string
  budget: number | null
  projectType: string | null
}

const PROJECT_TYPE_LABELS: Record<string, string> = {
  commercial: 'Коммерция',
  musicVideo: 'Клип',
  documentary: 'Документалка',
  brandFilm: 'Бренд-фильм',
  ai: 'AI-проект',
  course: 'Обучение',
  other: 'Другое',
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Ник в Telegram: 5-32 символа, буквы/цифры/подчёркивание */
const TELEGRAM_HANDLE_PATTERN = /^[a-zA-Z0-9_]{5,32}$/

function sanitizeString(value: unknown, maxLength: number = 1000): string {
  if (typeof value !== 'string') return ''
  return value.slice(0, maxLength).trim()
}

function formatBudgetRu(value: number): string {
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}М ₽`
  if (value >= 1000) return `${(value / 1000).toFixed(0)}К ₽`
  return `${value} ₽`
}

/** Полное экранирование для HTML-письма */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Приводит любой способ написать ник к виду @name.
 * Люди присылают и «@name», и «name», и ссылку t.me/name.
 */
function normalizeTelegramHandle(value: unknown): string {
  const raw = sanitizeString(value, 60)
    .replace(/^https?:\/\//i, '')
    .replace(/^t\.me\//i, '')
    .replace(/^@/, '')

  return TELEGRAM_HANDLE_PATTERN.test(raw) ? `@${raw}` : ''
}

function projectTypeLabel(projectType: string): string {
  return PROJECT_TYPE_LABELS[projectType] || projectType
}

function formatSubmittedAt(): string {
  return new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })
}

function buildEmailHtml(data: ContactSubmission): string {
  const rows: string[] = [`<p><strong>Имя:</strong> ${escapeHtml(data.name)}</p>`]

  if (data.phone) {
    rows.push(`<p><strong>Телефон:</strong> ${escapeHtml(data.phone)}</p>`)
  }

  if (data.telegram) {
    const handle = data.telegram.replace(/^@/, '')
    rows.push(
      `<p><strong>Telegram:</strong> <a href="https://t.me/${escapeHtml(handle)}">${escapeHtml(
        data.telegram
      )}</a></p>`
    )
  }

  if (data.email) {
    // Ссылка только для безопасного адреса: «?bcc=…» в mailto подмешивает чужих получателей
    const href = mailtoHref(data.email)
    const label = escapeHtml(data.email)
    rows.push(
      `<p><strong>Email:</strong> ${href ? `<a href="${escapeHtml(href)}">${label}</a>` : label}</p>`
    )
  }

  if (data.company) {
    rows.push(`<p><strong>Компания:</strong> ${escapeHtml(data.company)}</p>`)
  }

  if (data.projectType) {
    rows.push(
      `<p><strong>Тип проекта:</strong> ${escapeHtml(projectTypeLabel(data.projectType))}</p>`
    )
  }

  if (data.budget !== null) {
    rows.push(`<p><strong>Бюджет:</strong> ${escapeHtml(formatBudgetRu(data.budget))}</p>`)
  }

  if (data.message) {
    rows.push(
      `<p><strong>Сообщение:</strong></p><p>${escapeHtml(data.message).replace(/\n/g, '<br />')}</p>`
    )
  }

  rows.push(
    `<p style="color:#888"><small>Отправлено: ${escapeHtml(formatSubmittedAt())}</small></p>`
  )

  return `<h2>Новая заявка с сайта</h2>${rows.join('')}`
}

function courseCard(
  data: ContactSubmission,
  lead: AiCourseLead,
  instagram: string,
  receivedAt: Date
) {
  // POST has already normalized and validated both usernames.
  const telegram = data.telegram?.replace(/^@/, '')
  const name = data.name
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const buttons: { text: string; url: string }[] = []
  const contacts: string[] = []
  function contact(channel: string, nick: string, url: string, action: string) {
    const icon = channel === 'Telegram' ? '✈️' : '📸'
    contacts.push(`${icon} ${channel}  <a href="${url}">@${nick}</a>`)
    buttons.push({ text: telegram && instagram ? channel : action, url })
  }
  if (telegram) contact('Telegram', telegram, `https://t.me/${telegram}`, 'Написать в Telegram')
  if (instagram) {
    contact('Instagram', instagram, `https://www.instagram.com/${instagram}/`, 'Открыть Instagram')
  }
  const tier = {
    basic: 'Тариф «Базовый»',
    advanced: 'Тариф «Продвинутый»',
    undecided: 'Тариф не выбран',
  }[lead.tier]
  const text = [
    isEarly(receivedAt) ? '🎬 Предзапись · AI-видео' : '🎓 Запись · AI-видео',
    '',
    '<b>' + escapeTelegram(name) + '</b>',
    tier,
    '',
    ...(contacts.length ? contacts : ['Контакты не указаны']),
    '',
    '✓ Обработка данных',
    lead.announcements ? '✓ Новости и анонсы' : '<b>Без рассылки</b>',
    '',
    courseCardTime(receivedAt),
  ].join('\n')
  return { text, buttons }
}

function buildTelegramMessage(data: ContactSubmission): string {
  const lines: string[] = [
    '📩 <b>Новая заявка с сайта</b>',
    '',
    `👤 <b>Имя:</b> ${escapeTelegram(data.name)}`,
  ]

  if (data.phone) {
    lines.push(`📱 <b>Телефон:</b> ${escapeTelegram(data.phone)}`)
  }

  if (data.telegram) {
    lines.push(`💬 <b>Telegram:</b> ${escapeTelegram(data.telegram)}`)
  }

  if (data.email) {
    lines.push(`✉️ <b>Email:</b> ${escapeTelegram(data.email)}`)
  }

  if (data.company) {
    lines.push(`🏢 <b>Компания:</b> ${escapeTelegram(data.company)}`)
  }

  if (data.projectType) {
    lines.push(`🎬 <b>Тип проекта:</b> ${escapeTelegram(projectTypeLabel(data.projectType))}`)
  }

  if (data.budget !== null) {
    lines.push(`💰 <b>Бюджет:</b> ${escapeTelegram(formatBudgetRu(data.budget))}`)
  }

  if (data.message) {
    lines.push('', `💬 <b>Сообщение:</b>`, escapeTelegram(data.message))
  }

  lines.push('', `🕐 ${escapeTelegram(formatSubmittedAt())}`)

  return lines.join('\n')
}

/** Заголовок письма: сразу видно, от кого заявка */
function buildSubject(data: ContactSubmission): string {
  const parts = ['Новая заявка с сайта', data.name]
  if (data.projectType) parts.push(projectTypeLabel(data.projectType))
  return parts.join(' — ').replace(/[\r\n]/g, ' ')
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await readJsonBody(request, MAX_BODY_BYTES)
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status })
    }
    const body = parsed.body as ContactFormBody
    const { name, email, phone, telegram, company, message, budget, projectType } = body

    // One server timestamp governs acceptance, email and the registration number.
    const receivedAt = new Date()
    if (
      body.source === 'ai-course' &&
      receivedAt.getTime() >= Date.parse('2027-01-16T00:00:00+03:00')
    ) {
      return NextResponse.json(
        { error: 'Запись в январскую группу закрыта', code: 'enrollment_closed' },
        { status: 410, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const sanitizedName = sanitizeString(name, 100)
    const sanitizedPhone = sanitizeString(phone, 20)
    const sanitizedTelegram = normalizeTelegramHandle(telegram)
    const rawEmail = sanitizeString(email, 200).toLowerCase()
    const sanitizedEmail = EMAIL_PATTERN.test(rawEmail) ? rawEmail : ''
    const sanitizedCompany = sanitizeString(company, 200)
    const sanitizedMessage = sanitizeString(message, 2000)

    if (!sanitizedName || sanitizedName.length < 2) {
      return NextResponse.json({ error: 'Имя должно содержать минимум 2 символа' }, { status: 400 })
    }

    // Формы на сайте различаются: где-то обязателен телефон, где-то email.
    // Достаточно любого рабочего контакта.
    const hasPhone = sanitizedPhone.length >= 5
    if (!hasPhone && !sanitizedEmail && !sanitizedTelegram) {
      return NextResponse.json(
        { error: 'Укажите телефон, Telegram или email для связи' },
        { status: 400 }
      )
    }

    let sanitizedBudget: number | null = null
    if (budget !== undefined && budget !== null) {
      const budgetNum = typeof budget === 'number' ? budget : Number(budget)
      if (!isNaN(budgetNum) && budgetNum >= 0 && budgetNum <= 100000000) {
        sanitizedBudget = Math.floor(budgetNum)
      }
    }

    const submission: ContactSubmission = {
      name: sanitizedName,
      email: sanitizedEmail || null,
      phone: hasPhone ? sanitizedPhone : null,
      telegram: sanitizedTelegram || null,
      company: sanitizedCompany || null,
      message: sanitizedMessage,
      budget: sanitizedBudget,
      projectType:
        projectType && typeof projectType === 'string' ? sanitizeString(projectType, 50) : null,
    }

    const aiLead = parseAiCourseLead(body as Record<string, unknown>)
    if (aiLead.kind === 'invalid') {
      return NextResponse.json({ error: aiLead.error }, { status: 400 })
    }

    const centralized = process.env.BYTURN_COURSE_DELIVERY === 'on'
    const instagram =
      aiLead.kind === 'ok' && typeof body.instagram === 'string'
        ? body.instagram.trim().toLowerCase().replace(/^@/, '')
        : ''
    if ((centralized || instagram) && !/^(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9_.]{1,30}$/.test(instagram))
      return NextResponse.json({ error: 'Проверьте Instagram' }, { status: 400 })
    if (centralized && (aiLead.kind !== 'ok' || !submission.telegram))
      return NextResponse.json({ error: 'Проверьте заявку и Telegram' }, { status: 400 })
    // Предзапись на AI-курс получает свой шаблон письма, остальные формы остаются как были
    const mail =
      aiLead.kind === 'ok'
        ? buildAiCourseMail(
            aiLead.lead,
            {
              name: submission.name,
              email: submission.email,
              phone: submission.phone,
              telegram: submission.telegram,
              instagram: instagram || undefined,
            },
            receivedAt
          )
        : {
            subject: buildSubject(submission),
            html: buildEmailHtml(submission),
            text: undefined,
          }

    const deliveries: Array<{ channel: string; promise: Promise<unknown> }> = []

    if (isSmtpConfigured()) {
      deliveries.push({
        channel: 'smtp',
        promise: sendSmtpMail({
          to: CONTACT_EMAIL,
          subject: mail.subject,
          html: mail.html,
          ...(mail.text ? { text: mail.text } : {}),
          ...(submission.email ? { replyTo: submission.email } : {}),
        }),
      })
    }

    if (process.env.RESEND_API_KEY) {
      deliveries.push({
        channel: 'email',
        promise: sendEmail({
          to: CONTACT_EMAIL,
          subject: mail.subject,
          html: mail.html,
          ...(mail.text ? { text: mail.text } : {}),
          ...(submission.email ? { replyTo: submission.email } : {}),
        }),
      })
    }

    if (
      centralized &&
      aiLead.kind === 'ok' &&
      'leadId' in mail &&
      typeof mail.leadId === 'string' &&
      submission.telegram
    ) {
      const accepted = notifyByturn(
        body.directRef,
        mail.leadId,
        aiLead.lead.tier,
        submission.name,
        submission.telegram,
        false,
        {
          telegram: submission.telegram,
          instagram: instagram || undefined,
          consent: { personalData: true, announcements: aiLead.lead.announcements },
        }
      ).then(ok => {
        if (!ok) throw Error('course_delivery_failed')
      })
      deliveries.push({ channel: 'byturn', promise: accepted })
    }
    if (!centralized && isTelegramConfigured()) {
      const card =
        aiLead.kind === 'ok' && 'leadId' in mail
          ? courseCard(submission, aiLead.lead, instagram, receivedAt)
          : null
      deliveries.push({
        channel: 'telegram',
        promise: sendTelegramMessage(card?.text ?? buildTelegramMessage(submission), card?.buttons),
      })
    }

    if (deliveries.length === 0) {
      logger.error('Нет настроенных каналов доставки заявок', null, {
        route: '/api/contact',
        hint: 'Задайте SMTP_HOST/SMTP_USER/SMTP_PASSWORD или TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID',
      })
      return NextResponse.json({ error: 'Сервис временно недоступен' }, { status: 500 })
    }

    const results = await Promise.allSettled(deliveries.map(delivery => delivery.promise))

    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        logger.error('Не удалось доставить заявку', result.reason, {
          route: '/api/contact',
          channel: deliveries[index]?.channel ?? 'unknown',
        })
      }
    })

    const delivered = results.some(result => result.status === 'fulfilled')

    if (!delivered) {
      return NextResponse.json({ error: 'Ошибка отправки заявки' }, { status: 500 })
    }

    if (
      !centralized &&
      aiLead.kind === 'ok' &&
      'leadId' in mail &&
      typeof mail.leadId === 'string'
    ) {
      await notifyByturn(
        body.directRef,
        mail.leadId,
        aiLead.lead.tier,
        submission.name,
        submission.telegram,
        deliveries.some((d, i) => d.channel === 'telegram' && results[i]?.status === 'fulfilled'),
        { consent: { personalData: true, announcements: aiLead.lead.announcements } }
      )
    }
    return NextResponse.json({ success: true })
  } catch (error: unknown) {
    logger.error('Ошибка обработки заявки', error, { route: '/api/contact', method: 'POST' })
    return NextResponse.json({ error: 'Ошибка отправки заявки' }, { status: 500 })
  }
}
