import { createHmac } from 'node:crypto'
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const sendEmail = vi.fn()
const sendSmtpMail = vi.fn()

vi.mock('@/lib/integrations/resend/client', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

vi.mock('@/lib/integrations/smtp/client', () => ({
  sendSmtpMail: (...args: unknown[]) => sendSmtpMail(...args),
  isSmtpConfigured: () =>
    Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD),
}))

vi.mock('@/lib/utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

/** Настоящий запрос: маршрут сам читает поток тела с потолком по размеру */
function makeRawRequest(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest('http://localhost/api/contact', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    ...(typeof body === 'string' ? {} : { duplex: 'half' }),
  } as RequestInit)
}

function makeRequest(body: unknown): NextRequest {
  return makeRawRequest(JSON.stringify(body))
}

/** Роут читает env на уровне модуля, поэтому импортируем его заново на каждый кейс */
async function loadRoute() {
  vi.resetModules()
  return import('../route')
}

const validSubmission = {
  name: 'Иван',
  phone: '+79990000000',
  message: 'Хочу снять ролик',
  budget: 500000,
  projectType: 'commercial',
}

describe('POST /api/contact', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.RESEND_API_KEY
    delete process.env.ADMIN_EMAIL
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_CHAT_ID
    delete process.env.TELEGRAM_API_BASE
    delete process.env.SMTP_HOST
    delete process.env.SMTP_USER
    delete process.env.SMTP_PASSWORD
    sendEmail.mockResolvedValue({ id: 'email_1' })
    sendSmtpMail.mockResolvedValue({ messageId: 'smtp_1' })
  })

  it('отправляет заявку на hello@savagemovie.ru, когда ADMIN_EMAIL не задан', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'hello@savagemovie.ru' })
  })

  it('принимает заявку с email вместо телефона и ставит его в reply-to', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    const { POST } = await loadRoute()

    const response = await POST(
      makeRequest({ name: 'Иван', email: 'Client@Example.COM', message: 'Привет' })
    )

    expect(response.status).toBe(200)
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ replyTo: 'client@example.com' })
  })

  it('отвечает 400, если нет ни телефона, ни email', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    const { POST } = await loadRoute()

    const response = await POST(makeRequest({ name: 'Иван', message: 'Привет' }))

    expect(response.status).toBe(400)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('принимает заявку только с ником в Telegram', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    const { POST } = await loadRoute()

    const response = await POST(
      makeRequest({ name: 'Иван', telegram: 'ivan_petrov', message: 'Заявка на созвон' })
    )

    expect(response.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].html).toContain('https://t.me/ivan_petrov')
  })

  it('нормализует ссылку t.me и голый ник до вида @name', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = 'chat-id'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => '' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    const response = await POST(makeRequest({ name: 'Иван', telegram: 'https://t.me/ivan_petrov' }))

    expect(response.status).toBe(200)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.text).toContain('@ivan_petrov')
    vi.unstubAllGlobals()
  })

  it('отклоняет мусор в поле Telegram, если других контактов нет', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    const { POST } = await loadRoute()

    const response = await POST(makeRequest({ name: 'Иван', telegram: '???' }))

    expect(response.status).toBe(400)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('успешен, если Telegram упал, но письмо ушло', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    process.env.TELEGRAM_BOT_TOKEN = 'token'
    process.env.TELEGRAM_CHAT_ID = '123'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'nope' })
    )
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('доставляет только через Telegram, когда Resend не настроен', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123456'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.telegram.org/botbot-token/sendMessage')
    const payload = JSON.parse(init.body)
    expect(payload.chat_id).toBe('123456')
    expect(payload.parse_mode).toBe('HTML')
    expect(payload.text).toContain('Иван')
    expect(payload.text).toContain('+79990000000')
    expect(payload.text).toContain('Коммерция')
    vi.unstubAllGlobals()
  })

  it('не ломает кавычки и угловые скобки в тексте для Telegram', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123456'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    await POST(
      makeRequest({
        name: 'Иван',
        phone: '+79990000000',
        message: 'Хочу "крутое" видео <про нас> & команду',
      })
    )

    const payload = JSON.parse(fetchMock.mock.calls[0][1].body)
    // кавычки остаются как есть — Telegram их не декодирует
    expect(payload.text).toContain('"крутое"')
    // а вот угловые скобки и амперсанд обязаны быть экранированы
    expect(payload.text).toContain('&lt;про нас&gt;')
    expect(payload.text).toContain('&amp; команду')
    expect(payload.text).not.toContain('&quot;')
    vi.unstubAllGlobals()
  })

  it('отвечает 500, если ни один канал доставки не настроен', async () => {
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(500)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('отвечает 500, если все каналы упали', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    sendEmail.mockRejectedValue(new Error('resend down'))
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(500)
  })

  it('уважает ADMIN_EMAIL, если он задан', async () => {
    process.env.RESEND_API_KEY = 'test-key'
    process.env.ADMIN_EMAIL = 'studio@savagemovie.ru'
    const { POST } = await loadRoute()

    await POST(makeRequest(validSubmission))

    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'studio@savagemovie.ru' })
  })
})

describe('POST /api/contact — SMTP и реле Telegram', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.RESEND_API_KEY
    delete process.env.ADMIN_EMAIL
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_CHAT_ID
    delete process.env.TELEGRAM_API_BASE
    delete process.env.SMTP_HOST
    delete process.env.SMTP_USER
    delete process.env.SMTP_PASSWORD
    sendEmail.mockResolvedValue({ id: 'email_1' })
    sendSmtpMail.mockResolvedValue({ messageId: 'smtp_1' })
  })

  function configureSmtp() {
    process.env.SMTP_HOST = 'smtp.yandex.ru'
    process.env.SMTP_USER = 'hello@savagemovie.ru'
    process.env.SMTP_PASSWORD = 'app-password'
  }

  it('доставляет заявку через SMTP на hello@savagemovie.ru', async () => {
    configureSmtp()
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(200)
    expect(sendSmtpMail).toHaveBeenCalledTimes(1)
    expect(sendSmtpMail.mock.calls[0][0]).toMatchObject({ to: 'hello@savagemovie.ru' })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('ставит email клиента в reply-to письма SMTP', async () => {
    configureSmtp()
    const { POST } = await loadRoute()

    await POST(makeRequest({ name: 'Иван', email: 'client@example.com', message: 'Привет' }))

    expect(sendSmtpMail.mock.calls[0][0]).toMatchObject({ replyTo: 'client@example.com' })
  })

  it('заявка доходит письмом, даже если Telegram недоступен', async () => {
    configureSmtp()
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ETIMEDOUT')))
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(200)
    expect(sendSmtpMail).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('шлёт Telegram через реле, когда задан TELEGRAM_API_BASE', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123'
    process.env.TELEGRAM_API_BASE = 'https://tg-relay.example.com'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    await POST(makeRequest(validSubmission))

    expect(fetchMock.mock.calls[0][0]).toBe('https://tg-relay.example.com/botbot-token/sendMessage')
    vi.unstubAllGlobals()
  })

  it('срезает хвостовой слеш у адреса реле', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123'
    process.env.TELEGRAM_API_BASE = 'https://tg-relay.example.com/'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    await POST(makeRequest(validSubmission))

    expect(fetchMock.mock.calls[0][0]).toBe('https://tg-relay.example.com/botbot-token/sendMessage')
    vi.unstubAllGlobals()
  })

  it('без реле идёт напрямую в api.telegram.org', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.TELEGRAM_CHAT_ID = '123'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })
    vi.stubGlobal('fetch', fetchMock)
    const { POST } = await loadRoute()

    await POST(makeRequest(validSubmission))

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.telegram.org/botbot-token/sendMessage')
    vi.unstubAllGlobals()
  })

  it('500, если SMTP упал и других каналов нет', async () => {
    configureSmtp()
    sendSmtpMail.mockRejectedValue(new Error('SMTP auth failed'))
    const { POST } = await loadRoute()

    const response = await POST(makeRequest(validSubmission))

    expect(response.status).toBe(500)
  })
  describe('предзапись на AI-курс (source: ai-course)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-20T12:00:00+03:00'))
      return () => {
        vi.useRealTimers()
      }
    })
    const aiSubmission = {
      name: 'Анна Тестова',
      email: 'Anna@Mail.RU',
      projectType: 'course',
      message: 'резервный текст',
      source: 'ai-course',
      lead: {
        tier: 'advanced',
        channel: 'email',
        button: 'hero',
        consent: { personalData: true, announcements: false, rev: '2026-10-01' },
      },
    }

    it.each([
      ['2026-12-24', '🎬 Предзапись', false],
      ['2026-12-25', '🎓 Запись', true],
    ] as const)('краткая карточка Telegram %s', async (day, stage, news) => {
      configureSmtp()
      vi.setSystemTime(new Date(day + 'T00:00:00+03:00'))
      vi.stubEnv('TELEGRAM_CHAT_ID', 'group')
      vi.stubEnv('TELEGRAM_BOT_TOKEN', 'fixture')
      const send = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal('fetch', send)
      try {
        const { POST } = await loadRoute()
        const response = await POST(
          makeRequest({
            ...aiSubmission,
            telegram: '@example_bot',
            instagram: '@Example.ig',
            lead: { ...aiSubmission.lead, consent: { personalData: true, announcements: news } },
          })
        )
        expect(response.status).toBe(200)
        const payload = JSON.parse(send.mock.calls[0][1].body)
        expect(payload).toMatchObject({
          chat_id: 'group',
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [
              [
                { text: 'Telegram', url: 'https://t.me/example_bot' },
                { text: 'Instagram', url: 'https://www.instagram.com/example.ig/' },
              ],
            ],
          },
        })
        expect(payload.text).toBe(`${stage} · AI-видео

<b>Анна Тестова</b>
Тариф «Продвинутый»

✈️ Telegram  <a href="https://t.me/example_bot">@example_bot</a>
📸 Instagram  <a href="https://www.instagram.com/example.ig/">@example.ig</a>

✓ Обработка данных
${news ? '✓ Новости и анонсы' : '<b>Без рассылки</b>'}

${day.slice(-2)}.12.2026 · 00:00 МСК`)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it.each([
      [
        'https://t.me/example_user',
        '',
        [{ text: 'Написать в Telegram', url: 'https://t.me/example_user' }],
      ],
      ['', 'only.ig', [{ text: 'Открыть Instagram', url: 'https://www.instagram.com/only.ig/' }]],
      ['', '', []],
    ] as const)(
      'показывает действия только для указанных контактов %s %s',
      async (telegram, instagram, buttons) => {
        configureSmtp()
        vi.stubEnv('TELEGRAM_CHAT_ID', 'group')
        vi.stubEnv('TELEGRAM_BOT_TOKEN', 'fixture')
        const send = vi.fn().mockResolvedValue({ ok: true })
        vi.stubGlobal('fetch', send)
        try {
          const { POST } = await loadRoute()
          const response = await POST(
            makeRequest({
              ...aiSubmission,
              telegram,
              instagram,
              lead: { ...aiSubmission.lead, tier: 'undecided' },
            })
          )
          expect(response.status).toBe(200)
          const payload = JSON.parse(send.mock.calls[0][1].body)
          expect(payload.reply_markup).toEqual(
            buttons.length ? { inline_keyboard: [buttons] } : undefined
          )
          expect(
            Array.from((payload.text as string).matchAll(/href="([^"]+)"/g), m => m[1])
          ).toEqual(buttons.map(b => b.url))
          const contact = telegram
            ? '✈️ Telegram  <a href="https://t.me/example_user">@example_user</a>'
            : instagram
              ? '📸 Instagram  <a href="https://www.instagram.com/only.ig/">@only.ig</a>'
              : 'Контакты не указаны'
          expect(payload.text).toBe(`🎬 Предзапись · AI-видео

<b>Анна Тестова</b>
Тариф не выбран

${contact}

✓ Обработка данных
<b>Без рассылки</b>

20.12.2026 · 12:00 МСК`)
        } finally {
          vi.unstubAllGlobals()
        }
      }
    )

    it.each([
      ['2026-12-24T23:59:59.999+03:00', 'ПРЕДЗАПИСЬ', '261224-2359'],
      ['2026-12-25T00:00:00+03:00', 'ЗАПИСЬ', '261225-0000'],
      ['2027-01-15T23:59:59.999+03:00', 'ЗАПИСЬ', '270115-2359'],
    ])('учитывает серверное время %s', async (at, stage, minute) => {
      configureSmtp()
      vi.setSystemTime(new Date(at))
      const { POST } = await loadRoute()
      const response = await POST(makeRequest(aiSubmission))
      expect(response.status).toBe(200)
      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.subject).toBe(stage + ' НА КУРС - Анна Тестова')
      expect(mail.text).toContain('AI-' + minute)
    })
    it('закрывает набор в полночь по Москве до любых отправок и сохраняет остальные формы', async () => {
      configureSmtp()
      vi.setSystemTime(new Date('2027-01-15T21:00:00Z'))
      const { POST } = await loadRoute()
      const external = vi.fn()
      vi.stubGlobal('fetch', external)
      try {
        const response = await POST(
          makeRequest({ ...aiSubmission, lead: { ...aiSubmission.lead, stage: 'preregistration' } })
        )
        expect(response.status).toBe(410)
        expect(await response.json()).toMatchObject({ code: 'enrollment_closed' })
        expect(sendSmtpMail).not.toHaveBeenCalled()
        expect(sendEmail).not.toHaveBeenCalled()
        expect(external).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
      expect(
        (
          await POST(
            makeRequest({ name: 'Тест студии', email: 'form@example.org', message: 'Запрос' })
          )
        ).status
      ).toBe(200)
    })
    it.each([undefined, null, '', '  ', '@', 123])(
      'отклоняет заявку без ника Instagram (%s) до отправки письма и уведомлений',
      async (instagram) => {
        configureSmtp()
        vi.stubEnv('BYTURN_COURSE_DELIVERY', 'on')
        const send = vi.fn()
        vi.stubGlobal('fetch', send)
        try {
          const { POST } = await loadRoute()
          const res = await POST(makeRequest({ ...aiSubmission, telegram: '@example_bot', instagram }))
          expect(res.status).toBe(400)
          expect(await res.json()).toEqual({ error: 'Проверьте Instagram' })
          expect(sendSmtpMail).not.toHaveBeenCalled()
          expect(sendEmail).not.toHaveBeenCalled()
          expect(send).not.toHaveBeenCalled()
        } finally {
          vi.unstubAllGlobals()
          vi.unstubAllEnvs()
        }
      }
    )

    it('отправляет контакты через единую очередь курса без второго сообщения в Telegram', async () => {
      configureSmtp()
      vi.stubEnv('BYTURN_COURSE_DELIVERY', 'on')
      vi.stubEnv('BYTURN_REGISTRATION_URL', 'https://fixture.test/v1/course-registration')
      vi.stubEnv('BYTURN_REGISTRATION_KEY', 'a'.repeat(64))
      vi.stubEnv('TELEGRAM_CHAT_ID', 'group')
      vi.stubEnv('TELEGRAM_BOT_TOKEN', 'fixture')
      const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal('fetch', send)
      try {
        const { POST } = await loadRoute()
        const base = { ...aiSubmission, telegram: '@example_bot' }
        expect((await POST(makeRequest({ ...base, instagram: 'bad..handle' }))).status).toBe(400)
        expect((await POST(makeRequest({ ...base, instagram: '@Example.ig' }))).status).toBe(200)
        expect(send).toHaveBeenCalledTimes(1)
        expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
          telegram: '@example_bot',
          instagram: 'example.ig',
          consent: { personalData: true, announcements: false },
          notified: false,
        })
        expect(sendSmtpMail.mock.calls[0][0].text).toContain('@example.ig')
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
    })
    it('после доставки передаёт только номер из письма, метку, тариф и время', async () => {
      configureSmtp()
      const send = vi
        .fn()
        .mockRejectedValueOnce(new Error())
        .mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal('fetch', send)
      vi.stubEnv('BYTURN_REGISTRATION_URL', 'https://fixture.test/v1/course-registration')
      vi.stubEnv('BYTURN_REGISTRATION_KEY', 'a'.repeat(64))
      try {
        const { POST } = await loadRoute()
        const submit = (directRef: string) => POST(makeRequest({ ...aiSubmission, directRef }))
        await submit('bad')
        expect(send).toHaveBeenCalledTimes(2)
        expect(JSON.parse(send.mock.calls[1][1].body).token).toBeUndefined()
        send.mockClear()
        send.mockRejectedValueOnce(new Error())
        expect((await submit('b'.repeat(64))).status).toBe(200)
        expect(send).toHaveBeenCalledTimes(2)
        const opts = send.mock.calls[1][1]
        expect(opts.body).toEqual(send.mock.calls[0][1].body)
        const signature = createHmac('sha256', 'a'.repeat(64))
          .update('registration-v1\n' + opts.body)
          .digest('hex')
        expect(opts.headers['x-byturn-signature']).toBe(signature)
        const body = JSON.parse(opts.body)
        expect(body).toEqual({
          token: 'b'.repeat(64),
          consent: { personalData: true, announcements: false },
          name: expect.any(String),
          notified: false,
          ref: expect.stringMatching(/^AI-/),
          tier: 'advanced',
          at: expect.any(Number),
        })
        expect(sendSmtpMail.mock.calls[1][0].text).toContain(body.ref)
        expect(sendSmtpMail.mock.calls[1][0].text).not.toContain(body.token)
        send.mockResolvedValue(new Response(null, { status: 503 }))
        expect((await submit('c'.repeat(64))).status).toBe(200)
        send.mockClear()
        sendSmtpMail.mockRejectedValueOnce(new Error())
        expect((await submit('d'.repeat(64))).status).toBe(500)
        expect(send).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
    })

    it('отправляет письмо по шаблону предзаписи с текстовой версией', async () => {
      configureSmtp()
      const { POST } = await loadRoute()

      const response = await POST(makeRequest(aiSubmission))

      expect(response.status).toBe(200)
      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.subject).toBe('ПРЕДЗАПИСЬ НА КУРС - Анна Тестова')
      expect(mail.html).toContain('Для CRM')
      expect(mail.text).toContain('Email: anna@mail.ru · удобнее всего')
      expect(mail.replyTo).toBe('anna@mail.ru')
      expect(mail.to).toBe('hello@savagemovie.ru')
    })

    it('отклоняет заявку без согласия на обработку данных и ничего не отправляет', async () => {
      configureSmtp()
      const { POST } = await loadRoute()

      const response = await POST(
        makeRequest({ ...aiSubmission, lead: { ...aiSubmission.lead, consent: {} } })
      )

      expect(response.status).toBe(400)
      expect(sendSmtpMail).not.toHaveBeenCalled()
    })

    it('обычные заявки идут по прежнему шаблону без текстовой версии', async () => {
      configureSmtp()
      const { POST } = await loadRoute()

      await POST(makeRequest(validSubmission))

      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.subject).toBe('Новая заявка с сайта — Иван — Коммерция')
      expect(mail).not.toHaveProperty('text')
    })
  })
})

describe('POST /api/contact — безопасность письма и тела запроса', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.RESEND_API_KEY
    delete process.env.ADMIN_EMAIL
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_CHAT_ID
    process.env.SMTP_HOST = 'smtp.yandex.ru'
    process.env.SMTP_USER = 'hello@savagemovie.ru'
    process.env.SMTP_PASSWORD = 'app-password'
    sendSmtpMail.mockResolvedValue({ messageId: 'smtp_1' })
  })

  describe('ссылка mailto: в письме', () => {
    it('обычный email остаётся ссылкой, Reply-To на месте', async () => {
      const { POST } = await loadRoute()

      await POST(makeRequest({ name: 'Иван', email: 'client@example.com', message: 'Привет' }))

      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.html).toContain('<a href="mailto:client@example.com">client@example.com</a>')
      expect(mail.replyTo).toBe('client@example.com')
    })

    it('email с параметрами mailto (bcc, subject, body) не превращается в ссылку', async () => {
      const { POST } = await loadRoute()
      const injected = 'x@y.zz?bcc=attacker%40evil.example&subject=hi&body=call%20me'

      const response = await POST(makeRequest({ name: 'Иван', email: injected, message: 'Привет' }))

      // Заявка принимается — отказывать настоящим людям из-за экзотического адреса нельзя
      expect(response.status).toBe(200)
      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.html).not.toContain('mailto:')
      expect(mail.html).not.toContain('<a href="mailto')
      // Адрес виден владельцу обычным текстом (с экранированным амперсандом)
      expect(mail.html).toContain('x@y.zz?bcc=attacker%40evil.example&amp;subject=hi')
    })

    it('экзотический, но настоящий адрес (апостроф) показывается текстом и не теряется', async () => {
      const { POST } = await loadRoute()

      const response = await POST(
        makeRequest({ name: 'Иван', email: "o'brien@example.com", message: 'Привет' })
      )

      expect(response.status).toBe(200)
      const mail = sendSmtpMail.mock.calls[0][0]
      expect(mail.html).not.toContain('mailto:')
      expect(mail.html).toContain('o&#039;brien@example.com')
      expect(mail.replyTo).toBe("o'brien@example.com")
    })
  })

  describe('потолок размера тела', () => {
    it('большой Content-Length даёт 413, заявка не уходит', async () => {
      const { POST } = await loadRoute()

      const response = await POST(
        makeRawRequest(JSON.stringify({ name: 'Иван', phone: '+79990000000' }), {
          'content-length': String(100 * 1024 * 1024),
        })
      )

      expect(response.status).toBe(413)
      await expect(response.json()).resolves.toEqual({ error: expect.any(String) })
      expect(sendSmtpMail).not.toHaveBeenCalled()
    })

    it('без Content-Length поток обрывается у потолка и даёт 413', async () => {
      const { POST } = await loadRoute()

      const chunk = new Uint8Array(16 * 1024).fill(0x20)
      let pulled = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulled >= 6400) {
              controller.close()
              return
            }
            pulled += 1
            controller.enqueue(chunk)
          },
        },
        { highWaterMark: 0 }
      )

      const response = await POST(makeRawRequest(stream))

      expect(response.status).toBe(413)
      // Потолок 32 КБ = 2 куска по 16 КБ; третий переполняет счётчик
      expect(pulled).toBeLessThanOrEqual(3)
      expect(sendSmtpMail).not.toHaveBeenCalled()
    })

    it('битый JSON даёт 400', async () => {
      const { POST } = await loadRoute()

      const response = await POST(makeRawRequest('{"name":'))

      expect(response.status).toBe(400)
      expect(sendSmtpMail).not.toHaveBeenCalled()
    })

    it('заявка со всеми полями на максимуме проходит', async () => {
      const { POST } = await loadRoute()
      const biggest = {
        name: 'я'.repeat(100),
        phone: '1'.repeat(20),
        telegram: 'a'.repeat(32),
        email: `${'я'.repeat(50)}@example.com`,
        company: 'я'.repeat(200),
        message: 'я'.repeat(2000),
        budget: 5_000_000,
        projectType: 'commercial',
      }
      expect(new TextEncoder().encode(JSON.stringify(biggest)).byteLength).toBeLessThan(16 * 1024)

      const response = await POST(makeRequest(biggest))

      expect(response.status).toBe(200)
    })
  })
})
