import { syncModels, DEFAULTS } from './sync.js'

export const name = 'tencent-model-sync'

export function apply(ctx) {
  let running = false
  let interval

  const run = async (trigger) => {
    if (running) {
      ctx.logger?.warn?.(`tencent-model-sync: previous run still in progress, skipping ${trigger}`)
      return
    }
    running = true
    try {
      const r = await syncModels({ logger: ctx.logger })
      if (r.ok) ctx.logger?.info?.(`tencent-model-sync: ${trigger} ok changed=${r.changed} models=${r.modelCount}`)
      else ctx.logger?.warn?.(`tencent-model-sync: ${trigger} failed: ${r.error}`)
    } catch (error) {
      ctx.logger?.warn?.(`tencent-model-sync: ${trigger} crashed: ${error?.message ?? error}`)
    } finally {
      running = false
    }
  }

  ctx.effect(() => {
    const first = setTimeout(() => {
      void run('startup')
      interval = setInterval(() => { void run('interval') }, DEFAULTS.intervalMs)
    }, DEFAULTS.initialDelayMs)
    return () => {
      clearTimeout(first)
      if (interval) clearInterval(interval)
    }
  }, 'tencent-model-sync')
}
