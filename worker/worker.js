// Точка входа Cloudflare Worker: строит хранилище из окружения и передаёт
// запрос в обработчики.

import { handle } from './src/api.js'
import { GitHubStore } from './src/store.js'
import { PortalStore } from './src/portal-store.js'
import { flushPortalEvents } from './src/portal-events.js'
import { runReminders, runReviewRequests } from './src/email.js'

// PORTAL_KEY задан — данные в базе портала Base40;
// не задан — как раньше, в data.json.
function makeStore(env, ctx) {
  const github = new GitHubStore(env)
  return env.PORTAL_KEY ? new PortalStore(env, github, ctx) : github
}

export default {
  async fetch(request, env, ctx) {
    const store = makeStore(env, ctx)
    return handle(request, env, {
      store,
      now: () => Date.now(),
      rnd: () => Math.random(),
    })
  },

  // Cron (см. [triggers] в wrangler.toml): напоминания «за час» до сеанса и
  // просьбы оценить специалиста через ~10 минут после сеанса.
  // Ничего не делает, пока не задан ни UNISENDER_GO_API_KEY, ни RESEND_API_KEY.
  async scheduled(event, env, ctx) {
    const store = makeStore(env, ctx)
    const now = Date.now()
    ctx.waitUntil(
      (async () => {
        await flushPortalEvents(env, store).catch((e) => console.error('portal events failed', e && e.message))
        await runReminders(env, store, now).catch((e) => console.error('reminders failed', e && e.message))
        await runReviewRequests(env, store, now).catch((e) => console.error('review requests failed', e && e.message))
      })(),
    )
  },
}
