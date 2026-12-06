import { describe, expect, test } from "bun:test"
import { DEFAULT_LIMITS } from "../src/tree/domain.js"
import { cancelScheduled, schedule, type LaterPorts } from "../src/scheduling/index.js"
import { blockedStoppedNotice, idleStoppedNotice, stoppedNotice, stopText, treeText } from "../src/tree/text.js"
import { stoppedSincePrompt } from "../src/tree/report.js"
import { childStore, progressKey, promptKey, settledKey, stoppedKey, wakeStore } from "../src/tree/store.js"
import type { RosterEntry, StopPorts } from "../src/tree/ports.js"
import { SETTLE_MS, stop } from "../src/tree/stop.js"
import { RETENTION_MS } from "../src/tree/roster.js"
import { subtree, tree } from "../src/tree/subtree.js"
import { cleanup } from "../src/tree/cleanup.js"
import { panel } from "../src/tree/panel.js"
import { send } from "../src/tree/send.js"
import { withInstructions } from "./fixtures/instructions.js"

type Call = { method: string; input: any }

const entry = (sessionID: string, parentID: string, createdAt: number, more: Partial<RosterEntry> = {}): RosterEntry => ({
  sessionID,
  parentID,
  title: `title ${sessionID}`,
  directory: "/repo",
  isolated: false,
  createdAt,
  ...more,
})

async function fixture(options: { idle?: string[]; missing?: string[]; failing?: string[]; inspect?: (directory: string) => any; listed?: Record<string, Array<[string, number]>> } = {}) {
  const store = new Map<string, unknown>()
  const calls: Call[] = []
  const logs: string[] = []
  const storage = {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => void store.set(key, value),
    remove: async (key: string) => void store.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  }
  const session = {
    ...withInstructions(),
    interrupt: async (input: any) => {
      calls.push({ method: "interrupt", input })
      if (options.missing?.includes(input.sessionID)) throw { _tag: "Session.NotFoundError", sessionID: input.sessionID }
      if (options.failing?.includes(input.sessionID)) throw new Error("boom")
      return { interrupted: !options.idle?.includes(input.sessionID) }
    },
    synthetic: async (input: any) => {
      calls.push({ method: "synthetic", input })
      return { id: "msg" }
    },
    get: async ({ sessionID }: any) => ({ id: sessionID, title: `title ${sessionID}`, location: { directory: "/repo" }, time: { created: 1, updated: 2, idle: 2 } }),
    context: async () => [],
    ...(options.listed
      ? {
          list: async ({ parentID }: any) => {
            calls.push({ method: "list", input: { parentID } })
            if (parentID === "broken") throw new Error("no list")
            const data = (options.listed![parentID] ?? []).map(([id, created]) => ({ id, parentID, title: `title ${id}`, location: { directory: "/repo" }, time: { created, updated: created } }))
            return { data, cursor: {} }
          },
        }
      : {}),
  }
  const courier = {
    storage,
    session,
    limits: { ...DEFAULT_LIMITS, maxTotal: 20 },
    now: () => 5_000,
    log: (message: string) => void logs.push(message),
    pending: async () => [],
    forms: async () => [],
    models: async () => [],
  }
  const later = { storage, session, now: () => 5_000, newID: (() => { let n = 0; return () => `later_${++n}` })(), log: courier.log } as unknown as LaterPorts
  const removed: any[] = []
  const cleanupPorts = {
    storage,
    projectID: "proj",
    now: () => 5_000,
    session: withInstructions(), worktree: { remove: async (input: any) => void removed.push(input) },
    inspect: async (directory: string) => (options.inspect ? options.inspect(directory) : { changes: [], commits: [] }),
  }
  const ports = { courier, later, cancelScheduled: (sessionID: string) => cancelScheduled(later, sessionID), cleanup: cleanupPorts } as unknown as StopPorts & { readonly later: LaterPorts }
  const entries = [
    entry("mid", "root", 1, { isolated: true, directory: "/wt/mid", group: "g" }),
    entry("side", "root", 2),
    entry("leaf1", "mid", 3, { isolated: true, directory: "/wt/leaf1" }),
    entry("leaf2", "mid", 4),
  ]
  for (const one of entries) await childStore(storage as any).record(one)
  return { ports, store, calls, logs, removed }
}

describe("subtree", () => {
  test("lists each session before what it started, siblings oldest first, with depths", async () => {
    const { ports } = await fixture()

    const { nodes } = await subtree(ports.courier.storage, "root")

    expect(nodes.map((node) => [node.entry.sessionID, node.depth])).toEqual([["mid", 1], ["leaf1", 2], ["leaf2", 2], ["side", 1]])
  })

  test("with retention, leaves out the expired entries and what is under them, an isolated one with its worktree kept", async () => {
    const { ports } = await fixture()
    const now = RETENTION_MS + 3

    const read = (exists: (directory: string) => boolean) => subtree(ports.courier.storage, "root", { now, exists }).then(({ nodes }) => nodes.map((node) => node.entry.sessionID))

    expect(await read(() => true)).toEqual(["mid", "leaf1", "leaf2"])
    expect(await read(() => false)).toEqual([])
    expect((await subtree(ports.courier.storage, "root", { now: 4, exists: () => false })).nodes).toHaveLength(4)
  })

  test("reads one prefix per parent, never the whole roster", async () => {
    const { ports } = await fixture()
    const prefixes: string[] = []
    const scan = ports.courier.storage.scan
    ;(ports.courier.storage as any).scan = async (input: any) => (prefixes.push(input.prefix), scan(input))

    await subtree(ports.courier.storage, "root")

    expect(prefixes.sort()).toEqual(["roster/leaf1/", "roster/leaf2/", "roster/mid/", "roster/root/", "roster/side/"])
  })

  test("does not loop on a roster that names a session twice", async () => {
    const { ports } = await fixture()
    await childStore(ports.courier.storage as any).record(entry("root", "leaf2", 9))

    const { nodes } = await subtree(ports.courier.storage, "root")

    expect(nodes.map((node) => node.entry.sessionID)).toEqual(["mid", "leaf1", "leaf2", "side"])
  })
})

describe("subtree with OpenCode's subagents (#438)", () => {
  const listed = { root: [["side", 2], ["sub1", 5]], leaf2: [["sub2", 6]], sub2: [["sub2a", 7]] } as Record<string, Array<[string, number]>>

  test("adds the sessions OpenCode lists under each that have no roster entry, marked subagent, in the order a tree is drawn", async () => {
    const { ports } = await fixture({ listed })

    const { nodes } = await subtree(ports.courier.storage, "root", undefined, ports.courier.session)

    expect(nodes.map((node) => [node.entry.sessionID, node.depth, node.entry.parentID, node.subagent ?? false])).toEqual([
      ["mid", 1, "root", false],
      ["leaf1", 2, "mid", false],
      ["leaf2", 2, "mid", false],
      ["sub2", 3, "leaf2", true],
      ["sub2a", 4, "sub2", true],
      ["side", 1, "root", false],
      ["sub1", 1, "root", true],
    ])
    expect(nodes.find((node) => node.entry.sessionID === "sub1")!.entry).toEqual({
      sessionID: "sub1",
      parentID: "root",
      title: "title sub1",
      directory: "/repo",
      isolated: false,
      createdAt: 5,
    })
  })

  test("without the listing, or when it fails, reads the roster alone", async () => {
    const { ports } = await fixture({ listed })
    expect((await subtree(ports.courier.storage, "root")).nodes.map((node) => node.entry.sessionID)).toEqual(["mid", "leaf1", "leaf2", "side"])

    await childStore(ports.courier.storage as any).record(entry("broken", "side", 9))
    const { nodes } = await subtree(ports.courier.storage, "root", undefined, ports.courier.session)
    expect(nodes.map((node) => node.entry.sessionID)).toContain("broken")
  })

  test("does not take a roster child past retention for a subagent, though OpenCode still lists it under its parent, as it does one 1.1.0 started with native: true", async () => {
    const { ports } = await fixture({ listed: { root: [["side", RETENTION_MS + 2]] } })

    const { nodes } = await subtree(ports.courier.storage, "root", { now: RETENTION_MS + 3, exists: () => false }, ports.courier.session)

    expect(nodes).toEqual([])
  })

  test("with retention, leaves out a subagent past it as it does an entry", async () => {
    const { ports } = await fixture({ listed: { root: [["old", 1], ["new", RETENTION_MS + 2]] } })

    const { nodes } = await subtree(ports.courier.storage, "root", { now: RETENTION_MS + 3, exists: () => false }, ports.courier.session)

    expect(nodes.map((node) => node.entry.sessionID)).toEqual(["new"])
  })
})

describe("tree", () => {
  test("lists OpenCode's subagents marked subagent: true, without a report, beside the sessions courier started (#438)", async () => {
    const { ports } = await fixture({ listed: { root: [["side", 2], ["sub1", 5]] } })

    const result = await tree(ports.courier, "root")

    expect(result.sessions.map((one) => [one.sessionID, one.depth, "subagent" in one])).toEqual([
      ["mid", 1, false],
      ["leaf1", 2, false],
      ["leaf2", 2, false],
      ["side", 1, false],
      ["sub1", 1, true],
    ])
    const sub = result.sessions.at(-1)!
    expect(sub).toMatchObject({ sessionID: "sub1", parentID: "root", subagent: true, isolated: false })
    expect(sub).not.toHaveProperty("report")
    expect((Object.values(sub) as unknown[]).includes(undefined)).toBe(false)
  })

  test("gives each session its status, depth, parent, report state and isolation, and no group of an earlier release", async () => {
    const { ports, store } = await fixture()
    store.set("group/root/g/mid", { title: "title mid", joinedAt: 1 })
    store.set(promptKey("mid"), { at: 10 })
    store.set(settledKey("mid"), { at: 20, by: "report", status: "partial" })
    store.set(progressKey("mid"), { at: 15 })
    store.set(promptKey("leaf2"), { at: 10 })

    const result = await tree(ports.courier, "root")

    expect(result.sessionID).toBe("root")
    expect(result.sessions.map((one) => [one.sessionID, one.depth, one.parentID])).toEqual([
      ["mid", 1, "root"],
      ["leaf1", 2, "mid"],
      ["leaf2", 2, "mid"],
      ["side", 1, "root"],
    ])
    const [mid, leaf1, leaf2] = result.sessions
    expect(mid).toMatchObject({ isolated: true, report: { owes: false, progressed: true, ended: false, status: "partial" } })
    expect(mid).not.toHaveProperty("group")
    expect(leaf1).not.toHaveProperty("report")
    expect(leaf2).toMatchObject({ isolated: false, report: { owes: true, progressed: false, ended: false } })
    expect((Object.values(mid!) as unknown[]).includes(undefined)).toBe(false)
  })

  test("lists at most maxTotal sessions, the live ones first, then the newest with what is above them, and counts the rest", async () => {
    const { ports, store } = await fixture()
    ;(ports.courier.limits as any).maxTotal = 2
    const newest = await tree(ports.courier, "root")
    expect(newest.sessions.map((one) => one.sessionID)).toEqual(["mid", "leaf2"])
    expect(newest.truncated).toBe(2)
    expect(treeText(newest)).toContain("2 older sessions are not listed: at most maxTotal are, the live ones first, then the newest")

    store.set(promptKey("side"), { at: 10 })
    const live = await tree(ports.courier, "root")
    expect(live.sessions.map((one) => one.sessionID)).toEqual(["mid", "side"])
    expect(treeText(live)).toContain("2 older sessions are not listed")
    ;(ports.courier.limits as any).maxTotal = 1
    expect((await tree(ports.courier, "root")).sessions.map((one) => one.sessionID)).toEqual(["side"])
    expect(treeText(await tree(ports.courier, "root"))).toContain("3 older sessions are not listed")
  })

  test("is empty for a session that started none", async () => {
    const { ports } = await fixture()

    const result = await tree(ports.courier, "side")

    expect(treeText(result)).toBe("No sessions started with courier_spawn.")
  })
})

describe("stop", () => {
  test("interrupts OpenCode's subagents with the rest, deepest first, background ones included, noting no report for them (#438)", async () => {
    const { ports, calls, store } = await fixture({ listed: { leaf2: [["sub2", 6]], sub2: [["sub2a", 7]], root: [["sub1", 5]] } })

    const result = await stop(ports, "root", { sessionID: "mid" })

    const order = calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)
    expect(order.slice(0, 2)).toEqual(["sub2a", "sub2"])
    expect(order.at(-1)).toBe("mid")
    expect(order).not.toContain("sub1")
    expect(result.stopped.filter((one) => one.subagent).map((one) => [one.sessionID, one.outcome])).toEqual([
      ["sub2a", "interrupted"],
      ["sub2", "interrupted"],
    ])
    for (const id of ["sub2", "sub2a"]) {
      expect(store.has(settledKey(id))).toBe(false)
      expect(store.has(stoppedKey(id))).toBe(false)
    }
    expect([...store.keys()].filter((key) => key.includes("standing"))).toEqual([])
    expect(stopText(result)).toContain("- sub2a (subagent): interrupted")
    expect(stopText(result)).toContain("- leaf2: interrupted")
    expect(stopText(result)).not.toContain("Stopping an idle session")
  })

  test("interrupts a parent again once OpenCode's notice that its background subagent ended has woken it, not for a foreground one (#438)", async () => {
    const { ports, calls } = await fixture({ listed: { leaf2: [["bg", 6], ["fg", 7]] } })
    const session = ports.courier.session as any
    const returned = { type: "tool", name: "subagent", state: { status: "completed", input: { background: true }, content: [{ type: "text", text: "working in the background (sessionID: bg)" }] } }
    const running = { type: "tool", name: "subagent", state: { status: "running", input: {}, metadata: { sessionID: "fg", status: "running" } } }
    let noticed = false
    session.context = async ({ sessionID }: any) =>
      sessionID === "leaf2"
        ? [{ type: "assistant", content: [returned, running] }, ...(noticed ? [{ type: "synthetic", time: { created: Date.now() }, metadata: { source: "subagent", childID: "bg" }, text: "" }] : [])]
        : []
    const interrupt = session.interrupt
    session.interrupt = async (input: any) => {
      if (input.sessionID === "bg") setTimeout(() => (noticed = true), 100)
      return interrupt(input)
    }

    const started = Date.now()
    await stop(ports, "root", { sessionID: "leaf2" })

    const order = calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)
    expect(order.slice(0, 2).sort()).toEqual(["bg", "fg"])
    expect(order.slice(2)).toEqual(["leaf2", "leaf2"])
    expect(Date.now() - started).toBeLessThan(SETTLE_MS)
  })

  test("waits at most SETTLE_MS for a notice that does not come, and interrupts nothing more", async () => {
    const { ports, calls } = await fixture({ listed: { leaf2: [["bg", 6]] } })
    const returned = { type: "tool", name: "subagent", state: { status: "completed", input: {}, content: [{ type: "text", text: "(sessionID: bg)" }] } }
    ;(ports.courier.session as any).context = async ({ sessionID }: any) => (sessionID === "leaf2" ? [{ type: "assistant", content: [returned] }] : [])

    const started = Date.now()
    await stop(ports, "root", { sessionID: "leaf2" })

    expect(Date.now() - started).toBeGreaterThanOrEqual(SETTLE_MS)
    expect(calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)).toEqual(["bg", "leaf2"])
  })

  test("drops the wake watch of what waits in a stopped session's inbox, so nothing wakes it again", async () => {
    const { ports, store } = await fixture()
    const waiting = { at: 1, text: "report", running: true }
    await wakeStore(ports.courier.storage).put({ sessionID: "leaf2", inboxID: "msg_1", ...waiting })
    await wakeStore(ports.courier.storage).put({ sessionID: "side", inboxID: "msg_2", ...waiting })

    await stop(ports, "root", { sessionID: "mid" })

    expect([...store.keys()].filter((key) => key.startsWith("wake/"))).toEqual(["wake/side/msg_2"])
  })

  test("interrupts the session and everything under it, deepest first", async () => {
    const { ports, calls } = await fixture()

    const result = await stop(ports, "root", { sessionID: "mid" })

    const order = calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)
    expect(order.indexOf("mid")).toBe(2)
    expect(order.slice(0, 2).sort()).toEqual(["leaf1", "leaf2"])
    expect(order).not.toContain("side")
    expect(result.stopped.map((one) => [one.sessionID, one.depth, one.outcome])).toEqual([
      ["leaf1", 1, "interrupted"],
      ["leaf2", 1, "interrupted"],
      ["mid", 0, "interrupted"],
    ])
  })

  test("settles each stopped session as interrupted and notes the stop", async () => {
    const { ports, store } = await fixture()

    await stop(ports, "root", { sessionID: "mid" })

    for (const id of ["mid", "leaf1", "leaf2"]) {
      expect(store.get(settledKey(id))).toMatchObject({ by: "interrupted" })
      expect(store.get(stoppedKey(id))).toEqual({ at: 5_000 })
    }
    expect(store.has(stoppedKey("side"))).toBe(false)
  })

  test("a stop counts only until the session is prompted again", async () => {
    const { ports, store } = await fixture()
    await stop(ports, "root", { sessionID: "mid" })
    expect(await stoppedSincePrompt(childStore(ports.courier.storage as any), "leaf1")).toBe(true)

    store.set(promptKey("leaf1"), { at: 6_000 })

    expect(await stoppedSincePrompt(childStore(ports.courier.storage as any), "leaf1")).toBe(false)
  })

  test("does not tell the caller of what it stopped", async () => {
    const { ports, calls } = await fixture()

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(calls.filter((call) => call.method === "synthetic")).toEqual([])
    expect(result.told).toBeUndefined()
  })

  test("tells the parent of the target once when it is below the caller, and not the sessions that are stopped too", async () => {
    const { ports, calls } = await fixture()

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    const told = calls.filter((call) => call.method === "synthetic")
    expect(told).toHaveLength(1)
    expect(told[0]!.input).toMatchObject({
      sessionID: "mid",
      delivery: "steer",
      metadata: { source: "courier", from: "leaf1", ended: "stopped" },
    })
    expect(told[0]!.input.text).toContain('<courier from="leaf1" ended="stopped">')
    expect(told[0]!.input.text).toContain(stoppedNotice("title leaf1", "root"))
    expect(result.told).toBe("mid")
  })

  test("tells no one when the target's parent is the caller and the target's own children are stopped", async () => {
    const { ports, calls } = await fixture()

    await stop(ports, "root", { sessionID: "mid" })

    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
  })

  test("does not tell a parent of a target that was not running and owed no report", async () => {
    const { ports, calls } = await fixture({ idle: ["leaf1"] })

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    expect(result.stopped).toMatchObject([{ sessionID: "leaf1", outcome: "idle" }])
    expect(stopText(result)).toContain(
      "Stopping an idle session does not settle it: one that owed a report still owes it and counts toward maxChildren and maxTotal until it reports or the session that started it drops it with courier_cleanup.",
    )
    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
    expect(result.told).toBeUndefined()
  })

  test("does not tell a parent of a target that was not running and had already reported", async () => {
    const { ports, store, calls } = await fixture({ idle: ["leaf1"] })
    store.set(promptKey("leaf1"), { at: 1_000 })
    store.set(settledKey("leaf1"), { at: 2_000, by: "report", status: "done" })

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
    expect(result.told).toBeUndefined()
  })

  test("tells the parent of a target that was not running but still owed it a report that it still counts (#501)", async () => {
    const { ports, store, calls } = await fixture({ idle: ["leaf1"] })
    store.set(promptKey("leaf1"), { at: 1_000 })

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    const told = calls.filter((call) => call.method === "synthetic")
    expect(told).toHaveLength(1)
    expect(told[0]!.input).toMatchObject({
      sessionID: "mid",
      delivery: "steer",
      metadata: { source: "courier", from: "leaf1", ended: "stopped" },
    })
    expect(told[0]!.input.text).toContain('<courier from="leaf1" ended="stopped">')
    expect(told[0]!.input.text).toContain(idleStoppedNotice("title leaf1", "root"))
    expect(told[0]!.input.text).not.toContain("will not report back")
    expect(result.told).toBe("mid")
    expect(stopText(result)).toContain("Told mid, which started leaf1, that it was stopped.")
    expect(store.has(settledKey("leaf1"))).toBe(false)
  })

  test("tells the parent of a target that was not running and waited on its answer to a blocked report (#512)", async () => {
    const { ports, store, calls } = await fixture({ idle: ["leaf1"] })
    store.set(promptKey("leaf1"), { at: 1_000 })
    store.set(settledKey("leaf1"), { at: 2_000, by: "report", status: "blocked" })

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    const told = calls.filter((call) => call.method === "synthetic")
    expect(told).toHaveLength(1)
    expect(told[0]!.input).toMatchObject({ sessionID: "mid", delivery: "steer", metadata: { source: "courier", from: "leaf1", ended: "stopped" } })
    expect(told[0]!.input.text).toContain('<courier from="leaf1" ended="stopped">')
    expect(told[0]!.input.text).toContain(blockedStoppedNotice("title leaf1", "root"))
    expect(told[0]!.input.text).not.toContain("still owed you a report")
    expect(result.told).toBe("mid")
    expect(store.get(settledKey("leaf1"))).toMatchObject({ status: "blocked" })
  })

  test("tells no one of an idle target whose blocked report its parent answered and that then reported done", async () => {
    const { ports, store, calls } = await fixture({ idle: ["leaf1"] })
    store.set(promptKey("leaf1"), { at: 3_000 })
    store.set(settledKey("leaf1"), { at: 4_000, by: "report", status: "done" })

    const result = await stop(ports, "root", { sessionID: "leaf1" })

    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
    expect(result.told).toBeUndefined()
  })

  test("tells no one of an idle blocked target when the caller started it", async () => {
    const { ports, store, calls } = await fixture({ idle: ["mid"] })
    store.set(promptKey("mid"), { at: 1_000 })
    store.set(settledKey("mid"), { at: 2_000, by: "report", status: "blocked" })

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
    expect(result.told).toBeUndefined()
  })

  test("tells no one of an idle target that owed a report when the caller started it", async () => {
    const { ports, store, calls } = await fixture({ idle: ["mid"] })
    store.set(promptKey("mid"), { at: 1_000 })

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(calls.some((call) => call.method === "synthetic")).toBe(false)
    expect(result.told).toBeUndefined()
  })

  test("a session that is not running is no error, nor is one OpenCode no longer knows; a failed interrupt is listed and the rest go on", async () => {
    const { ports } = await fixture({ idle: ["leaf1"], missing: ["leaf2"], failing: ["mid"] })

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(result.stopped.map((one) => [one.sessionID, one.outcome])).toEqual([
      ["leaf1", "idle"],
      ["leaf2", "gone"],
      ["mid", "failed"],
    ])
    expect(result.stopped[2]!.error).toBe("session.interrupt failed: boom")
    expect(stopText(result)).toContain("Those that failed may still run")
  })

  test("a session that was not running is not settled as interrupted", async () => {
    const { ports, store } = await fixture({ idle: ["leaf1"] })

    await stop(ports, "root", { sessionID: "mid" })

    expect(store.has(settledKey("leaf1"))).toBe(false)
  })

  test("cancels the messages scheduled for the stopped sessions, before interrupting any, and no others", async () => {
    const { ports, store, calls } = await fixture()
    const order: string[] = []
    const interrupt = ports.courier.session.interrupt
    ;(ports.courier.session as any).interrupt = async (input: any) => {
      order.push(`interrupt ${input.sessionID} with ${[...store.keys()].filter((key) => key.startsWith("later/")).length} left`)
      return interrupt(input)
    }
    const a = await schedule(ports.later, "mid", { message: "check", delayMinutes: 5 })
    await schedule(ports.later, "root", { message: "mine", delayMinutes: 5, sessionID: "leaf1" })
    const c = await schedule(ports.later, "root", { message: "other", delayMinutes: 5, sessionID: "side" })

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(result.cancelled).toHaveLength(2)
    expect(result.cancelled).not.toContain(c.id)
    expect(result.cancelled).toContain(a.id)
    expect([...store.keys()].filter((key) => key.startsWith("later/"))).toEqual([`later/${c.id}`])
    expect(order.every((line) => line.endsWith("with 1 left"))).toBe(true)
    void calls
  })

  test("looks again for a session started meanwhile and stops it too", async () => {
    const { ports, calls } = await fixture()
    const interrupt = ports.courier.session.interrupt
    ;(ports.courier.session as any).interrupt = async (input: any) => {
      if (input.sessionID === "mid") await childStore(ports.courier.storage as any).record(entry("late", "mid", 8))
      return interrupt(input)
    }

    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(result.stopped.map((one) => one.sessionID)).toEqual(["leaf1", "leaf2", "mid", "late"])
    expect(calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)).toContain("late")
  })

  describe("the caller", () => {
    test("may be any session above the target, not only its parent", async () => {
      const { ports } = await fixture()

      const result = await stop(ports, "root", { sessionID: "leaf2" })

      expect(result.stopped).toHaveLength(1)
    })

    test("may not be the target, a session below it, a sibling or a stranger", async () => {
      const { ports, calls } = await fixture()

      for (const caller of ["mid", "leaf1", "side", "ses_other"])
        await expect(stop(ports, caller, { sessionID: "mid" })).rejects.toThrow(`${caller} is not above mid`)

      expect(calls).toEqual([])
    })

    test("cannot stop a session courier_spawn did not start, and the top session is that", async () => {
      const { ports } = await fixture()

      await expect(stop(ports, "root", { sessionID: "root" })).rejects.toThrow("root was not started with courier_spawn")
    })
  })

  describe("with cleanup", () => {
    test("removes the worktrees of the isolated sessions, deepest first, and forgets them", async () => {
      const { ports, removed, store } = await fixture()

      const result = await stop(ports, "root", { sessionID: "mid", cleanup: true })

      expect(removed.map((input) => input.directory)).toEqual(["/wt/leaf1", "/wt/mid"])
      expect(result.cleanup).toMatchObject([
        { sessionID: "leaf1", outcome: "removed" },
        { sessionID: "mid", outcome: "removed" },
      ])
      expect(store.has("roster/root/mid")).toBe(false)
      expect(stopText(result)).toContain("Removed the worktree /wt/leaf1 of leaf1.")
    })

    test("keeps a worktree with work on no branch and lists it, as courier_cleanup does", async () => {
      const { ports, removed } = await fixture({ inspect: (directory) => (directory === "/wt/leaf1" ? { changes: ["a.ts"], commits: [] } : { changes: [], commits: [] }) })

      const result = await stop(ports, "root", { sessionID: "mid", cleanup: true })

      expect(removed.map((input) => input.directory)).toEqual(["/wt/mid"])
      expect(result.cleanup![0]).toMatchObject({ sessionID: "leaf1", outcome: "kept", changes: ["a.ts"] })
      expect(stopText(result)).toContain("Kept the worktree /wt/leaf1 of leaf1: it has 1 uncommitted change (a.ts).")
    })

    test("reports a worktree that could not be inspected, and goes on", async () => {
      const { ports, removed } = await fixture({
        inspect: (directory) => {
          if (directory === "/wt/leaf1") throw new Error("git broke")
          return { changes: [], commits: [] }
        },
      })

      const result = await stop(ports, "root", { sessionID: "mid", cleanup: true })

      expect(result.cleanup![0]).toEqual({ sessionID: "leaf1", outcome: "failed", error: "courier_cleanup failed: git broke" })
      expect(removed.map((input) => input.directory)).toEqual(["/wt/mid"])
    })

    test("leaves worktrees alone without it", async () => {
      const { ports, removed } = await fixture()

      const result = await stop(ports, "root", { sessionID: "mid" })

      expect(removed).toEqual([])
      expect(result.cleanup).toBeUndefined()
    })

    test("says so when none of them ran in a worktree of its own", async () => {
      const { ports } = await fixture()

      const result = await stop(ports, "root", { sessionID: "leaf2", cleanup: true })

      expect(stopText(result)).toContain("None of them ran in a worktree of its own.")
    })
  })
})

describe("a roster entry with native: true, written by 1.1.0 (#693)", () => {
  const stored = async () => {
    const made = await fixture({ listed: { mid: [["leaf2", 4]], root: [["mid", 1]] } })
    await childStore(made.ports.courier.storage as any).record(entry("leaf2", "mid", 4, { native: true, reports: "status" }))
    await childStore(made.ports.courier.storage as any).record(entry("mid", "root", 1, { native: true, reports: "status" }))
    return made
  }

  test("reads as it was written, the field kept and not read", async () => {
    const { ports, store } = await stored()

    expect(store.get("roster/mid/leaf2")).toMatchObject({ sessionID: "leaf2", parentID: "mid", isolated: false, native: true })
    expect(await childStore(ports.courier.storage as any).entry("mid", "leaf2")).toMatchObject({ sessionID: "leaf2", parentID: "mid", native: true })
    expect((await childStore(ports.courier.storage as any).lineage("leaf2")).map((one) => one.sessionID)).toEqual(["leaf2", "mid"])
  })

  test("lists once in courier_tree and in the panel, as the courier child it is, though OpenCode lists it under its parent too", async () => {
    const { ports, store } = await stored()
    store.set(promptKey("leaf2"), { at: 10 })

    const listing = await tree(ports.courier, "root")
    const rows = (await panel(ports.courier, "root")).rows

    expect(listing.sessions.map((one) => one.sessionID)).toEqual(["mid", "leaf1", "leaf2", "side"])
    expect(rows.map((row) => row.sessionID)).toEqual(["mid", "leaf1", "leaf2", "side"])
    for (const one of [listing.sessions[2]!, rows[2]!, listing.sessions[0]!, rows[0]!]) {
      expect(one).not.toHaveProperty("native")
      expect(one).not.toHaveProperty("subagent")
    }
    expect(listing.sessions[2]).toMatchObject({ sessionID: "leaf2", parentID: "mid", depth: 2, isolated: false, report: { owes: true } })
    expect(rows[2]).toMatchObject({ sessionID: "leaf2", parentID: "mid", depth: 2, report: { state: "owed" } })
  })

  test("reports to its parent like any child: a status settles what it owes", async () => {
    const { ports, store, calls } = await stored()
    store.set(promptKey("leaf2"), { at: 10 })

    const sent = await send(ports.courier as any, "leaf2", { sessionID: "mid", message: "all done", status: "done" })

    expect(sent).toMatchObject({ status: "done", report: true })
    expect(store.get(settledKey("leaf2"))).toMatchObject({ by: "report", status: "done" })
    expect(calls.filter((call) => call.method === "synthetic").map((call) => [call.input.sessionID, call.input.metadata])).toEqual([
      ["mid", { source: "courier", from: "leaf2", status: "done" }],
    ])
    expect((await tree(ports.courier, "root")).sessions[2]).toMatchObject({ sessionID: "leaf2", report: { owes: false, status: "done" } })
  })

  test("is stopped with its subtree, each session interrupted once, without waiting for OpenCode's own report of its end", async () => {
    const { ports, store, calls } = await stored()

    const started = Date.now()
    const result = await stop(ports, "root", { sessionID: "mid" })

    expect(Date.now() - started).toBeLessThan(SETTLE_MS)
    const order = calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)
    expect(order.slice(0, 2).sort()).toEqual(["leaf1", "leaf2"])
    expect(order.slice(2)).toEqual(["mid"])
    expect(result.stopped.map((one) => [one.sessionID, one.outcome, "subagent" in one]).sort()).toEqual([
      ["leaf1", "interrupted", false],
      ["leaf2", "interrupted", false],
      ["mid", "interrupted", false],
    ])
    for (const id of ["leaf2", "mid"]) {
      expect(store.get(settledKey(id))).toMatchObject({ by: "interrupted" })
      expect(store.has(stoppedKey(id))).toBe(true)
    }
  })

  test("can be the target of a stop, and its parent is told", async () => {
    const { ports, calls } = await stored()

    const result = await stop(ports, "root", { sessionID: "leaf2" })

    expect(result.stopped).toEqual([{ sessionID: "leaf2", title: "title leaf2", depth: 0, outcome: "interrupted" }])
    expect(result.told).toBe("mid")
    expect(calls.filter((call) => call.method === "synthetic").map((call) => call.input.text)).toEqual([expect.stringContaining(stoppedNotice("title leaf2", "root"))])
  })

  test("is cleaned up by its parent: forgotten with its report state, and from then on OpenCode's listing shows it as a subagent of that parent", async () => {
    const { ports, store } = await stored()
    store.set(promptKey("leaf2"), { at: 10 })
    store.set(settledKey("leaf2"), { at: 20, by: "report", status: "done" })

    expect(await cleanup(ports.cleanup, "mid", { sessionID: "leaf2" })).toEqual({ sessionID: "leaf2", directory: "/repo", outcome: "forgotten" })

    expect([...store.keys()].filter((key) => key.includes("leaf2"))).toEqual([])
    const listing = await tree(ports.courier, "root")
    expect(listing.sessions.map((one) => [one.sessionID, "subagent" in one])).toEqual([
      ["mid", false],
      ["leaf1", false],
      ["leaf2", true],
      ["side", false],
    ])
    expect(listing.sessions[2]).not.toHaveProperty("report")
  })
})
