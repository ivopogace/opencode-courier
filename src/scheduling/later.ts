import type { Plugin } from "@opencode/plugin"
import { envelope } from "../kernel/protocol.js"
import { isSessionNotFound, num } from "../platform/json.js"
import { scanAll, type Storage } from "../platform/storage.js"
import { ownTimer, type DueTimer } from "./timer.js"

type Context = Plugin.Context

const PREFIX = "later/"
const FAILED_PREFIX = "later-failed/"
export const DELIVERY_TRIES = 5
const LATEST = 8.64e15
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/

export interface LaterEntry {
  readonly id: string
  readonly sessionID: string
  readonly from: string
  readonly message: string
  readonly fireAt: number
  readonly createdAt: number
}

export interface LaterPorts {
  readonly storage: Storage
  readonly session: Pick<Context["session"], "synthetic" | "get" | "context">
  readonly now: () => number
  readonly newID: () => string
  readonly log: (message: string) => void
  readonly timer?: DueTimer
}

const timerOf = (ports: Pick<LaterPorts, "timer">) => ports.timer ?? ownTimer

export interface LaterInput {
  readonly message: string
  readonly delayMinutes?: number | string
  readonly at?: string
  readonly sessionID?: string
}

function minutesOf(given: number | string) {
  if (typeof given !== "string") return given
  const trimmed = given.trim()
  return DECIMAL.test(trimmed) ? Number(trimmed) : Number.NaN
}

function fireTime(now: number, input: LaterInput) {
  if ((input.delayMinutes === undefined) === (input.at === undefined))
    throw new Error("Give exactly one of delayMinutes or at.")
  if (input.delayMinutes !== undefined) {
    const given = input.delayMinutes
    const minutes = minutesOf(given)
    if (!Number.isFinite(minutes) || minutes < 0) throw new Error("delayMinutes must be a number of minutes, zero or more.")
    const fireAt = now + Math.round(minutes * 60_000)
    if (fireAt > LATEST) throw new Error(`delayMinutes is too far away: ${given}`)
    return fireAt
  }
  const at = Date.parse(input.at!)
  if (Number.isNaN(at)) throw new Error(`at is not a date: ${input.at}`)
  if (at < now) throw new Error(`at is in the past: ${input.at}`)
  return at
}

export async function schedule(ports: LaterPorts, from: string, input: LaterInput): Promise<LaterEntry> {
  const now = ports.now()
  const entry: LaterEntry = {
    id: ports.newID(),
    sessionID: input.sessionID ?? from,
    from,
    message: input.message,
    fireAt: fireTime(now, input),
    createdAt: now,
  }
  await ports.storage.set(PREFIX + entry.id, { ...entry })
  timerOf(ports).arm(entry, ports)
  return entry
}

export async function cancel(ports: LaterPorts, id: string) {
  const found = (await ports.storage.get(PREFIX + id)) !== undefined
  if (found) await ports.storage.remove(PREFIX + id)
  await ports.storage.remove(FAILED_PREFIX + id)
  timerOf(ports).disarm(id)
  return found
}

function pending(ports: Pick<LaterPorts, "storage">) {
  return scanAll<LaterEntry>(ports.storage, PREFIX)
}

export async function scheduledFor(storage: Pick<Storage, "scan">, sessionID: string) {
  return (await pending({ storage: storage as Storage })).filter((entry) => entry.sessionID === sessionID)
}

export async function cancelScheduled(ports: LaterPorts, sessionID: string) {
  const scheduled = await scheduledFor(ports.storage, sessionID)
  const dropped = await Promise.all(scheduled.map(async (later) => ((await cancel(ports, later.id)) ? later.id : undefined)))
  return dropped.filter((id) => id !== undefined)
}

export async function isScheduled(ports: { readonly storage: Pick<Storage, "scan"> }, sessionID: string) {
  return (await scheduledFor(ports.storage, sessionID)).length > 0
}

export async function deliverDue(ports: LaterPorts, claimed: Set<string>) {
  const now = ports.now()
  const timer = timerOf(ports)
  const entries = await pending(ports)
  for (const entry of entries) if (entry.fireAt > now) timer.arm(entry, ports)
  for (const due of entries.filter((entry) => entry.fireAt <= now)) {
    if (claimed.has(due.id)) continue
    claimed.add(due.id)
    try {
      if ((await ports.storage.get(PREFIX + due.id)) === undefined) continue
      const done = await ports.session
        .synthetic({
          sessionID: due.sessionID,
          text: envelope(due.from, due.message, { scheduled: new Date(due.createdAt).toISOString() }),
          description: `Scheduled message from ${due.from}`,
          metadata: { source: "courier", from: due.from, scheduled: due.id, scheduledAt: due.createdAt },
          delivery: "queue",
        })
        .then(
          () => true,
          (error: unknown) => failed(ports, due, error),
        )
      if (done) await forget(ports, due.id)
    } finally {
      claimed.delete(due.id)
      timer.disarm(due.id)
    }
  }
}

async function forget(ports: Pick<LaterPorts, "storage">, id: string) {
  await ports.storage.remove(PREFIX + id)
  await ports.storage.remove(FAILED_PREFIX + id)
}

async function failed(ports: LaterPorts, due: LaterEntry, error: unknown) {
  const tries = (num(await ports.storage.get(FAILED_PREFIX + due.id).catch(() => undefined)) ?? 0) + 1
  if ((await ports.storage.get(PREFIX + due.id).catch(() => due)) === undefined) return true
  if (isSessionNotFound(error) || tries >= DELIVERY_TRIES) {
    ports.log(`courier_later ${due.id} to ${due.sessionID} not delivered, dropped: ${String(error)}`)
    return true
  }
  ports.log(`courier_later ${due.id} to ${due.sessionID} not delivered, tried again at the next tick (${tries} of ${DELIVERY_TRIES}): ${String(error)}`)
  await ports.storage.set(FAILED_PREFIX + due.id, tries).catch((error_: unknown) => ports.log(`courier_later ${due.id}: the failed try is not counted: ${String(error_)}`))
  return false
}
