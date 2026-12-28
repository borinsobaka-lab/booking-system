// Сохранение из старой админки. Браузер держит копию данных с момента входа, а
// расписание теперь правят и в портале: принять копию целиком — стереть чужие
// правки. Поэтому он присылает и base (что было при загрузке), а здесь к
// текущим данным применяется только разница.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** Поля, которые изменились от base к incoming, — поверх current. */
export function mergeFields(base, incoming, current) {
  const out = { ...current }
  for (const k of new Set([...Object.keys(base || {}), ...Object.keys(incoming || {})])) {
    if (same(base?.[k], incoming?.[k])) continue
    if (incoming[k] === undefined) delete out[k]
    else out[k] = incoming[k]
  }
  return out
}

/** Список с ключом: добавленные, изменённые и удалённые относительно base. */
export function mergeList(base, incoming, current, keyOf) {
  const before = new Map((base || []).map((x) => [keyOf(x), x]))
  const after = new Map(incoming.map((x) => [keyOf(x), x]))
  const now = new Map((current || []).map((x) => [keyOf(x), x]))
  for (const k of before.keys()) if (!after.has(k)) now.delete(k)
  for (const [k, x] of after) {
    const was = before.get(k)
    if (was && same(was, x)) continue
    if (now.has(k)) now.set(k, mergeFields(was || {}, x, now.get(k)))
    // Изменили то, что тем временем удалили в портале, — не воскрешаем.
    else if (!was) now.set(k, x)
  }
  // Порядок переставляли — берём новый; чужие добавления остаются в конце.
  const kept = (m) => [...m.keys()].filter((k) => before.has(k) && after.has(k))
  if (!same(kept(before), kept(after))) {
    const rank = [...after.keys()]
    const at = (k) => (rank.indexOf(k) < 0 ? rank.length : rank.indexOf(k))
    return [...now.entries()].sort((a, b) => at(a[0]) - at(b[0])).map((e) => e[1])
  }
  return [...now.values()]
}

const dayKey = (s) => `${s.specialistId}|${s.date}`
const idKey = (x) => x.id

/** incoming с применённой разницей; чего браузер не прислал — без изменений. */
export function mergeIncoming(base, incoming, current) {
  const out = {}
  for (const k of ['brand', 'settings'])
    if (isObj(incoming[k])) out[k] = mergeFields(base[k] || {}, incoming[k], current[k] || {})
  for (const k of ['services', 'specialists', 'reviews', 'users'])
    if (Array.isArray(incoming[k])) out[k] = mergeList(base[k], incoming[k], current[k], idKey)
  if (Array.isArray(incoming.schedules))
    out.schedules = mergeList(base.schedules, incoming.schedules, current.schedules, dayKey)
  return out
}
