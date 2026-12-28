// Клиент Cloudflare Worker API (remote-режим). Токен сессии сотрудника хранится
// в localStorage; персональные данные приходят только авторизованным.

import { apiBase } from './config'
import type { Booking, DB, Lang, Role } from './types'

const SESSION_KEY = 'booking-remote-session'

export interface RemoteUser {
  id: string
  name: string
  role: Role
  specialistId?: string
}

interface Session {
  token: string
  user: RemoteUser
}

export function getSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    return raw ? (JSON.parse(raw) as Session) : null
  } catch {
    return null
  }
}

function setSession(s: Session | null) {
  if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s))
  else localStorage.removeItem(SESSION_KEY)
}

async function api(path: string, opts: RequestInit = {}): Promise<any> {
  const res = await fetch(apiBase() + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
  const text = await res.text()
  const body = text ? JSON.parse(text) : null
  if (!res.ok) {
    const err = new Error(body?.error || `Ошибка сервера (${res.status})`) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return body
}

/** Истёкшая/недействительная сессия — сервер отвечает 401/403. */
export function isAuthError(e: unknown): boolean {
  const s = (e as { status?: number } | null)?.status
  return s === 401 || s === 403
}

function authHeaders(): Record<string, string> {
  const s = getSession()
  return s ? { Authorization: `Bearer ${s.token}` } : {}
}

export async function fetchPublic(): Promise<any> {
  return api('/api/public')
}

export interface BookingPayload {
  specialistId: string
  serviceId: string
  date: string
  start: string
  clientName: string
  clientPhone: string
  clientEmail?: string
  comment?: string
  consent: boolean
  lang?: Lang
}

export async function submitBooking(payload: BookingPayload): Promise<Booking> {
  const r = await api('/api/bookings', { method: 'POST', body: JSON.stringify(payload) })
  return r.booking as Booking
}

/** Админ создаёт запись вручную (нужна сессия). Триггерит письма на сервере. */
export async function createBookingAdmin(payload: {
  specialistId: string
  serviceId: string
  date: string
  start: string
  clientName?: string
  clientPhone?: string
  clientEmail?: string
}): Promise<Booking> {
  const r = await api('/api/bookings/create', { method: 'POST', headers: authHeaders(), body: JSON.stringify(payload) })
  return r.booking as Booking
}

/** Отмена записи (нужна сессия). Триггерит письма клиенту и мастеру. */
export async function cancelBookingRemote(id: string): Promise<void> {
  await api('/api/bookings/cancel', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ id }) })
}

/** Отметить/снять оплату сеанса массажисту (нужна сессия владельца). */
export async function setBookingPaid(id: string, paid: boolean): Promise<void> {
  await api('/api/bookings/pay', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ id, paid }) })
}

/** Отметить/снять «по абонементу» (нужна сессия владельца). */
export async function setBookingMembership(id: string, membership: boolean): Promise<void> {
  await api('/api/bookings/membership', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ id, membership }) })
}

/** Завести/изменить абонемент (нужна сессия владельца или администратора).
 *  Сервер сам пересчитает привязку записей и остаток визитов. */
export async function saveMembershipRemote(m: {
  id?: string
  clientName?: string
  clientPhone: string
  total: number
  note?: string
}): Promise<void> {
  await api('/api/memberships/save', { method: 'POST', headers: authHeaders(), body: JSON.stringify(m) })
}

/** Удалить абонемент (нужна сессия владельца или администратора). */
export async function deleteMembershipRemote(id: string): Promise<void> {
  await api('/api/memberships/delete', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ id }) })
}

export interface InviteResult {
  ok: boolean
  cooldown?: boolean
  lastAt?: number
  count?: number
}

/** Отправить клиенту приглашение вернуться (EN/RU). Нужна сессия владельца. */
export async function sendClientInvite(email: string, lang: 'en' | 'ru', name?: string): Promise<InviteResult> {
  return api('/api/clients/invite', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ email, lang, name }),
  })
}

export interface BookingLookup {
  booking: { id: string; date: string; start: string; end: string } | null
  brand: string
  address: string
  phone: string
  whatsapp: string
  service: string
  master: string
}

/** Открыть запись по ссылке из письма (id + токен вместо сессии). */
export async function lookupBooking(id: string, token: string): Promise<BookingLookup> {
  const qs = `?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`
  return api('/api/bookings/lookup' + qs)
}

/** Клиент сам отменяет запись по токену. */
export async function cancelBookingPublic(id: string, token: string): Promise<void> {
  await api('/api/bookings/cancel-public', { method: 'POST', body: JSON.stringify({ id, token }) })
}

export interface ReviewLookup {
  booking: { id: string; date: string; start: string; end: string } | null
  already: boolean
  brand: string
  specialistId: string
  specialistAvatar: string | null
  service: string
  master: string
  clientName: string
}

/** Открыть страницу оценки специалиста по ссылке из письма (id + токен). */
export async function lookupReview(id: string, token: string): Promise<ReviewLookup> {
  const qs = `?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`
  return api('/api/bookings/review-lookup' + qs)
}

/** Клиент оставляет оценку специалиста по токену из письма. */
export async function submitReview(
  id: string,
  token: string,
  rating: number,
  text: string,
  authorName: string,
): Promise<{ ok: boolean; already?: boolean }> {
  return api('/api/reviews/submit', {
    method: 'POST',
    body: JSON.stringify({ id, token, rating, text, authorName }),
  })
}

export async function login(username: string, password: string): Promise<RemoteUser> {
  const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) })
  setSession({ token: r.token, user: r.user })
  return r.user
}

export function logout() {
  setSession(null)
}

/** Запрос восстановления пароля: сервер шлёт новый пароль на почту сотрудника.
 *  Ответ всегда «ок» (не раскрываем, существует ли логин). */
export async function requestPasswordReset(username: string): Promise<void> {
  await api('/api/auth/reset', { method: 'POST', body: JSON.stringify({ username }) })
}

export async function fetchAdminData(): Promise<DB> {
  const r = await api('/api/data', { headers: authHeaders() })
  return r.data as DB
}

/** Что сохраняет админка: записи, абонементы и приглашения — свои запросы. */
const SAVED = ['brand', 'settings', 'services', 'specialists', 'schedules', 'reviews', 'users'] as const

/** base — данные, от которых правили: сервер применит только разницу и не
 *  затрёт то, что тем временем изменили в портале. Нетронутое не шлём. */
export async function saveAdminData(data: DB, base: DB): Promise<void> {
  const next: Record<string, unknown> = {}
  const was: Record<string, unknown> = {}
  for (const k of SAVED) {
    if (JSON.stringify(data[k]) === JSON.stringify(base[k])) continue
    next[k] = data[k]
    was[k] = base[k]
  }
  if (Object.keys(next).length === 0) return
  await api('/api/data', { method: 'PUT', headers: authHeaders(), body: JSON.stringify({ data: next, base: was }) })
}

/** Публичные данные → форма DB для локальных расчётов доступности на витрине. */
export function publicToDB(pub: any): DB {
  return {
    version: 1,
    users: [],
    brand: pub.brand,
    settings: pub.settings ?? { minLeadMinutes: 0 },
    services: pub.services ?? [],
    specialists: (pub.specialists ?? []).map((s: any) => ({ ...s, createdAt: s.createdAt ?? 0 })),
    schedules: pub.schedules ?? [],
    // «Занятость» без персональных данных — достаточно для расчёта свободных слотов.
    bookings: (pub.busy ?? []).map((b: any, i: number) => ({
      id: `busy_${i}`,
      specialistId: b.specialistId,
      serviceId: '',
      date: b.date,
      start: b.start,
      end: b.end,
      status: 'confirmed' as const,
      createdAt: 0,
    })),
    reviews: (pub.reviews ?? []).map((r: any) => ({ ...r, avatar: r.avatar ?? null, createdAt: 0 })),
    clientInvites: [],
    // Абонементы — внутренние данные салона, на витрину не уходят.
    memberships: [],
  }
}
