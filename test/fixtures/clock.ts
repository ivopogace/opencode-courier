import type { Clock } from "../../src/person/presence.js"

export function fakeClock(start = 1_000_000) {
  let now = start
  let timers: { readonly at: number; readonly run: () => void }[] = []
  const clock: Clock = {
    after: (ms, run) => {
      const timer = { at: now + ms, run }
      timers.push(timer)
      return () => {
        timers = timers.filter((one) => one !== timer)
      }
    },
  }
  const advance = (ms: number) => {
    const until = now + ms
    for (;;) {
      const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      timers = timers.filter((timer) => timer !== next)
      now = Math.max(now, next.at)
      next.run()
    }
    now = until
  }
  return { clock, now: () => now, advance, waiting: () => timers.length }
}

export type FakeClock = ReturnType<typeof fakeClock>
