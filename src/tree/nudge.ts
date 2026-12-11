import { envelope } from "../kernel/protocol.js"
import { claim } from "../platform/bounded.js"
import { undoOnFailure } from "../platform/undo.js"
import type { ChildStore, RosterEntry, Waits, WatchPorts } from "./ports.js"
import { awaited, reportOf, stoppedSincePrompt } from "./report.js"
import { syncStanding } from "./standing.js"
import { lastReply } from "./status.js"
import { childStore } from "./store.js"
import { reportReminder, silentNotice } from "./text.js"

export interface Idle {
  readonly sessionID: string
  readonly background: ReadonlyArray<{ readonly sessionID: string }>
}

export type NudgePorts = Pick<WatchPorts, "storage" | "session" | "permissions" | "now" | "log">

async function waits(ports: NudgePorts, outside: Waits, sessionID: string, prompt: number) {
  const children = childStore(ports.storage)
  const started = await children.children(sessionID)
  if ((await Promise.all(started.map((entry) => awaited(children, entry.sessionID)))).includes(true)) return true
  return outside(ports, sessionID, prompt)
}

export async function owedUnwaited(ports: NudgePorts, children: ChildStore, outside: Waits, sessionID: string) {
  const report = await reportOf(children, sessionID)
  if (!report?.owes || (await waits(ports, outside, sessionID, report.prompt))) return undefined
  if (await stoppedSincePrompt(children, sessionID).catch(() => false)) return undefined
  return report
}

export async function tellSilent(ports: Pick<NudgePorts, "storage" | "session" | "now" | "log">, entry: RosterEntry, progressed: boolean, at: number) {
  const { sessionID, parentID } = entry
  const children = childStore(ports.storage)
  const lastText = await ports.session.context({ sessionID }).then(lastReply, () => undefined)
  await children.told(sessionID, at).catch((error: unknown) =>
    ports.log(`courier watch: could not note that the parent of ${sessionID} was told: ${String(error)}`),
  )
  try {
    await ports.session.synthetic({
      sessionID: parentID,
      text: envelope(sessionID, silentNotice(entry.title, lastText, progressed), { ended: "without-report" }),
      description: `Session ${sessionID} ended without a report`,
      metadata: { source: "courier", from: sessionID, ended: "without-report" },
      delivery: "steer",
    })
  } catch (error) {
    await children.untold(sessionID, at).catch(() => undefined)
    throw error
  }
  await syncStanding(ports, parentID)
}

export async function nudgeSilent(ports: NudgePorts, seen: Set<string>, outside: Waits, idle: Idle) {
  const { sessionID } = idle
  if (idle.background.some((work) => work.sessionID === sessionID)) return false
  const children = childStore(ports.storage)
  const parentID = await children.indexedParent(sessionID)
  if (parentID === undefined) return false
  const report = await owedUnwaited(ports, children, outside, sessionID)
  if (!report) return false
  const nudge = await children.nudgeOf(sessionID)
  const reminded = nudge.at !== undefined && nudge.at >= report.prompt
  const claimed = `nudge/${sessionID}/${report.prompt}`
  if ((reminded && !nudge.failed) || !claim(seen, claimed)) return false
  const at = Math.max(ports.now(), report.prompt)
  await children.nudged(sessionID, at)
  const { id } = await undoOnFailure(
    () =>
      ports.session.synthetic({
        sessionID,
        text: envelope("courier", reportReminder(parentID), { reminder: "report" }),
        description: "Reminded to report",
        metadata: { source: "courier", reminder: "report", resume: false },
        delivery: "steer",
        resume: false,
      }),
    async () => {
      seen.delete(claimed)
      if (!reminded) await children.nudgeFailed(sessionID, at)
    },
  )
  await children.nudged(sessionID, at, id)
  return true
}

export async function onIdle(ports: NudgePorts, seen: Set<string>, outside: Waits, idle: Idle) {
  try {
    return await nudgeSilent(ports, seen, outside, idle)
  } catch (error) {
    ports.log(`courier idle: could not remind ${idle.sessionID} to report: ${String(error)}`)
    return false
  }
}
