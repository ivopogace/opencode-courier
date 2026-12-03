import type { PushPorts } from "./ports.js"
import { childStore } from "./store.js"
import { pushTitle } from "./text.js"

export interface Pushed {
  readonly type: string
  readonly sessionID: string
  title: string
  skip: boolean
}

async function topTitle(ports: PushPorts, sessionID: string) {
  const chain = await childStore(ports.storage).indexedLineage(sessionID)
  const top = chain.at(-1)?.parentID
  if (top === undefined) return undefined
  return (await ports.session.get({ sessionID: top })).title || undefined
}

async function shape(ports: PushPorts, event: Pushed) {
  if (event.type === "turn") {
    if ((await childStore(ports.storage).indexedEntry(event.sessionID)) !== undefined) event.skip = true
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
    ports.log(`courier push: cannot tell whether ${event.sessionID} is a courier child, so its ${event.type} notification goes as OpenCode made it: ${String(error)}`)
  }
}
