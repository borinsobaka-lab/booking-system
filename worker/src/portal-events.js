// События портала: запись, отмена, перенос и приглашение, сделанные в разделе
// «Массаж», письма шлёт этот же Worker — шаблоны и отправитель одни. Портал
// зовёт POST /api/portal/flush сразу после действия, cron подбирает остальное.

import { notifyBookingCreated, notifyBookingCancelled, notifyBookingMoved, sendClientInvite } from './email.js'

export async function flushPortalEvents(env, store) {
  if (!store.takeEvents) return { done: 0 }
  const events = await store.takeEvents()
  if (!events.length) return { done: 0 }
  const { data } = await store.get()

  const notes = []
  const edits = new Set()
  for (const e of events) {
    const b = e.bookingId ? (data.bookings || []).find((x) => x.id === e.bookingId) : null
    try {
      const p = e.payload || {}
      // Создали и тут же отменили — письмо о подтверждении уже неправда.
      if (e.kind === 'created' && b && b.status !== 'cancelled') await notifyBookingCreated(env, data, b)
      if (e.kind === 'moved' && b && b.status !== 'cancelled') await notifyBookingMoved(env, data, b, p)
      if (e.kind === 'cancelled' && b) await notifyBookingCancelled(env, data, b)
      if (e.kind === 'invite') await sendClientInvite(env, data, { to: p.email, name: p.name, lang: p.lang })
    } catch (err) {
      console.error('portal event failed', e.id, err && err.message)
    }
    await store.eventsDone([e.id])
    if (e.kind === 'data') edits.add(e.note)
    else notes.push(e.note)
  }
  // Каждая запись, отмена и перенос — своё уведомление; прочие правки — одним.
  if (edits.size) notes.push([...edits].join('; '))
  store.later(
    (async () => {
      for (const note of notes) await store.notify(note)
    })(),
  )
  return { done: events.length }
}
