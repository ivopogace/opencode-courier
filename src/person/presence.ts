import { addBounded, SEEN_MAX, setBounded } from "../platform/bounded.js"
import { sharedState } from "../platform/hub.js"

export const UNATTENDED_MS = 600_000

export interface Clock {
  readonly after: (ms: number, run: () => void) => () => void
}

const realClock: Clock = {
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

export interface Presence {
  readonly seen: Map<string, number>
  readonly watches: Map<string, () => void>
  readonly refused: Set<string>
  readonly clock: Clock
}

export const createPresence = (
  clock: Clock = realClock,
  seen: Map<string, number> = sharedState("terminals", () => new Map<string, number>()),
): Presence => ({ seen, watches: new Map(), refused: new Set(), clock })

export function terminalSeen(presence: Presence, top: string, at: number) {
  setBounded(presence.seen, top, Math.max(at, presence.seen.get(top) ?? 0), SEEN_MAX)
}

export interface Watched {
  readonly id: string
  readonly top: string
  readonly since: number
}

export function watchUnattended(presence: Presence, now: () => number, ask: Watched, refuse: () => void) {
  const watching = presence.watches.get(ask.id)
  if (watching) return watching
  let cancel = () => {}
  let stopped = false
  const stop = () => {
    stopped = true
    cancel()
    if (presence.watches.get(ask.id) === stop) presence.watches.delete(ask.id)
  }
  const check = () => {
    if (stopped) return
    const left = Math.max(ask.since, presence.seen.get(ask.top) ?? 0) + UNATTENDED_MS - now()
    if (left > 0) {
      cancel = presence.clock.after(left, check)
      return
    }
    stop()
    refuse()
  }
  presence.watches.set(ask.id, stop)
  check()
  return stop
}

export const stopWatching = (presence: Presence, id: string) => presence.watches.get(id)?.()

export const refusedUnattended = (presence: Presence, id: string) => addBounded(presence.refused, id, SEEN_MAX)
