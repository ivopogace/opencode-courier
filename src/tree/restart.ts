import { envelope } from "../kernel/protocol.js"
import { millis } from "../platform/json.js"
import { busy, cutOffAt } from "./domain.js"
import { owedUnwaited, tellSilent, type NudgePorts } from "./nudge.js"
import type { ChildStore, ReportNotes, RosterEntry, Waits, WatchPorts } from "./ports.js"
import { childStore } from "./store.js"
import { cutOffNotice } from "./text.js"

type Messages = Awaited<ReturnType<WatchPorts["session"]["context"]>>

export const CUT_OFF = "cut-off"

export const RESTART_GRACE_MS = 60_000

export const pastGrace = (at: number, now: number, booted: number) => now - Math.max(at, booted) >= RESTART_GRACE_MS

export async function cutOffBefore(ports: { readonly session: Pick<WatchPorts["session"], "get" | "context"> }, sessionID: string, booted: number) {
  const info = await ports.session.get({ sessionID }).catch(() => undefined)
  if (!info || !busy(info.time) || !(millis(info.time.busy ?? info.time.updated) < booted)) return undefined
  const messages = await ports.session.context({ sessionID }).catch((): Messages => [])
  const at = cutOffAt(messages, info.time)
  return at === undefined ? undefined : { at, messages }
}

const since = (at: number | undefined, from: number) => at !== undefined && at >= from

const owes = (notes: ReportNotes) => notes.prompt.at !== undefined && !since(notes.settled.at, notes.prompt.at) && !since(notes.stopped.at, notes.prompt.at)

const claimOf = (sessionID: string) => `restart ${sessionID}`

async function startAgain(ports: NudgePorts, children: ChildStore, entry: RosterEntry, now: number) {
  const { sessionID, parentID } = entry
  await children.restarted(sessionID, now)
  const { id } = await ports.session
    .synthetic({
      sessionID,
      text: envelope("courier", cutOffNotice(parentID), { cutoff: "restart" }),
      description: "Started again after a restart",
      metadata: { source: "courier", restart: CUT_OFF },
      delivery: "steer",
    })
    .catch(async (error: unknown) => {
      await children.unrestarted(sessionID, now).catch(() => undefined)
      throw error
    })
  ports.log(`courier restart: ${sessionID} was cut off by a server restart owing its report; started again`)
  await children.restarted(sessionID, now, id)
}

async function tellCutAgain(ports: NudgePorts, children: ChildStore, outside: Waits, entry: RosterEntry, now: number) {
  const report = await owedUnwaited(ports, children, outside, entry.sessionID)
  if (!report) return
  await tellSilent(ports, entry, report.progressed, now)
  ports.log(`courier restart: ${entry.sessionID} was cut off again after it was started again; ${entry.parentID} is told it ended without a report`)
}

async function settle(ports: NudgePorts, children: ChildStore, outside: Waits, sessionID: string, notes: ReportNotes, booted: number) {
  const now = ports.now()
  const cut = await cutOffBefore(ports, sessionID, booted)
  if (!cut || !pastGrace(cut.at, now, booted)) return
  const entry = await children.indexedEntry(sessionID)
  if (!entry) return
  const restarted = (await children.restartOf(sessionID)).at
  if (restarted !== notes.restarted.at) return
  if (!since(restarted, notes.prompt.at!)) return startAgain(ports, children, entry, now)
  if (cut.at > restarted! && !since(notes.told.at, cut.at)) return tellCutAgain(ports, children, outside, entry, now)
}

export async function restartCutOff(ports: NudgePorts, claimed: Set<string>, outside: Waits, booted: number) {
  if (ports.now() - booted < RESTART_GRACE_MS) return
  const children = childStore(ports.storage)
  const owing = [...(await children.allNotes())].filter(([sessionID, notes]) => owes(notes) && !claimed.has(claimOf(sessionID)))
  for (const [sessionID] of owing) claimed.add(claimOf(sessionID))
  await Promise.all(
    owing.map(([sessionID, notes]) =>
      settle(ports, children, outside, sessionID, notes, booted)
        .catch((error: unknown) => ports.log(`courier restart: could not start ${sessionID} again: ${String(error)}`))
        .finally(() => claimed.delete(claimOf(sessionID))),
    ),
  )
}
