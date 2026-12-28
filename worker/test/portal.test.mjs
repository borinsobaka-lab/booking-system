// Хранилище в базе портала, письма о записях из портала и сохранение старой
// админки разницей. База и GitHub — заглушки fetch.

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { PortalStore } from '../src/portal-store.js'
import { GitHubStore } from '../src/store.js'
import { flushPortalEvents } from '../src/portal-events.js'
import { mergeIncoming } from '../src/merge.js'
import { handle } from '../src/api.js'
import { emptyData, utf8ToBase64, base64ToUtf8 } from '../src/logic.js'

const env = {
  PORTAL_URL: 'https://db.test',
  PORTAL_ANON_KEY: 'anon',
  PORTAL_KEY: 'mk_secret',
  DATA_REPO: 'o/r',
  DATA_TOKEN: 't',
  RESEND_API_KEY: 're',
  SESSION_SECRET: 's',
  CLIENT_BASE_URL: 'https://site.test',
}

const file = () => ({
  ...emptyData(),
  users: [{ id: 'o', role: 'owner', email: 'owner@x.io' }],
  services: [{ id: 'svc', name: { en: 'Massage' }, durationMin: 60, price: 79 }],
  specialists: [{ id: 'sp1', firstName: { en: 'Anna' }, serviceIds: ['svc'], email: 'anna@x.io' }],
  bookings: [{ id: 'b0', specialistId: 'sp1', serviceId: 'svc', date: '2027-01-10', start: '10:00', end: '11:00', status: 'confirmed' }],
})

let realFetch, db, gh, mails, calls
beforeEach(() => {
  realFetch = globalThis.fetch
  db = { ready: false, version: 1, data: null, events: [], missing: [], down: false }
  gh = { sha: 'sha0', content: utf8ToBase64(JSON.stringify(file())), commits: [] }
  mails = []
  calls = []
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    const body = opts.body ? JSON.parse(opts.body) : null
    const ok = (v) => new Response(JSON.stringify(v), { status: 200 })
    if (u.startsWith('https://db.test')) {
      const name = u.split('/rpc/')[1]
      calls.push(name)
      if (db.down) return new Response('no', { status: 500 })
      if (body.p_key !== 'mk_secret') return new Response('{"message":"bad key"}', { status: 401 })
      if (name === 'massage_sync_get') return ok(db.ready ? { ready: true, version: db.version, data: db.data } : { ready: false })
      if (name === 'massage_sync_import') {
        if (!db.ready) Object.assign(db, { ready: true, data: body.p_doc })
        return ok({ ok: true })
      }
      if (name === 'massage_sync_put') {
        if (body.p_version !== db.version) return ok({ conflict: true })
        db.data = body.p_doc
        db.version++
        return ok({ ok: true, version: db.version })
      }
      if (name === 'massage_sync_missing') {
        for (const b of body.p_bookings) if (!db.data.bookings.some((x) => x.id === b.id)) db.data.bookings.push(b)
        return ok(1)
      }
      if (name === 'massage_sync_events') return ok(db.events.splice(0))
      if (name === 'massage_sync_events_done') return new Response(null, { status: 204 })
      throw new Error('unexpected rpc ' + name)
    }
    if (u.startsWith('https://api.github.com')) {
      if (opts.method !== 'PUT') return ok({ sha: gh.sha, content: gh.content })
      if (body.sha !== gh.sha) return new Response('{}', { status: 409 })
      gh.sha = 'sha' + (gh.commits.length + 1)
      gh.content = body.content
      gh.commits.push(body.message)
      return ok({ content: { sha: gh.sha } })
    }
    mails.push(body)
    return ok({ id: 'm' })
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const make = () => {
  const pending = []
  const store = new PortalStore(env, new GitHubStore(env), { waitUntil: (p) => pending.push(p) })
  return { store, settle: () => Promise.all(pending) }
}

test('первое обращение переносит data.json, дальше данные из базы', async () => {
  const { store, settle } = make()
  const { data, sha } = await store.get()
  assert.equal(data.bookings[0].id, 'b0')
  assert.equal(sha, 1)
  await settle()
  await store.get()
  assert.equal(calls.filter((c) => c === 'massage_sync_import').length, 1)
})

const MOVED = 'Данные массажа перенесены в базу портала Base40'

test('после переноса в файле только пометка, а коммиты-уведомления остаются', async () => {
  const { store, settle } = make()
  await store.get()
  await settle()
  await store.update((d) => {
    d.bookings.push({ id: 'b1' })
    return d
  }, 'Новая запись: Нино')
  await settle()
  assert.equal(db.data.bookings.length, 2)
  assert.deepEqual(gh.commits, [MOVED, 'Новая запись: Нино'])
  assert.deepEqual(Object.keys(JSON.parse(base64ToUtf8(gh.content))), ['movedTo', 'updatedAt'])
  // Секрет убрали — ошибка, а не запись в пустой файл.
  await assert.rejects(() => new GitHubStore(env).update((d) => d, 'x'), /PORTAL_KEY/)
})

test('портал записал в тот же момент — изменение применяется к свежим данным', async () => {
  const { store, settle } = make()
  await store.get()
  let runs = 0
  await store.update((d) => {
    if (runs++ === 0) {
      db.version++
      db.data = { ...db.data, bookings: [...db.data.bookings, { id: 'portal' }] }
    }
    d.bookings.push({ id: 'site' })
    return d
  }, 'x')
  await settle()
  assert.equal(runs, 2)
  assert.deepEqual(db.data.bookings.map((b) => b.id), ['b0', 'portal', 'site'])
})

test('записались на сайте в момент переноса — запись не теряется', async () => {
  const f = globalThis.fetch
  globalThis.fetch = async (u, o) => {
    const r = await f(u, o)
    if (String(u).endsWith('massage_sync_import')) {
      const d = file()
      d.bookings.push({ id: 'late' })
      gh.sha = 'foreign'
      gh.content = utf8ToBase64(JSON.stringify(d))
    }
    return r
  }
  const { store, settle } = make()
  await store.get()
  await settle()
  assert.deepEqual(db.data.bookings.map((b) => b.id), ['b0', 'late'])
  assert.deepEqual(gh.commits, [MOVED])
})

test('база недоступна — ошибка, а не запись в файл', async () => {
  const { store, settle } = make()
  await store.get()
  await settle()
  db.down = true
  await assert.rejects(() => store.update((d) => d, 'x'))
  assert.deepEqual(gh.commits, [MOVED])
})

test('GitHub недоступен — запись всё равно сохранена', async () => {
  const { store, settle } = make()
  await store.get()
  const f = globalThis.fetch
  globalThis.fetch = async (u, o) => (String(u).startsWith('https://api.github.com') ? new Response('x', { status: 401 }) : f(u, o))
  await store.update((d) => {
    d.bookings.push({ id: 'b1' })
    return d
  }, 'x')
  await settle()
  assert.equal(db.data.bookings.length, 2)
})

test('data.json больше 1 МБ читается, а нечитаемый — ошибка, не пустые данные', async () => {
  const gs = new GitHubStore(env)
  globalThis.fetch = async (u) =>
    String(u).includes('/git/blobs/')
      ? new Response(JSON.stringify(file()))
      : new Response(JSON.stringify({ sha: 'big', content: '', encoding: 'none' }))
  assert.equal((await gs.get()).data.bookings.length, 1)
  globalThis.fetch = async () => new Response(JSON.stringify({ sha: 'x', content: utf8ToBase64('{broken') }))
  await assert.rejects(() => gs.get())
})

test('события портала: письма клиенту, мастеру и на адреса из настроек, по коммиту на событие', async () => {
  const { store, settle } = make()
  await store.get()
  await settle()
  db.data.notifyEmails = ['desk@x.io', 'ANNA@x.io', 'owner@x.io']
  Object.assign(db.data.bookings[0], { clientEmail: 'c@x.io', clientName: 'Нино', gift: true })
  db.events = [
    { id: 1, kind: 'created', bookingId: 'b0', payload: {}, note: 'Новая запись (из портала): Нино' },
    { id: 2, kind: 'moved', bookingId: 'b0', payload: { oldSpecialistId: 'sp1', oldDate: '2027-01-09', oldStart: '12:00' }, note: 'Перенос' },
    { id: 3, kind: 'data', bookingId: null, payload: {}, note: 'Настройки' },
    { id: 4, kind: 'invite', bookingId: null, payload: { email: 'old@x.io', name: 'Кето', lang: 'ru' }, note: 'Приглашение' },
  ]
  const r = await flushPortalEvents(env, store)
  await settle()
  assert.equal(r.done, 4)
  const created = mails.filter((m) => /confirmed|New booking/.test(m.subject))
  assert.deepEqual(created.flatMap((m) => m.to).sort(), ['anna@x.io', 'c@x.io', 'desk@x.io', 'owner@x.io'])
  assert.match(created[0].html, /Gift massage/)
  assert.doesNotMatch(created[0].html, /79 ₾/)
  assert.match(mails.find((m) => m.subject.startsWith('Booking rescheduled')).html, /12:00/)
  assert.ok(mails.some((m) => m.to[0] === 'old@x.io'))
  assert.deepEqual(gh.commits, [MOVED, 'Новая запись (из портала): Нино', 'Перенос', 'Приглашение', 'Настройки'])
})

test('отменённая до отправки запись: письма о подтверждении нет', async () => {
  const { store } = make()
  await store.get()
  Object.assign(db.data.bookings[0], { clientEmail: 'c@x.io', status: 'cancelled' })
  db.events = [
    { id: 1, kind: 'created', bookingId: 'b0', payload: {}, note: 'a' },
    { id: 2, kind: 'cancelled', bookingId: 'b0', payload: {}, note: 'b' },
  ]
  await flushPortalEvents(env, store)
  assert.ok(mails.length > 0 && mails.every((m) => /cancelled/i.test(m.subject)))
})

test('старая админка: применяется только разница, правки портала целы', () => {
  const day = (sp, date, start) => ({ specialistId: sp, date, windows: [{ start, end: '20:00' }], breaks: [] })
  const base = {
    services: [{ id: 'a', price: 79, name: 'A' }, { id: 'b', price: 50 }, { id: 'c', price: 10 }],
    schedules: [day('s', '2027-01-01', '10:00'), day('s', '2027-01-02', '10:00')],
    settings: { rooms: 1, minLeadMinutes: 0 },
  }
  const current = {
    services: [{ id: 'a', price: 90, name: 'A' }, { id: 'b', price: 50 }, { id: 'c', price: 10 }, { id: 'portal', price: 1 }],
    schedules: [day('s', '2027-01-01', '12:00'), day('s', '2027-01-02', '10:00'), day('s', '2027-01-03', '09:00')],
    settings: { rooms: 2, minLeadMinutes: 0 },
  }
  const incoming = {
    services: [{ id: 'b', price: 50 }, { id: 'a', price: 79, name: 'A2' }],
    schedules: [day('s', '2027-01-01', '10:00'), day('s', '2027-01-02', '15:00'), day('s', '2027-01-04', '11:00')],
    settings: { rooms: 1, minLeadMinutes: 60 },
  }
  const r = mergeIncoming(base, incoming, current)
  assert.deepEqual(r.services, [{ id: 'b', price: 50 }, { id: 'a', price: 90, name: 'A2' }, { id: 'portal', price: 1 }])
  assert.deepEqual(r.schedules.map((d) => `${d.date} ${d.windows[0].start}`), [
    '2027-01-01 12:00', '2027-01-02 15:00', '2027-01-03 09:00', '2027-01-04 11:00',
  ])
  assert.deepEqual(r.settings, { rooms: 2, minLeadMinutes: 60 })
  assert.equal('users' in r, false)
})

test('двое на одно время разом: записан один, второй получает отказ и письма не идут', async () => {
  const { store } = make()
  await store.get()
  db.data.schedules = [{ specialistId: 'sp1', date: '2027-01-11', windows: [{ start: '10:00', end: '18:00' }], breaks: [] }]
  const go = (name) =>
    handle(
      new Request('https://w/api/bookings', {
        method: 'POST',
        body: JSON.stringify({ specialistId: 'sp1', serviceId: 'svc', date: '2027-01-11', start: '10:00', clientName: name, clientPhone: '599000111', clientEmail: `${name}@x.io`, consent: true }),
      }),
      env,
      { store, now: () => Date.UTC(2027, 0, 1), rnd: () => 0.5 },
    )
  const r = await Promise.all([go('a'), go('b')])
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409])
  assert.equal(db.data.bookings.length, 2)
  assert.equal(mails.filter((m) => /confirmed/.test(m.subject)).length, 1)
})
