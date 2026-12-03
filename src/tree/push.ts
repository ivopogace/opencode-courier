import { fromPerson, turnEndedBy } from "./domain.js"
import type { ChildStore, PushPorts } from "./ports.js"
import { stateOf } from "./standing.js"
import { lastReply } from "./status.js"
import { childStore } from "./store.js"
import { pushTitle } from "./text.js"

export interface Pushed {
  readonly type: string
  readonly sessionID: string
  readonly data: { readonly outcome?: string; readonly idleMessageID?: string; readonly text?: string }
  title: string
  skip: boolean
}

const ASKS = /[?？؟]/

async function topTitle(ports: PushPorts, sessionID: string) {
  const chain = await childStore(ports.storage).indexedLineage(sessionID)
  const top = chain.at(-1)?.parentID
  if (top === undefined) return undefined
  return (await ports.session.get({ sessionID: top })).title || undefined
}

async function awaitsReport(children: ChildStore, sessionID: string) {
  const started = await children.children(sessionID)
  const states = await Promise.all(
    started.map(async (entry) => stateOf(await children.notes(entry.sessionID, ["prompt", "settled", "progress", "told", "stopped"]))),
  )
  return states.some((state) => state.kind === "working")
}

async function held(ports: PushPorts, children: ChildStore, event: Pushed) {
  const { outcome, idleMessageID, text } = event.data
  if (outcome !== "succeeded" || idleMessageID === undefined || ASKS.test(text ?? "")) return false
  if (!(await awaitsReport(children, event.sessionID))) return false
  const turn = turnEndedBy(await ports.session.context({ sessionID: event.sessionID }), idleMessageID)
  return turn !== undefined && !turn.some(fromPerson) && !ASKS.test(lastReply(turn) ?? "")
}

async function shape(ports: PushPorts, event: Pushed) {
  if (event.type === "turn") {
    const children = childStore(ports.storage)
    if ((await children.indexedEntry(event.sessionID)) !== undefined || (await held(ports, children, event))) event.skip = true
    return
  }
  if (event.type !== "permission" && event.type !== "form") return
  const top = await topTitle(ports, event.sessionID)
  if (top !== undefined) event.title = pushTitle(top, event.title)
}

export async function onPush(ports: PushPorts, event: Pushed) {
  try {
    await shape(ports, event)
  } catch (error) {
    ports.log(`courier push: cannot read the courier tree of ${event.sessionID}, so its ${event.type} notification goes as OpenCode made it: ${String(error)}`)
  }
}
