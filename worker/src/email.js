// Email-уведомления. Все письма — на английском.
// Провайдер: Unisender Go (https://go2.unisender.ru), если задан
// UNISENDER_GO_API_KEY; иначе — по-старому Resend (https://resend.com).
// Всё поведение — за переменными окружения; если ни одного ключа нет, функции
// ничего не делают (система работает как раньше). Никаких секретов в коде.
//
// Переменные окружения (секреты/vars Worker'а):
//   UNISENDER_GO_API_KEY — ключ API Unisender Go. Если задан — шлём через него.
//   RESEND_API_KEY   — ключ API Resend (re_...), запасной путь до удаления Resend.
//   EMAIL_FROM       — отправитель, напр. "NEBA <noreply@ваш-домен>". По умолчанию
//                      onboarding@resend.dev (только для теста — письма уходят
//                      лишь на адрес аккаунта Resend).
//   EMAIL_REPLY_TO   — (необязательно) адрес для ответов.
//   TEST_EMAIL       — (тест) все письма уходят на этот адрес.
//   STUDIO_TZ        — таймзона салона (по умолчанию Asia/Tbilisi).
//   CLIENT_BASE_URL  — адрес витрины (для ссылки «отменить запись»).
//   SESSION_SECRET   — используется для подписи токена отмены.

import { cancelToken, reviewToken } from './logic.js'

const RESEND_ENDPOINT = 'https://api.resend.com/emails'
const UNISENDER_GO_ENDPOINT = 'https://go2.unisender.ru/ru/transactional/api/v1/email/send.json'
const LANG = 'en'

// --- Контент ---

function loc(v) {
  if (!v) return ''
  if (typeof v === 'string') return v
  return v.en || v.ru || v.ka || ''
}
function specName(sp) {
  return `${loc(sp.firstName)} ${loc(sp.lastName)}`.trim()
}

const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
function fmtDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number)
  return `${d} ${MONTHS_EN[(m || 1) - 1]} ${y}`
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}
function digits(s) {
  return String(s || '').replace(/[^\d]/g, '')
}

// --- Отправка: Unisender Go, если есть его ключ, иначе Resend ---

/** Настроена ли отправка писем хоть одним провайдером. */
export function mailEnabled(env) {
  return !!(env && (env.UNISENDER_GO_API_KEY || env.RESEND_API_KEY))
}

// "NEBA <noreply@neba.space>" -> { email, name }
export function parseFrom(from) {
  const m = String(from || '').match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
  if (m) return { email: m[2].trim(), name: m[1].trim() }
  return { email: String(from || '').trim(), name: '' }
}

// Текстовая версия письма для Unisender Go: из HTML без тегов.
export function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
      const t = text.replace(/<[^>]+>/g, '').trim()
      return href && !href.startsWith('tel:') && t !== href ? `${t} (${href})` : t
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h\d|tr|div|table)>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function sendViaUnisender(env, { from, recipients, subject, html, replyTo }) {
  const sender = parseFrom(from)
  const message = {
    recipients: recipients.map((email) => ({ email })),
    from_email: sender.email,
    from_name: sender.name || undefined,
    subject,
    body: { html, plaintext: htmlToText(html) },
    track_links: 0,
    track_read: 0,
  }
  if (replyTo) message.reply_to = replyTo
  try {
    const res = await fetch(UNISENDER_GO_ENDPOINT, {
      method: 'POST',
      headers: { 'X-API-KEY': env.UNISENDER_GO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ message }),
    })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      /* не JSON — залогируем как есть */
    }
    if (!res.ok || !data || data.status !== 'success') {
      console.error('Unisender Go error', res.status, data ? `${data.message || ''} (code ${data.code ?? '—'})` : text)
      return null
    }
    return data
  } catch (e) {
    console.error('Unisender Go fetch failed', e && e.message)
    return null
  }
}

async function sendViaResend(env, { from, recipients, subject, html, replyTo }) {
  const body = { from, to: recipients, subject, html }
  if (replyTo) body.reply_to = replyTo
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      console.error('Resend error', res.status, await res.text())
      return null
    }
    return await res.json()
  } catch (e) {
    console.error('Resend fetch failed', e && e.message)
    return null
  }
}

export async function sendEmail(env, { to, subject, html, replyTo }) {
  if (!mailEnabled(env)) return null
  let recipients = Array.isArray(to) ? to.filter(Boolean) : to ? [to] : []
  if (recipients.length === 0) return null
  if (env.TEST_EMAIL) recipients = [env.TEST_EMAIL]

  const from = env.EMAIL_FROM || 'NEBA <onboarding@resend.dev>'
  const msg = { from, recipients, subject, html, replyTo: replyTo || env.EMAIL_REPLY_TO }
  return env.UNISENDER_GO_API_KEY ? sendViaUnisender(env, msg) : sendViaResend(env, msg)
}

// --- Получатели ---

// Учётка сотрудника, привязанная к карточке специалиста (у неё и хранится почта).
function masterUser(data, specialistId) {
  return (data.users || []).find((u) => u.specialistId === specialistId && u.email) || null
}
function masterEmail(data, specialistId) {
  const u = masterUser(data, specialistId)
  if (u) return u.email
  const sp = (data.specialists || []).find((s) => s.id === specialistId) // legacy
  return sp && sp.email ? sp.email : null
}
// Сотрудники студии с почтой, которым уходит уведомление о записи: все, кроме
// мастера этой записи (ему уходит своё письмо) и мастеров ДРУГИХ специалистов —
// чужие клиенты и их контакты массажиста не касаются.
function staffEmails(data, specialistId, excludeUserId) {
  const own = (data.users || [])
    .filter((u) => u.email && u.id !== excludeUserId)
    .filter((u) => !u.specialistId || u.specialistId === specialistId)
    .map((u) => u.email)
  // Адреса из настроек портала; у мастера записи — своё письмо, второго не шлём.
  const master = (masterEmail(data, specialistId) || '').toLowerCase()
  const seen = new Set(own.map((e) => e.toLowerCase()))
  return own.concat((data.notifyEmails || []).filter((e) => e.toLowerCase() !== master && !seen.has(e.toLowerCase())))
}

function bookingContext(data, booking) {
  const svc = (data.services || []).find((s) => s.id === booking.serviceId)
  const sp = (data.specialists || []).find((s) => s.id === booking.specialistId)
  const settings = data.settings || {}
  return {
    brand: loc(data.brand && data.brand.name) || 'NEBA',
    address: loc(data.brand && data.brand.address),
    phone: settings.phone || '',
    whatsapp: settings.whatsapp || '',
    service: svc ? loc(svc.name) : '',
    master: sp ? specName(sp) : '',
    date: fmtDate(booking.date),
    time: `${booking.start}–${booking.end}`,
    price: svc && !booking.gift ? svc.price : null,
    gift: !!booking.gift,
    clientName: booking.clientName || '',
    clientPhone: booking.clientPhone || '',
  }
}

async function cancelUrl(env, booking) {
  if (!env.SESSION_SECRET || !env.CLIENT_BASE_URL) return null
  const token = await cancelToken(env.SESSION_SECRET, booking.id)
  const base = env.CLIENT_BASE_URL.replace(/\/+$/, '')
  return `${base}/#/cancel?id=${encodeURIComponent(booking.id)}&t=${encodeURIComponent(token)}`
}

async function reviewUrl(env, booking) {
  if (!env.SESSION_SECRET || !env.CLIENT_BASE_URL) return null
  const token = await reviewToken(env.SESSION_SECRET, booking.id)
  const base = env.CLIENT_BASE_URL.replace(/\/+$/, '')
  return `${base}/#/review?id=${encodeURIComponent(booking.id)}&t=${encodeURIComponent(token)}`
}

// --- Общий каркас письма ---

const DISCLAIMER = `This email was sent automatically, you do not need to respond to it.<br><br>
This e-mail message and any files transmitted with it are intended for use only by the addressee and are not subject to disclosure. Any unauthorized use, storage, copying, disclosure or distribution is prohibited. If you are not a prospective addressee and the message came to you in error, please inform the sender of this with a reply and delete all copies of the original message and attachments to it.`

function infoTable(ctx) {
  const rows = [
    ['Service', esc(ctx.service)],
    ['Specialist', esc(ctx.master)],
    ['When', `${esc(ctx.date)}, ${esc(ctx.time)}`],
  ]
  if (ctx.price != null) rows.push(['Price', `${ctx.price} ₾`])
  if (ctx.gift) rows.push(['Price', 'Gift massage — included in your membership'])
  return `<table role="presentation" style="font-size:14px;line-height:1.6;border-collapse:collapse">${rows
    .map((r) => `<tr><td style="padding:3px 14px 3px 0;color:#777">${r[0]}</td><td style="padding:3px 0"><b>${r[1]}</b></td></tr>`)
    .join('')}</table>`
}

function contactsBlock(ctx) {
  const items = []
  if (ctx.address) items.push(esc(ctx.address))
  if (ctx.phone) items.push(`Phone: <a href="tel:${esc(digits(ctx.phone))}" style="color:#3b3b3b">${esc(ctx.phone)}</a>`)
  if (ctx.whatsapp) items.push(`WhatsApp: <a href="https://wa.me/${digits(ctx.whatsapp)}" style="color:#3b3b3b">${esc(ctx.whatsapp)}</a>`)
  if (items.length === 0) return ''
  return `<p style="margin:18px 0 0;color:#555;font-size:13px;line-height:1.7">${items.join('<br>')}</p>`
}

function cancelButton(url) {
  if (!url) return ''
  return `<p style="margin:22px 0 4px"><a href="${esc(url)}" style="display:inline-block;background:#ffffff;border:1px solid #d0d0d0;color:#c0362c;text-decoration:none;padding:9px 18px;border-radius:8px;font-weight:400;font-size:14px">Cancel booking</a></p>`
}

function rateButton(url) {
  if (!url) return ''
  return `<p style="margin:22px 0 4px"><a href="${esc(url)}" style="display:inline-block;background:#3b3b3b;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:600;font-size:15px">Rate specialist</a></p>`
}

function layout(ctx, { title, intro, cancelUrl: cUrl, rateUrl: rUrl, showContacts, danger }) {
  return `<!doctype html><html><body style="margin:0;background:#f4f4f5;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1c1c1e">
  <table role="presentation" width="100%" style="max-width:540px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="background:#3b3b3b;color:#fff;padding:20px 24px;font-size:18px;font-weight:700">${esc(ctx.brand)}</td></tr>
    <tr><td style="padding:24px">
      <h1 style="margin:0 0 8px;font-size:20px${danger ? ';color:#c0362c' : ''}">${esc(title)}</h1>
      <p style="margin:0 0 16px;color:#555;line-height:1.5">${intro}</p>
      ${infoTable(ctx)}
      ${rateButton(rUrl)}
      ${cancelButton(cUrl)}
      ${showContacts ? contactsBlock(ctx) : ''}
    </td></tr>
    <tr><td style="padding:16px 24px;background:#fafafa;border-top:1px solid #eee;color:#9a9a9a;font-size:11px;line-height:1.6">${DISCLAIMER}</td></tr>
  </table></body></html>`
}

// --- Публичные хуки ---

/** Ручное приглашение клиента вернуться (EN или RU). Возвращает true при отправке. */
export async function sendClientInvite(env, data, { to, name, lang }) {
  if (!mailEnabled(env) || !to) return false
  const brand = loc(data.brand && data.brand.name) || 'NEBA'
  const bookUrl = (env.CLIENT_BASE_URL || '').replace(/\/+$/, '') || null
  const ru = lang === 'ru'
  const nm = name ? esc(name) : ''
  const t = ru
    ? {
        title: 'Давно вас не было!',
        intro: `${nm ? nm + ', скучаем' : 'Скучаем'} по вам в ${esc(brand)}! Прошло уже какое-то время с вашего последнего сеанса — приглашаем снова на массаж.`,
        cta: 'Записаться на массаж',
        subject: `Приглашаем вернуться — ${brand}`,
      }
    : {
        title: 'We miss you!',
        intro: `${nm ? 'Hello ' + nm + '! ' : ''}It has been a while since your last visit to ${esc(brand)}. Treat yourself — book your next massage whenever suits you.`,
        cta: 'Book a massage',
        subject: `We'd love to see you again — ${brand}`,
      }
  const button = bookUrl
    ? `<p style="margin:22px 0 4px"><a href="${esc(bookUrl)}" style="display:inline-block;background:#3b3b3b;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:15px">${t.cta}</a></p>`
    : ''
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1c1c1e">
  <table role="presentation" width="100%" style="max-width:540px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="background:#3b3b3b;color:#fff;padding:20px 24px;font-size:18px;font-weight:700">${esc(brand)}</td></tr>
    <tr><td style="padding:24px">
      <h1 style="margin:0 0 8px;font-size:20px">${esc(t.title)}</h1>
      <p style="margin:0 0 4px;color:#555;line-height:1.5">${t.intro}</p>
      ${button}
    </td></tr>
    <tr><td style="padding:16px 24px;background:#fafafa;border-top:1px solid #eee;color:#9a9a9a;font-size:11px;line-height:1.6">${DISCLAIMER}</td></tr>
  </table></body></html>`
  const res = await sendEmail(env, { to, subject: t.subject, html })
  return !!res
}

/** Восстановление пароля: письмо сотруднику с новым паролем (на русском).
 *  Возвращает true, если письмо действительно отправлено. */
export async function sendPasswordReset(env, data, user, newPassword) {
  if (!mailEnabled(env) || !user || !user.email) return false
  const brand = loc(data.brand && data.brand.name) || 'NEBA'
  const name = user.name ? esc(user.name) : ''
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1c1c1e">
  <table role="presentation" width="100%" style="max-width:540px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="background:#3b3b3b;color:#fff;padding:20px 24px;font-size:18px;font-weight:700">${esc(brand)} — админ-панель</td></tr>
    <tr><td style="padding:24px">
      <h1 style="margin:0 0 8px;font-size:20px">Восстановление пароля</h1>
      <p style="margin:0 0 16px;color:#555;line-height:1.5">${name ? name + ', в' : 'В'}ы запросили новый пароль для входа в админ-панель. Вот он:</p>
      <p style="margin:0 0 16px"><span style="display:inline-block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:22px;font-weight:700;letter-spacing:2px;background:#f2f2f4;border:1px solid #e3e3e6;border-radius:8px;padding:10px 16px">${esc(newPassword)}</span></p>
      <p style="margin:0 0 8px;color:#555;line-height:1.5">Логин: <b>${esc(user.username || '')}</b></p>
      <p style="margin:0;color:#777;font-size:13px;line-height:1.6">Старый пароль больше не действует. Если вы не запрашивали восстановление — просто проигнорируйте это письмо и сообщите администратору.</p>
    </td></tr>
    <tr><td style="padding:16px 24px;background:#fafafa;border-top:1px solid #eee;color:#9a9a9a;font-size:11px;line-height:1.6">${DISCLAIMER}</td></tr>
  </table></body></html>`
  const res = await sendEmail(env, { to: user.email, subject: `Новый пароль — ${brand}`, html })
  return !!res
}

/** При создании записи: письма клиенту, сотрудникам и мастеру. */
export async function notifyBookingCreated(env, data, booking) {
  if (!mailEnabled(env)) return
  const ctx = bookingContext(data, booking)
  const cUrl = await cancelUrl(env, booking)
  const jobs = []

  if (booking.clientEmail) {
    const html = layout(ctx, {
      title: 'Booking confirmed',
      intro: `Hello${ctx.clientName ? ', ' + esc(ctx.clientName) : ''}! Your booking is confirmed. See you soon.`,
      cancelUrl: cUrl,
      showContacts: true,
    })
    jobs.push(sendEmail(env, { to: booking.clientEmail, subject: `Booking confirmed — ${ctx.brand}`, html }))
  }
  const mUser = masterUser(data, booking.specialistId)
  const staff = staffEmails(data, booking.specialistId, mUser ? mUser.id : null)
  if (staff.length) {
    const html = layout(ctx, {
      title: 'New booking',
      intro: `New booking${ctx.clientName ? ` from ${esc(ctx.clientName)}` : ''}.${ctx.clientPhone ? ` Phone: ${esc(ctx.clientPhone)}.` : ''}`,
      showContacts: false,
    })
    jobs.push(sendEmail(env, { to: staff, subject: `New booking — ${ctx.brand}`, html }))
  }
  const master = masterEmail(data, booking.specialistId)
  if (master) {
    const html = layout(ctx, {
      title: 'New booking for you',
      intro: `You have a new booking${ctx.clientName ? `: ${esc(ctx.clientName)}` : ''}.${ctx.clientPhone ? ` Phone: ${esc(ctx.clientPhone)}.` : ''}`,
      showContacts: false,
    })
    jobs.push(sendEmail(env, { to: master, subject: `New booking for you — ${ctx.brand}`, html }))
  }
  await Promise.all(jobs)
}

/** При отмене записи: письма клиенту и мастеру. */
export async function notifyBookingCancelled(env, data, booking) {
  if (!mailEnabled(env)) return
  const ctx = bookingContext(data, booking)
  const jobs = []
  // клиент
  if (booking.clientEmail) {
    const html = layout(ctx, {
      title: 'Booking cancelled',
      intro: 'Your booking has been cancelled. If this was a mistake, please book again or contact us.',
      showContacts: true,
      danger: true,
    })
    jobs.push(sendEmail(env, { to: booking.clientEmail, subject: `Booking cancelled — ${ctx.brand}`, html }))
  }
  const mUser = masterUser(data, booking.specialistId)
  const staffIntro = `A booking was cancelled${ctx.clientName ? ` (client ${esc(ctx.clientName)})` : ''}.${
    ctx.clientPhone ? ` Phone: ${esc(ctx.clientPhone)}.` : ''
  }`
  // сотрудники (владелец + остальные с почтой), кроме мастера записи
  const staff = staffEmails(data, booking.specialistId, mUser ? mUser.id : null)
  if (staff.length) {
    const html = layout(ctx, { title: 'Booking cancelled', intro: staffIntro, showContacts: false, danger: true })
    jobs.push(sendEmail(env, { to: staff, subject: `Booking cancelled — ${ctx.brand}`, html }))
  }
  // мастер записи
  const master = masterEmail(data, booking.specialistId)
  if (master) {
    const html = layout(ctx, { title: 'Booking cancelled', intro: staffIntro, showContacts: false, danger: true })
    jobs.push(sendEmail(env, { to: master, subject: `Booking cancelled — ${ctx.brand}`, html }))
  }
  await Promise.all(jobs)
}

/** Перенос записи из портала: клиенту, сотрудникам и мастерам — прежнему и новому.
 *  was — { oldSpecialistId, oldDate, oldStart }. */
export async function notifyBookingMoved(env, data, booking, was) {
  if (!mailEnabled(env)) return
  const ctx = bookingContext(data, booking)
  const before = `${esc(fmtDate(was.oldDate))}, ${esc(was.oldStart)}`
  const who = `${ctx.clientName ? ` (client ${esc(ctx.clientName)})` : ''}`
  const jobs = []
  if (booking.clientEmail) {
    const html = layout(ctx, {
      title: 'Booking rescheduled',
      intro: `Hello${ctx.clientName ? ', ' + esc(ctx.clientName) : ''}! Your booking has been changed. It was: ${before}. The new details are below.`,
      cancelUrl: await cancelUrl(env, booking),
      showContacts: true,
    })
    jobs.push(sendEmail(env, { to: booking.clientEmail, subject: `Booking rescheduled — ${ctx.brand}`, html }))
  }
  const html = layout(ctx, {
    title: 'Booking rescheduled',
    intro: `A booking was changed${who}. It was: ${before}.${ctx.clientPhone ? ` Phone: ${esc(ctx.clientPhone)}.` : ''}`,
    showContacts: false,
  })
  const mUser = masterUser(data, booking.specialistId)
  const master = masterEmail(data, booking.specialistId)
  const to = [...staffEmails(data, booking.specialistId, mUser ? mUser.id : null)]
  if (to.length) jobs.push(sendEmail(env, { to, subject: `Booking rescheduled — ${ctx.brand}`, html }))
  if (master) jobs.push(sendEmail(env, { to: master, subject: `Booking rescheduled — ${ctx.brand}`, html }))
  if (was.oldSpecialistId && was.oldSpecialistId !== booking.specialistId) {
    const old = masterEmail(data, was.oldSpecialistId)
    if (old && old !== master) {
      const gone = layout(ctx, {
        title: 'Booking moved to another specialist',
        intro: `Your booking on ${before}${who} was moved to another specialist.`,
        showContacts: false,
        danger: true,
      })
      jobs.push(sendEmail(env, { to: old, subject: `Booking moved — ${ctx.brand}`, html: gone }))
    }
  }
  await Promise.all(jobs)
}

/** Просьба оценить специалиста (вызывается из cron через 10 минут после сеанса). */
export async function sendReviewRequest(env, data, booking) {
  if (!mailEnabled(env) || !booking.clientEmail) return
  const ctx = bookingContext(data, booking)
  const rUrl = await reviewUrl(env, booking)
  if (!rUrl) return // без ссылки письмо бессмысленно
  const html = layout(ctx, {
    title: 'How was your visit?',
    intro: `Hello${ctx.clientName ? ', ' + esc(ctx.clientName) : ''}! Thank you for your visit. We'd love to hear how it went — please take a moment to rate your specialist.`,
    rateUrl: rUrl,
    showContacts: true,
  })
  await sendEmail(env, { to: booking.clientEmail, subject: `Rate your visit — ${ctx.brand}`, html })
}

/** Напоминание клиенту (вызывается из cron). */
export async function sendReminder(env, data, booking) {
  if (!mailEnabled(env) || !booking.clientEmail) return
  const ctx = bookingContext(data, booking)
  const cUrl = await cancelUrl(env, booking)
  const html = layout(ctx, {
    title: 'See you in an hour',
    intro: `A reminder: today at ${esc(booking.start)} ${esc(ctx.master)} is waiting for you.`,
    cancelUrl: cUrl,
    showContacts: true,
  })
  await sendEmail(env, { to: booking.clientEmail, subject: `Reminder: your appointment in 1 hour — ${ctx.brand}`, html })
}

// --- Напоминания «за час» (cron) ---

function wallMs(date, start) {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, mi] = start.split(':').map(Number)
  return Date.UTC(y, mo - 1, d, h, mi)
}
function studioWallMs(nowMs, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Asia/Tbilisi',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(nowMs))
  const g = (t) => Number(parts.find((p) => p.type === t).value)
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'))
}

export function dueReminders(data, nowMs, leadMinutes, tz) {
  const nowWall = studioWallMs(nowMs, tz)
  const lead = (leadMinutes || 60) * 60_000
  return (data.bookings || []).filter((b) => {
    if (b.reminderSentAt || !b.clientEmail || b.status === 'cancelled') return false
    const startWall = wallMs(b.date, b.start)
    return nowWall >= startWall - lead && nowWall < startWall
  })
}

export async function runReminders(env, store, nowMs) {
  if (!mailEnabled(env)) return { sent: 0 }
  const lead = Number(env.REMINDER_LEAD_MINUTES) || 60
  const tz = env.STUDIO_TZ
  let due = []
  let saved = null
  await store.update((data) => {
    due = dueReminders(data, nowMs, lead, tz)
    if (due.length === 0) return null
    const ids = new Set(due.map((b) => b.id))
    for (const b of data.bookings) if (ids.has(b.id)) b.reminderSentAt = nowMs
    saved = data
    return data
  }, 'reminders: mark sent')
  for (const b of due) await sendReminder(env, saved, b)
  return { sent: due.length }
}

// --- Просьба оценить специалиста (cron, через N минут после конца сеанса) ---

// Верхняя граница окна: не рассылаем просьбы по давно прошедшим записям (защита
// от «бэкфилла» при первом деплое). Cron идёт каждые 10 минут — 12 часов с запасом.
const REVIEW_WINDOW_MS = 12 * 60 * 60_000

/** Записи, для которых пора попросить оценку: сеанс закончился delayMinutes назад. */
export function dueReviewRequests(data, nowMs, delayMinutes, tz) {
  const nowWall = studioWallMs(nowMs, tz)
  const delay = (delayMinutes || 10) * 60_000
  return (data.bookings || []).filter((b) => {
    if (b.reviewRequestSentAt || b.reviewSubmittedAt || !b.clientEmail || b.status === 'cancelled') return false
    if (!b.end) return false
    const endWall = wallMs(b.date, b.end)
    return nowWall >= endWall + delay && nowWall < endWall + delay + REVIEW_WINDOW_MS
  })
}

export async function runReviewRequests(env, store, nowMs) {
  if (!mailEnabled(env)) return { sent: 0 }
  const delay = Number(env.REVIEW_DELAY_MINUTES) || 10
  const tz = env.STUDIO_TZ
  let due = []
  let saved = null
  await store.update((data) => {
    due = dueReviewRequests(data, nowMs, delay, tz)
    if (due.length === 0) return null
    const ids = new Set(due.map((b) => b.id))
    for (const b of data.bookings) if (ids.has(b.id)) b.reviewRequestSentAt = nowMs
    saved = data
    return data
  }, 'review requests: mark sent')
  for (const b of due) await sendReviewRequest(env, saved, b)
  return { sent: due.length }
}
