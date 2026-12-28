// Подключение хранилища в remote-режиме: что грузим и куда сохраняем в
// зависимости от контекста (витрина клиента vs админка).

import { isRemote } from './config'
import { getState, hydrate, setPersister } from './db'
import * as remote from './remote'
import { canEditSchedule } from './roles'
import type { DB } from './types'

let saveTimer: ReturnType<typeof setTimeout> | undefined

/** Витрина клиента: только публичные данные, ничего не сохраняем на сервер. */
export async function enterClient(): Promise<void> {
  if (!isRemote()) return
  setPersister(null)
  const pub = await remote.fetchPublic()
  hydrate(remote.publicToDB(pub))
}

/** Админка: полные данные. Сохранять на сервер могут владелец (всё) и
 *  администратор (сервер примет от него только расписание); сотрудники
 *  работают в режиме просмотра (persister не ставим). */
export async function enterAdmin(): Promise<void> {
  if (!isRemote()) return
  const data = await remote.fetchAdminData()
  hydrate(data)
  let base = structuredClone(getState())
  const role = remote.getSession()?.user.role
  if (!role || !canEditSchedule(role)) {
    setPersister(null)
    return
  }
  setPersister((db: DB) => {
    clearTimeout(saveTimer)
    const snapshot = structuredClone(db)
    saveTimer = setTimeout(() => {
      void remote.saveAdminData(snapshot, base).then(() => (base = snapshot)).catch((e) => console.error('Не удалось сохранить:', e))
    }, 700)
  })
}

/** Сбросить сохранение (выход). */
export function stopPersisting(): void {
  if (isRemote()) setPersister(null)
}
