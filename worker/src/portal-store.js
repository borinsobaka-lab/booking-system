// Хранилище в базе портала Base40 (Supabase): таблицы massage_*, доступ — RPC
// massage_sync_* по ключу PORTAL_KEY. Интерфейс тот же, что у GitHubStore.
//
// Источник правды — база: туда же пишет раздел «Массаж» портала, поэтому
// расписание и записи всегда одни. Данных в приватном репозитории больше нет:
// после переноса data.json — пометка «данные в портале» (прежнее содержимое — в
// истории git). Коммит с прежней подписью на каждую запись остаётся: на них
// держатся уведомления в Telegram.
//
// База недоступна — ошибка. Молча вернуться к файлу нельзя: клиент занял бы
// время, которого портал не видит.

import { emptyData, utf8ToBase64 } from './logic.js'

const MOVED = 'База портала Base40 (раздел «Массаж»)'

export class PortalStore {
  /** @param {{waitUntil?: (p: Promise<unknown>) => void}} [ctx] */
  constructor(env, github, ctx) {
    this.url = String(env.PORTAL_URL || '').replace(/\/+$/, '')
    this.anon = env.PORTAL_ANON_KEY
    this.key = env.PORTAL_KEY
    this.github = github
    this.ctx = ctx
  }

  async rpc(name, args = {}) {
    let res
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 300 * i))
      res = await fetch(`${this.url}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: this.anon, Authorization: `Bearer ${this.anon}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_key: this.key, ...args }),
      })
      // Повторяем только отказ шлюза: запрос до базы не дошёл.
      if (res.status !== 502 && res.status !== 503) break
    }
    if (!res.ok) throw new Error(`portal ${name} ${res.status}: ${(await res.text()).slice(0, 300)}`)
    return res.status === 204 ? null : res.json()
  }

  /** sha здесь — версия данных в базе. */
  async get() {
    let r = await this.rpc('massage_sync_get')
    if (!r.ready) {
      // Первое обращение с ключом: переносим data.json в базу. База делает это
      // один раз, повторный вызов ничего не меняет.
      const { data, sha } = await this.github.get()
      if (!sha) throw new Error('portal: нет data.json для переноса')
      await this.rpc('massage_sync_import', { p_doc: data })
      r = await this.rpc('massage_sync_get')
      this.later(this.notify('Данные массажа перенесены в базу портала Base40'))
    }
    return { data: { ...emptyData(), ...r.data }, sha: r.version }
  }

  async put(data, version, message) {
    const r = await this.rpc('massage_sync_put', { p_version: version, p_doc: data })
    if (r.conflict) {
      const err = new Error('conflict')
      err.conflict = true
      throw err
    }
    this.later(this.notify(message))
    return { sha: r.version }
  }

  /** Прочитать → изменить → записать с повтором при конфликте. */
  async update(mutator, message, attempts = 6) {
    let lastErr
    for (let i = 0; i < attempts; i++) {
      const { data, sha } = await this.get()
      const next = mutator(data)
      if (next === null) return { data, sha, skipped: true }
      try {
        const r = await this.put(next, sha, typeof message === 'function' ? message(next) : message)
        return { data: next, sha: r.sha }
      } catch (e) {
        if (!e || !e.conflict) throw e
        lastErr = e
      }
    }
    throw lastErr || new Error('update failed')
  }

  /** Уведомление не задерживает ответ клиенту. */
  later(promise) {
    if (this.ctx && this.ctx.waitUntil) this.ctx.waitUntil(promise)
    return promise
  }

  /**
   * Коммит-уведомление: в файле — только пометка и время, без данных. Ошибка не
   * ломает запись: данные уже в базе.
   */
  async notify(message) {
    for (let i = 0; i < 5; i++) {
      try {
        const { raw, sha } = await this.github.read()
        // Файл ещё с данными: только что перенесли, и в этот момент на сайте
        // могли записаться. Чего нет в базе — добавляем, прежде чем заменить.
        if (raw && !raw.movedTo) await this.rpc('massage_sync_missing', { p_bookings: raw.bookings || [] })
        const mark = { movedTo: MOVED, updatedAt: new Date().toISOString() }
        await this.github.putContent(utf8ToBase64(JSON.stringify(mark, null, 2)), sha, message)
        return true
      } catch (e) {
        if (e && e.conflict) continue
        console.error('notify failed', e && e.message)
        return false
      }
    }
    console.error('notify failed: conflict')
    return false
  }

  takeEvents() {
    return this.rpc('massage_sync_events')
  }

  eventsDone(ids) {
    return this.rpc('massage_sync_events_done', { p_ids: ids })
  }
}
