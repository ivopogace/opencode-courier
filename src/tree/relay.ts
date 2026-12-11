import { envelope, clipText, clipWords } from "../kernel/protocol.js"
import { claim } from "../platform/bounded.js"
import { millis } from "../platform/json.js"
import { bySession, lineageBy } from "./domain.js"
import { live } from "./limits.js"
import type { ChildStore, Passed, Typed, WatchPorts, Withheld } from "./ports.js"
import { endedUnreported, reportOf } from "./report.js"
import { runs } from "./running.js"
import { childStore } from "./store.js"
import { BRIEF_FIRST_LINE, typedNotice, withdrawnNotice, withheldNotice } from "./text.js"
import { noteSent, waitsInInbox, type Enqueued, type InboxSettled } from "./wake.js"

const TYPED_MAX = 4000
const EXCERPT_MAX = 200
const UNREAD_MAX = 3

function typedText(item: Enqueued["data"]["item"]) {
  if (item.type !== "user") return undefined
  const { text, metadata } = item.payload ?? {}
  if (typeof text !== "string" || !text.trim() || text.startsWith(BRIEF_FIRST_LINE)) return undefined
  return metadata?.source === "courier" || (metadata && "automation" in metadata) ? undefined : text
}

export async function noteTyped(ports: Pick<WatchPorts, "storage" | "now">, event: Enqueued) {
  const { sessionID, inboxID, item } = event.data
  const text = typedText(item)
  if (text === undefined) return false
  const children = childStore(ports.storage)
  if ((await children.indexedParent(sessionID)) === undefined) return false
  await children.typed(sessionID, inboxID, event.created ?? ports.now(), clipText(text, TYPED_MAX))
  return true
}

export function forgetTyped(ports: Pick<WatchPorts, "storage">, event: InboxSettled) {
  return childStore(ports.storage).forgetTyped(event.data.sessionID, event.data.inboxID)
}

function withLoggedGet(ports: WatchPorts) {
  return {
    storage: ports.storage,
    session: {
      context: (input: Parameters<WatchPorts["session"]["context"]>[0]) => ports.session.context(input),
      get: (input: Parameters<WatchPorts["session"]["get"]>[0]) =>
        ports.session.get(input).catch((error: unknown) => {
          ports.log(`courier fan-up: could not read session ${input.sessionID}: ${String(error)}`)
          throw error
        }),
    },
  }
}

async function rootRuns(ports: WatchPorts, root: string) {
  const info = await ports.session.get({ sessionID: root }).catch((error: unknown) => {
    ports.log(`courier fan-up: could not read session ${root}: ${String(error)}`)
    return undefined
  })
  return info !== undefined && runs(ports.session, root, info.time, ports.now())
}

async function ownsWork(ports: WatchPorts, children: ChildStore, sessionID: string) {
  const [report, ended, waiting] = await Promise.all([
    reportOf(children, sessionID),
    endedUnreported(children, sessionID),
    waitsInInbox(ports, sessionID, { stalled: false }),
  ])
  return (report?.owes === true && !ended) || report?.blocked === true || waiting
}

async function othersWork(ports: WatchPorts, children: ChildStore, sessionID: string, root: string) {
  const entries = await children.all()
  const parents = bySession(entries)
  const others = entries.filter((entry) => entry.sessionID !== sessionID && lineageBy(parents, entry.sessionID).at(-1)?.parentID === root)
  const logged = withLoggedGet(ports)
  return (await Promise.all(others.map((entry) => live(logged, entry.sessionID, "live", "rests")))).some((state) => state !== undefined)
}

async function atWork(ports: WatchPorts, children: ChildStore, sessionID: string, root: string) {
  try {
    const [others, own] = await Promise.all([othersWork(ports, children, sessionID, root), ownsWork(ports, children, sessionID)])
    return others || own || (await rootRuns(ports, root))
  } catch (error) {
    ports.log(`courier fan-up: could not read the tree of ${sessionID}, so it counts as at work: ${String(error)}`)
    return true
  }
}

async function ancestorsOf(children: ChildStore, sessionID: string) {
  const indexed = await children.indexedAncestors(sessionID)
  return indexed.length ? indexed : (await children.lineage(sessionID)).map((entry) => entry.parentID)
}

type Metadata = Record<string, string | boolean>

async function post(ports: WatchPorts, sessionID: string, text: string, description: string, metadata: Metadata, wakes: boolean) {
  const sent = await ports.session.synthetic({
    sessionID,
    text,
    description,
    metadata: wakes ? metadata : { ...metadata, resume: false },
    delivery: "steer",
    ...(wakes ? {} : { resume: false }),
  })
  if (wakes)
    await noteSent(ports, { sessionID, inboxID: sent.id, text, description }).catch((error: unknown) =>
      ports.log(`courier fan-up: could not note the wake of ${sessionID}: ${String(error)}`),
    )
  return sent.id
}

const forwardOf = (passed: Passed, ancestor: string) => passed.ids?.[passed.to.indexOf(ancestor)]

async function readIn(ports: WatchPorts, sessionID: string) {
  const messages = await ports.session.context({ sessionID })
  const kept = new Set(messages.map((message) => message.id))
  const start = millis(messages[0]?.time?.created)
  return (id: string, sent: number) => kept.has(id) || (Number.isFinite(start) && sent < start)
}

async function unreadAt(ports: WatchPorts, ancestor: string, earlier: ReadonlyArray<Passed>) {
  const sent = earlier.flatMap((item) => {
    const id = forwardOf(item, ancestor)
    return id === undefined ? [] : [{ id, at: item.delivered }]
  })
  const last = sent.slice(-UNREAD_MAX)
  if (!last.length) return 0
  return readIn(ports, ancestor).then(
    (read) => last.filter((item) => !read(item.id, item.at)).length,
    () => 0,
  )
}

async function rests(ports: WatchPorts, sessionID: string) {
  return ports.session.get({ sessionID }).then(
    async (info) => !(await runs(ports.session, sessionID, info.time, ports.now())),
    () => false,
  )
}

async function forward(ports: WatchPorts, ancestor: string, sessionID: string, title: string | undefined, typed: Typed, earlier: ReadonlyArray<Passed>) {
  const [idle, unread] = await Promise.all([rests(ports, ancestor), unreadAt(ports, ancestor, earlier)])
  if (unread >= UNREAD_MAX) {
    ports.log(`courier fan-up: text typed into ${sessionID} not passed to ${ancestor}: ${unread} texts from it wait there unread`)
    return undefined
  }
  const reader = { idle, ...(unread === UNREAD_MAX - 1 ? { waiting: UNREAD_MAX } : {}) }
  const text = envelope("courier", typedNotice(sessionID, title, typed.at, ports.now(), typed.text, reader), { route: "prompt", in: sessionID })
  return post(ports, ancestor, text, `Text typed into ${sessionID}`, { source: "courier", route: "prompt", in: sessionID }, false)
}

async function fanUp(ports: WatchPorts, ancestors: ReadonlyArray<string>, sessionID: string, title: string | undefined, typed: Typed, earlier: ReadonlyArray<Passed>) {
  const to: string[] = []
  const ids: string[] = []
  for (const ancestor of ancestors) {
    try {
      const id = await forward(ports, ancestor, sessionID, title, typed, earlier)
      if (id === undefined) continue
      to.push(ancestor)
      ids.push(id)
    } catch (error) {
      ports.log(`courier fan-up: could not pass text typed into ${sessionID} to ${ancestor}: ${String(error)}`)
    }
  }
  ports.log(`courier fan-up: text typed into ${sessionID} passed to ${to.length} sessions`)
  return { to, ids }
}

async function waitsUnread(ports: WatchPorts, line: Withheld) {
  return readIn(ports, line.to).then(
    (read) => !read(line.id, line.at),
    () => true,
  )
}

async function tellWithheld(ports: WatchPorts, children: ChildStore, ancestors: ReadonlyArray<string>, sessionID: string, typed: Typed, delivered: number) {
  const earlier = await children.withheldOf(sessionID).catch((error: unknown) => {
    ports.log(`courier fan-up: could not read which sessions were told of text typed into ${sessionID} after the tree finished, so none is told: ${String(error)}`)
    return undefined
  })
  if (earlier === undefined) return 0
  const entry = await children.indexedEntry(sessionID).catch(() => undefined)
  const text = envelope("courier", withheldNotice(sessionID, entry?.title, typed.at, ports.now()), { route: "prompt", in: sessionID, withheld: "true" })
  const lines: Withheld[] = []
  let told = 0
  for (const ancestor of ancestors) {
    const last = earlier.find((line) => line.to === ancestor)
    if (last && (await waitsUnread(ports, last))) {
      lines.push(last)
      continue
    }
    try {
      const id = await post(ports, ancestor, text, `Text was typed into ${sessionID} after the tree finished`, { source: "courier", route: "prompt", in: sessionID, withheld: true }, false)
      lines.push({ to: ancestor, id, at: delivered })
      told += 1
    } catch (error) {
      ports.log(`courier fan-up: could not tell ${ancestor} that text was typed into ${sessionID} after the tree finished: ${String(error)}`)
    }
  }
  if (told)
    await children
      .withheld(sessionID, lines)
      .catch((error: unknown) => ports.log(`courier fan-up: could not note which sessions were told of text typed into ${sessionID} after the tree finished: ${String(error)}`))
  return told
}

export async function relayTyped(ports: WatchPorts, seen: Set<string>, event: InboxSettled & { readonly created?: number }) {
  const { sessionID, inboxID } = event.data
  const children = childStore(ports.storage)
  const typed = await children.typedOf(sessionID, inboxID)
  if (!typed) return false
  try {
    if (!claim(seen, `typed ${sessionID} ${inboxID}`)) return false
    const ancestors = await ancestorsOf(children, sessionID)
    const root = ancestors.at(-1)
    if (root === undefined) return false
    if (!(await atWork(ports, children, sessionID, root))) {
      const told = await tellWithheld(ports, children, ancestors, sessionID, typed, event.created ?? ports.now())
      ports.log(`courier fan-up: text typed into ${sessionID} reached nobody: the tree has finished, and ${told} sessions were told that it was typed`)
      return false
    }
    const [entry, earlier] = await Promise.all([children.indexedEntry(sessionID).catch(() => undefined), children.passedOf(sessionID).catch(() => [])])
    const { to, ids } = await fanUp(ports, ancestors, sessionID, entry?.title, typed, earlier)
    if (to.length)
      await children
        .passed(sessionID, { inboxID, at: typed.at, text: clipWords(typed.text, EXCERPT_MAX), to, ids, delivered: event.created ?? ports.now() })
        .catch((error: unknown) => ports.log(`courier fan-up: could not note the text passed up from ${sessionID}: ${String(error)}`))
    return true
  } finally {
    await children.forgetTyped(sessionID, inboxID)
  }
}

export interface Reverted {
  readonly id: string
  readonly data: { readonly sessionID: string; readonly to: string }
}

async function takenBack(ports: WatchPorts, sessionID: string, to: string, passed: ReadonlyArray<Passed>) {
  const messages = await ports.session.context({ sessionID }).catch((error: unknown) => {
    ports.log(`courier fan-up: could not read the transcript of ${sessionID}, so only the message its revert names counts as taken back: ${String(error)}`)
    return undefined
  })
  if (messages === undefined) return passed.filter((item) => item.inboxID === to)
  const kept = new Set(messages.map((message) => message.id))
  const start = millis(messages[0]?.time?.created)
  const before = (item: Passed) => Number.isFinite(start) && item.delivered < start
  return passed.filter((item) => item.inboxID === to || (!kept.has(item.inboxID) && !before(item)))
}

async function readBy(ports: WatchPorts, ancestor: string, texts: ReadonlyArray<Passed>) {
  const ids = texts.map((item) => forwardOf(item, ancestor))
  if (ids.includes(undefined)) return true
  return readIn(ports, ancestor).then(
    (read) => texts.some((item, at) => read(ids[at]!, item.delivered)),
    () => true,
  )
}

async function tellWithdrawn(ports: WatchPorts, sessionID: string, title: string | undefined, gone: ReadonlyArray<Passed>, working: () => Promise<boolean>) {
  const reached = await Promise.all(
    [...new Set(gone.flatMap((item) => item.to))].map(async (ancestor) => {
      const texts = gone.filter((item) => item.to.includes(ancestor))
      return { ancestor, texts, read: await readBy(ports, ancestor, texts) }
    }),
  )
  const wakes = reached.some((one) => one.read) && (await working())
  let told = 0
  let woken = 0
  for (const { ancestor, texts, read } of reached) {
    const text = envelope("courier", withdrawnNotice(sessionID, title, ports.now(), texts), { route: "prompt", in: sessionID, withdrawn: "true" })
    try {
      await post(ports, ancestor, text, `Text typed into ${sessionID} was taken back`, { source: "courier", route: "prompt", in: sessionID, withdrawn: true }, wakes && read)
      told += 1
      if (wakes && read) woken += 1
    } catch (error) {
      ports.log(`courier fan-up: could not tell ${ancestor} that text typed into ${sessionID} was taken back: ${String(error)}`)
    }
  }
  ports.log(`courier fan-up: text taken back in ${sessionID} told to ${told} sessions, ${woken} of them woken for it`)
}

async function topOf(children: ChildStore, sessionID: string, gone: ReadonlyArray<Passed>) {
  const above = await ancestorsOf(children, sessionID)
  if (above.length) return above.at(-1)
  const reached = gone.findLast((item) => item.to.length)?.to.at(-1)
  return reached === undefined ? undefined : ((await ancestorsOf(children, reached)).at(-1) ?? reached)
}

export async function relayWithdrawn(ports: WatchPorts, seen: Set<string>, event: Reverted) {
  const { sessionID, to } = event.data
  const children = childStore(ports.storage)
  const passed = await children.passedOf(sessionID)
  if (!passed.length || !claim(seen, event.id)) return false
  const gone = await takenBack(ports, sessionID, to, passed)
  if (!gone.length) {
    ports.log(`courier fan-up: the revert in ${sessionID} took back none of the ${passed.length} texts passed up from it`)
    return false
  }
  try {
    const root = await topOf(children, sessionID, gone)
    if (root === undefined) {
      ports.log(`courier fan-up: text taken back in ${sessionID} reached nobody: no session above it is known`)
      return false
    }
    const entry = await children.indexedEntry(sessionID).catch(() => undefined)
    await tellWithdrawn(ports, sessionID, entry?.title, gone, () => atWork(ports, children, sessionID, root))
    return true
  } finally {
    await children.forgetPassed(sessionID, gone.map((item) => item.inboxID))
  }
}
