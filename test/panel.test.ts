import { withInstructions } from "./fixtures/instructions.js"
import { describe, expect, test } from "bun:test"
import { cancelScheduled, schedule, scheduledFor, type LaterPorts } from "../src/scheduling/index.js"
import { DEFAULT_LIMITS, type RosterEntry } from "../src/tree/domain.js"
import { contextOf, lastTool, panel } from "../src/tree/panel.js"
import type { CleanupPorts, CourierPorts, Pending, ShownForm, StopPorts } from "../src/tree/ports.js"
import { registerTreeRpc } from "../src/tree/rpc-handlers.js"
import { treeRpc } from "../src/tree/rpc.js"
import { childStore, wakeStore } from "../src/tree/store.js"

type Session = { updated: number; idle?: number; archived?: number; outcome?: string; cost?: number; title?: string; parentID?: string; messages?: unknown[] }
type Window = { providerID: string; id: string; context: number; variants?: string[] }

function fakePorts(
  sessions: Record<string, Session>,
  pending: Record<string, Pending[]> = {},
  maxTotal = DEFAULT_LIMITS.maxTotal,
  forms: Record<string, ShownForm[]> = {},
  windows: Window[] = [],
) {
  const store = new Map<string, unknown>()
  const calls: { method: string; input: any }[] = []
  const storage = {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => void store.set(key, value),
    remove: async (key: string) => void store.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  }
  const known = (sessionID: string) => {
    const session = sessions[sessionID]
    if (!session) throw { _tag: "Session.NotFoundError", sessionID }
    return session
  }
  const ports = {
    now: () => 1_000,
    log: () => {},
    storage,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const { updated, idle, archived, outcome, cost = 0, title = `title ${sessionID}`, parentID } = known(sessionID)
        return { id: sessionID, title, cost, ...(parentID ? { parentID } : {}), ...(outcome ? { outcome } : {}), location: { directory: "/repo" }, time: { created: 1, updated, ...(idle !== undefined ? { idle } : {}), ...(archived !== undefined ? { archived } : {}) } }
      },
      context: async ({ sessionID }: { sessionID: string }) => known(sessionID).messages ?? [],
      ...withInstructions(),
      interrupt: async (input: { sessionID: string }) => {
        calls.push({ method: "interrupt", input })
        return { interrupted: known(input.sessionID).idle === undefined }
      },
      synthetic: async (input: unknown) => {
        calls.push({ method: "synthetic", input })
        return { id: "msg" }
      },
    },
    pending: async (sessionID: string) => pending[sessionID] ?? [],
    forms: async (sessionID: string) => forms[sessionID] ?? [],
    models: async () => windows.map((window) => ({ variants: [], ...window })),
    limits: { ...DEFAULT_LIMITS, maxTotal },
  } as unknown as CourierPorts
  return { ports, store, calls }
}

const entry = (sessionID: string, parentID: string, more: Partial<RosterEntry> = {}): RosterEntry => ({
  sessionID,
  parentID,
  title: `entry ${sessionID}`,
  directory: "/repo",
  isolated: false,
  createdAt: 900,
  reports: "status",
  ...more,
})

const tool = (name: string, created: number, ran?: number) => ({
  type: "tool",
  id: `call_${name}`,
  name,
  state: { status: "completed", input: {}, content: [{ type: "text", text: "" }] },
  time: { created, ...(ran ? { ran } : {}) },
})

const assistant = (...content: unknown[]) => ({ type: "assistant", id: "msg", time: { created: 1 }, content })

describe("lastTool", () => {
  test("is the last tool call of the last assistant message that made one, when it ran", () => {
    const messages = [
      assistant(tool("read", 10, 11), tool("shell", 20, 22)),
      assistant({ type: "text", text: "thinking" }),
      { type: "user", id: "u", time: { created: 30 } },
    ]
    expect(lastTool(messages as any)).toEqual({ name: "shell", at: 22 })
    expect(lastTool([assistant(tool("glob", 40))] as any)).toEqual({ name: "glob", at: 40 })
    expect(lastTool([assistant({ type: "text", text: "hi" })] as any)).toBeUndefined()
  })
})

const reply = (tokens: Record<string, any> | undefined, model = { providerID: "mock", id: "small" }) => ({
  type: "assistant",
  id: "msg",
  model,
  time: { created: 1 },
  content: [],
  ...(tokens ? { tokens } : {}),
})
const usage = (input: number, output = 0, read = 0, write = 0) => ({ input, output, reasoning: 0, cache: { read, write } })
const SMALL = { providerID: "mock", id: "small", context: 1_000 }

describe("contextOf", () => {
  test("is the last message with usage over its model's window, as OpenCode's session view reads it", () => {
    const messages = [reply(usage(900)), reply(usage(100, 50, 200, 50))]
    expect(contextOf(messages as any, [SMALL])).toBe(0.4)
    expect(contextOf([...messages, reply(undefined)] as any, [SMALL])).toBe(0.4)
  })

  test("counts from the last completed compaction on", () => {
    const compaction = (status: string) => ({ type: "compaction", id: "c", status })
    expect(contextOf([reply(usage(900)), compaction("completed")] as any, [SMALL])).toBeUndefined()
    expect(contextOf([reply(usage(900)), compaction("completed"), reply(usage(100))] as any, [SMALL])).toBe(0.1)
    expect(contextOf([reply(usage(900)), compaction("running")] as any, [SMALL])).toBe(0.9)
  })

  test("is none without usage, with all-zero usage, or without a known window for the message's model", () => {
    expect(contextOf([] as any, [SMALL])).toBeUndefined()
    expect(contextOf([reply(usage(0))] as any, [SMALL])).toBeUndefined()
    expect(contextOf([reply(usage(100))] as any, [])).toBeUndefined()
    expect(contextOf([reply(usage(100))] as any, [{ ...SMALL, context: 0 }])).toBeUndefined()
    expect(contextOf([reply(usage(100), { providerID: "mock", id: "other" })] as any, [SMALL])).toBeUndefined()
  })
})

describe("panel", () => {
  test("carries the panel's own session as its top row, at depth 0, made of OpenCode's info when it was not spawned", async () => {
    const { ports } = fakePorts({ ses_root: { updated: 9, idle: 9, title: "Root", cost: 0.5 }, ses_a: { updated: 5, idle: 5 } })
    await childStore(ports.storage).record(entry("ses_a", "ses_root"))

    const { top, rows } = await panel(ports, "ses_root")
    expect(rows.map((row) => row.sessionID)).toEqual(["ses_a"])
    expect(top).toEqual({ sessionID: "ses_root", parentID: "", title: "Root", depth: 0, state: "idle", isolated: false, created: 1, idle: 9, cost: 0.5, waits: [] })
  })

  test("a spawned top row keeps its roster entry's parent and how it was started, and what it asks the person", async () => {
    const asks: Pending = { type: "permission", requestID: "per_1", action: "shell", resources: ["ls"] }
    const { ports } = fakePorts({ ses_mid: { updated: 5 }, ses_leaf: { updated: 5, idle: 5 } }, { ses_mid: [asks] })
    await childStore(ports.storage).record(entry("ses_mid", "ses_root", { model: "mock/large" }))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid"))

    const { top } = await panel(ports, "ses_mid")
    expect(top).toMatchObject({ sessionID: "ses_mid", parentID: "ses_root", depth: 0, state: "waiting", model: "mock/large" })
    expect(top?.waits).toEqual([{ type: "permission", action: "shell", resources: ["ls"] }])
  })

  test("has no top row for a session OpenCode does not know", async () => {
    const { ports } = fakePorts({})
    expect(await panel(ports, "ses_nowhere")).not.toHaveProperty("top")
  })

  test("carries a row's context use, and leaves it out when the model's window is unknown", async () => {
    const sessions = { ses_a: { updated: 5, idle: 5, messages: [reply(usage(250))] } }
    const known = fakePorts(sessions, {}, undefined, {}, [SMALL])
    await childStore(known.ports.storage).record(entry("ses_a", "ses_root"))
    expect((await panel(known.ports, "ses_root")).rows[0]?.context).toBe(0.25)
    const unknown = fakePorts(sessions)
    await childStore(unknown.ports.storage).record(entry("ses_a", "ses_root"))
    const rows = (await panel(unknown.ports, "ses_root")).rows
    expect(rows).toHaveLength(1)
    expect("context" in rows[0]!).toBe(false)
  })

  test("reads each session under the root, in the order a tree is drawn, with what it does, its report and its last tool call", async () => {
    const { ports } = fakePorts(
      {
        ses_mid: { updated: 5, cost: 0.25, title: "Mid", messages: [assistant(tool("courier_spawn", 950, 951))] },
        ses_leaf: { updated: 5, idle: 5 },
        ses_ask: { updated: 5, idle: 5 },
      },
      {
        ses_ask: [
          { type: "permission", requestID: "per_1", action: "shell", resources: ["echo hi"] },
          { type: "question", requestID: "que_1", questions: [{ question: "Which?", header: "Pick", options: [] }] },
        ],
      },
    )
    const children = childStore(ports.storage)
    await children.record(entry("ses_mid", "ses_root"))
    await children.record(entry("ses_ask", "ses_root", { isolated: true, model: "mock/small#high" }))
    await children.record(entry("ses_leaf", "ses_mid"))
    await children.prompted("ses_mid", 900)
    await children.prompted("ses_leaf", 900)
    await children.settled("ses_leaf", "report", 960, "done")

    expect(await panel(ports, "ses_root")).toEqual({
      rows: [
        {
          sessionID: "ses_mid",
          parentID: "ses_root",
          title: "Mid",
          depth: 1,
          state: "running",
          report: { state: "owed", progressed: false },
          isolated: false,
          created: 1,
          cost: 0.25,
          tool: { name: "courier_spawn", at: 951 },
          waits: [],
        },
        {
          sessionID: "ses_leaf",
          parentID: "ses_mid",
          title: "title ses_leaf",
          depth: 2,
          state: "idle",
          report: { state: "reported", status: "done", progressed: false },
          isolated: false,
          created: 1,
          idle: 5,
          cost: 0,
          waits: [],
        },
        {
          sessionID: "ses_ask",
          parentID: "ses_root",
          title: "title ses_ask",
          depth: 1,
          state: "waiting",
          isolated: true,
          model: "mock/small#high",
          created: 1,
          idle: 5,
          cost: 0,
          waits: [
            { type: "permission", action: "shell", resources: ["echo hi"] },
            { type: "question", question: "Which?" },
          ],
        },
      ],
    })
  })

  test("names a turn that ended without a report and a session OpenCode no longer knows, and no group of an earlier release", async () => {
    const { ports } = fakePorts({ ses_failed: { updated: 5, idle: 5, outcome: "failed" }, ses_held: { updated: 5, idle: 5 } })
    const children = childStore(ports.storage)
    for (const sessionID of ["ses_failed", "ses_held", "ses_gone"]) {
      await children.record(entry(sessionID, "ses_root", { group: "pair" }))
      await ports.storage.set(`group/ses_root/pair/${sessionID}`, { title: sessionID, joinedAt: 900 })
      await children.prompted(sessionID, 900)
    }
    await children.settled("ses_failed", "failed", 950)
    await children.settled("ses_held", "report", 950, "partial")
    await ports.storage.set("group/ses_root/pair/ses_held", { title: "ses_held", joinedAt: 900, report: { at: 950, status: "partial", message: "Half" } })

    const { rows } = await panel(ports, "ses_root")
    expect(rows.map(({ sessionID, state, outcome, report }) => ({ sessionID, state, outcome, report }))).toEqual([
      { sessionID: "ses_failed", state: "idle", outcome: "failed", report: { state: "ended", progressed: false } },
      { sessionID: "ses_held", state: "idle", outcome: undefined, report: { state: "reported", status: "partial", progressed: false } },
      { sessionID: "ses_gone", state: "gone", outcome: undefined, report: { state: "owed", progressed: false } },
    ])
    for (const row of rows) expect(row).not.toHaveProperty("group")
    expect(rows[2]).not.toHaveProperty("cost")
    expect(rows[2]!.title).toBe("entry ses_gone")
  })

  test("carries when a provider limit lifts on the failed row, until it has passed, the child is prompted again or it is stopped (#353)", async () => {
    const sessions = Object.fromEntries(["ses_limited", "ses_lifted", "ses_retried", "ses_stopped", "ses_plain"].map((id) => [id, { updated: 5, idle: 5, outcome: "failed" }]))
    const { ports } = fakePorts(sessions)
    const children = childStore(ports.storage)
    for (const sessionID of Object.keys(sessions)) {
      await children.record(entry(sessionID, "ses_root"))
      await children.prompted(sessionID, 900)
    }
    await children.settled("ses_limited", "failed", 950, undefined, 600_950)
    await children.settled("ses_lifted", "failed", 950, undefined, 999)
    await children.settled("ses_retried", "failed", 950, undefined, 600_950)
    await children.prompted("ses_retried", 960)
    await children.settled("ses_stopped", "failed", 950, undefined, 600_950)
    await children.stopped("ses_stopped", 955)
    await children.settled("ses_plain", "failed", 950)

    const { rows } = await panel(ports, "ses_root")
    expect(Object.fromEntries(rows.map((row) => [row.sessionID, row.resumes]))).toEqual({
      ses_limited: 600_950,
      ses_lifted: undefined,
      ses_retried: undefined,
      ses_stopped: undefined,
      ses_plain: undefined,
    })
    expect(rows.find((row) => row.sessionID === "ses_limited")).toMatchObject({ state: "idle", outcome: "failed" })
  })

  test("reads a session that reported and was archived since as idle, with its last turn's end, not as running (#324)", async () => {
    const { ports } = fakePorts({ ses_archived: { updated: 9, idle: 5, archived: 9, messages: [assistant(), { type: "idle" }] } })
    const children = childStore(ports.storage)
    await children.record(entry("ses_archived", "ses_root"))
    await children.prompted("ses_archived", 900)
    await children.settled("ses_archived", "report", 950, "done")

    const { rows } = await panel(ports, "ses_root")

    expect(rows.map(({ state, idle, report }) => ({ state, idle, report }))).toEqual([
      { state: "idle", idle: 5, report: { state: "reported", status: "done", progressed: false } },
    ])
  })

  test("reads one renamed or switched since as idle, one whose step a shutdown cut off since that step ended, still owing its report, and one a decline ended since its idle time, owing none (#326)", async () => {
    const interrupted = { ...assistant(), time: { created: 6, completed: 8 }, error: { type: "aborted", message: "Step interrupted" } }
    const { ports } = fakePorts({
      ses_renamed: { updated: 9, idle: 5, messages: [assistant(), { type: "idle" }, { type: "model-switched" }] },
      ses_cut: { updated: 9, idle: 5, messages: [{ type: "idle" }, { type: "synthetic" }, interrupted] },
      ses_declined: { updated: 9, idle: 9, messages: [{ type: "idle" }, { type: "synthetic" }, interrupted, { type: "idle" }] },
    })
    const children = childStore(ports.storage)
    for (const child of ["ses_renamed", "ses_cut", "ses_declined"]) {
      await children.record(entry(child, "ses_root"))
      await children.prompted(child, 900)
    }
    await children.settled("ses_renamed", "report", 950, "done")
    await children.settled("ses_declined", "interrupted", 960)

    const { rows } = await panel(ports, "ses_root")

    expect(rows.map(({ sessionID, state, idle, report }) => ({ sessionID, state, idle, report }))).toEqual([
      { sessionID: "ses_renamed", state: "idle", idle: 5, report: { state: "reported", status: "done", progressed: false } },
      { sessionID: "ses_cut", state: "idle", idle: 8, report: { state: "owed", progressed: false } },
      { sessionID: "ses_declined", state: "idle", idle: 9, report: { state: "ended", progressed: false } },
    ])
  })

  test("reads one archived while its turn runs on between two steps as running, with the form it shows (#324)", async () => {
    const { ports } = fakePorts(
      { ses_turn: { updated: 9, idle: 5, archived: 9, messages: [{ type: "idle" }, { type: "user" }, assistant()] } },
      {},
      DEFAULT_LIMITS.maxTotal,
      { ses_turn: [{ id: "frm_1", title: "Web Search" }] },
    )
    await childStore(ports.storage).record(entry("ses_turn", "ses_root"))

    const { rows } = await panel(ports, "ses_root")

    expect(rows.map(({ state, idle, waits }) => ({ state, idle, waits }))).toEqual([{ state: "waiting", idle: undefined, waits: [{ type: "form", title: "Web Search" }] }])
  })

  test("marks a stalled session stalled, since its oldest message woken again in vain was enqueued, and the root's own stall", async () => {
    const { ports } = fakePorts({ ses_stalled: { updated: 9, idle: 5 }, ses_root: { updated: 9, idle: 5 } })
    await childStore(ports.storage).record(entry("ses_stalled", "ses_root"))
    const wakes = wakeStore(ports.storage)
    const stalled = { text: "report", running: false, rewoken: 7, stalled: 8 }
    await wakes.put({ sessionID: "ses_stalled", inboxID: "msg_2", at: 6, ...stalled })
    await wakes.put({ sessionID: "ses_stalled", inboxID: "msg_1", at: 4, ...stalled })

    const tree = await panel(ports, "ses_root")
    expect(tree.rows.map(({ state, stalled }) => ({ state, stalled }))).toEqual([{ state: "stalled", stalled: 4 }])
    expect(tree).not.toHaveProperty("stalled")
    await wakes.put({ sessionID: "ses_root", inboxID: "msg_3", at: 3, ...stalled })
    const own = await panel(ports, "ses_root")
    expect(own.stalled).toBe(3)
    expect(own.top).toMatchObject({ sessionID: "ses_root", state: "stalled", stalled: 3 })
  })

  test("says a running session showing a form waits, one line per form after its requests, and not an idle one's form, whose withdrawal was missed", async () => {
    const { ports } = fakePorts(
      { ses_form: { updated: 5 }, ses_both: { updated: 5 }, ses_stale: { updated: 5, idle: 5 } },
      { ses_both: [{ type: "permission", requestID: "per_1", action: "websearch", resources: ["*"] }] },
      DEFAULT_LIMITS.maxTotal,
      {
        ses_form: [{ id: "frm_1", title: "Web Search" }, { id: "frm_2", title: "Choose a web search provider" }],
        ses_both: [{ id: "frm_3", title: "Web Search" }],
        ses_stale: [{ id: "frm_4", title: "Web Search" }],
      },
    )
    for (const sessionID of ["ses_form", "ses_both", "ses_stale"]) await childStore(ports.storage).record(entry(sessionID, "ses_root"))

    const { rows } = await panel(ports, "ses_root")
    expect(rows.map(({ sessionID, state, waits }) => ({ sessionID, state, waits }))).toEqual([
      {
        sessionID: "ses_form",
        state: "waiting",
        waits: [
          { type: "form", title: "Web Search" },
          { type: "form", title: "Choose a web search provider" },
        ],
      },
      {
        sessionID: "ses_both",
        state: "waiting",
        waits: [
          { type: "permission", action: "websearch", resources: ["*"] },
          { type: "form", title: "Web Search" },
        ],
      },
      { sessionID: "ses_stale", state: "idle", waits: [] },
    ])
  })

  test("adds OpenCode's subagents under the session that started them, marked subagent, with what they do and cost, and no report (#438)", async () => {
    const { ports } = fakePorts({
      ses_root: { updated: 5, idle: 5 },
      ses_a: { updated: 5, idle: 5 },
      ses_sub: { updated: 9, idle: 5, cost: 0.25, title: "Search the docs", messages: [assistant(tool("grep", 3))] },
    })
    await childStore(ports.storage).record(entry("ses_a", "ses_root"))
    ;(ports.session as any).list = async ({ parentID }: { parentID: string }) => ({
      data: parentID === "ses_a" ? [{ id: "ses_sub", parentID, title: "Search the docs", location: { directory: "/repo" }, time: { created: 950, updated: 9 } }] : [],
      cursor: {},
    })

    const tree = await panel(ports, "ses_root")

    expect(tree.rows.map((row) => [row.sessionID, row.parentID, row.depth, row.subagent ?? false])).toEqual([
      ["ses_a", "ses_root", 1, false],
      ["ses_sub", "ses_a", 2, true],
    ])
    const sub = tree.rows[1]!
    expect(sub).toMatchObject({ title: "Search the docs", state: "running", isolated: false, cost: 0.25, tool: { name: "grep", at: 3 }, created: 1 })
    expect(sub).not.toHaveProperty("report")
    expect(sub).not.toHaveProperty("group")
  })

  test("marks a session courier_stop stopped since its last prompt, and not one prompted again", async () => {
    const { ports } = fakePorts({ ses_stopped: { updated: 5, idle: 5, outcome: "interrupted" }, ses_again: { updated: 5, idle: 5 }, ses_plain: { updated: 5, idle: 5 } })
    const children = childStore(ports.storage)
    for (const sessionID of ["ses_stopped", "ses_again", "ses_plain"]) {
      await children.record(entry(sessionID, "ses_root"))
      await children.prompted(sessionID, 900)
    }
    await children.stopped("ses_stopped", 950)
    await children.stopped("ses_again", 950)
    await children.prompted("ses_again", 960)

    const { rows } = await panel(ports, "ses_root")
    const stopped = (id: string) => rows.find((row) => row.sessionID === id)!.stopped
    expect([stopped("ses_stopped"), stopped("ses_again"), stopped("ses_plain")]).toEqual([true, undefined, undefined])
    expect(rows.find((row) => row.sessionID === "ses_again")).not.toHaveProperty("stopped")
  })

  test("names the root of the tree the session is in, through courier_spawn and OpenCode's own children alike, and none at the root, through a cycle of either or both", async () => {
    const { ports } = fakePorts({
      ses_top: { updated: 5, idle: 5 },
      ses_root: { updated: 5, idle: 5, parentID: "ses_top" },
      ses_mid: { updated: 5, idle: 5 },
      ses_leaf: { updated: 5, idle: 5 },
      ses_sub: { updated: 5, idle: 5, parentID: "ses_leaf" },
      ses_loop: { updated: 5, idle: 5, parentID: "ses_loop" },
      ses_t: { updated: 5, idle: 5, parentID: "ses_y" },
      ses_y: { updated: 5, idle: 5 },
    })
    await childStore(ports.storage).record(entry("ses_mid", "ses_root"))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid"))
    await childStore(ports.storage).record(entry("ses_y", "ses_t"))

    expect(await panel(ports, "ses_top")).not.toHaveProperty("root")
    expect((await panel(ports, "ses_leaf")).root).toBe("ses_top")
    expect((await panel(ports, "ses_sub")).root).toBe("ses_top")
    expect((await panel(ports, "ses_root")).root).toBe("ses_top")
    expect(await panel(ports, "ses_loop")).not.toHaveProperty("root")
    expect((await panel(ports, "ses_y")).root).toBe("ses_t")
    expect(await panel(ports, "ses_nowhere")).not.toHaveProperty("root")
  })

  test("is empty for a session that started none, and lists at most maxTotal sessions: the live ones first, then the newest, counting the rest", async () => {
    const { ports } = fakePorts(
      { ses_a: { updated: 5, idle: 5 }, ses_b: { updated: 5, idle: 5 }, ses_c: { updated: 5, idle: 5 }, ses_d: { updated: 9, idle: 5 } },
      { ses_d: [{ type: "permission", requestID: "per_1", action: "shell", resources: ["echo hi"] }] },
      2,
    )
    for (const [index, child] of ["ses_a", "ses_b", "ses_c", "ses_d"].entries())
      await childStore(ports.storage).record(entry(child, "ses_root", { createdAt: 900 + index }))

    expect(await panel(ports, "ses_none")).toEqual({ rows: [] })
    const read = await panel(ports, "ses_root")
    expect(read.rows.map((row) => [row.sessionID, row.state])).toEqual([["ses_c", "idle"], ["ses_d", "waiting"]])
    expect(read.truncated).toBe(2)
    ;(ports as any).limits = { ...DEFAULT_LIMITS, maxTotal: 1 }
    expect((await panel(ports, "ses_root")).rows.map((row) => row.sessionID)).toEqual(["ses_d"])
  })
})

async function registered(sessions: Record<string, Session>) {
  const { ports, calls } = fakePorts(sessions)
  let next = 0
  const later = { storage: ports.storage, session: ports.session, now: () => 1_000, newID: () => `later_${++next}`, log: () => {} } as unknown as LaterPorts
  const cleanup: CleanupPorts = {
    session: withInstructions(),
    storage: ports.storage,
    worktree: { remove: async (input: unknown) => void calls.push({ method: "remove", input }) } as unknown as CleanupPorts["worktree"],
    projectID: "prj",
    inspect: async () => ({ changes: [], commits: [] }),
    now: () => 1_000,
  }
  const stopPorts = {
    courier: ports,
    cancelScheduled: (sessionID: string) => cancelScheduled(later, sessionID),
    scheduledFor: async (sessionID: string) => (await scheduledFor(ports.storage, sessionID)).map((one) => one.id),
    cleanup,
  } as unknown as StopPorts
  let handlers: any
  await registerTreeRpc({ register: async (_definition: unknown, given: unknown) => ((handlers = given), {} as any) } as any, stopPorts)
  return { ports, calls, handlers, later }
}

const rejected = { error: (_type: string, message: string) => Promise.reject(new Error(message)) }
const told = (calls: { method: string; input: any }[], sessionID: string) => calls.filter((call) => call.method === "synthetic" && call.input.sessionID === sessionID).map((call) => call.input)

describe("the tree's RPC", () => {
  test("tree serves the panel's rows", async () => {
    const { ports, handlers } = await registered({ ses_a: { updated: 5, idle: 5 } })
    await childStore(ports.storage).record(entry("ses_a", "ses_root"))
    expect((await handlers.tree({ sessionID: "ses_root" })).rows.map((row: any) => row.sessionID)).toEqual(["ses_a"])
  })

  test("stop stops a session and those under it as courier_stop called from `by`, deepest first, and tells `by`, its parent, without waking it (#705)", async () => {
    const { ports, calls, handlers, later } = await registered({ ses_mid: { updated: 5 }, ses_leaf: { updated: 5 } })
    await childStore(ports.storage).record(entry("ses_mid", "ses_root"))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid"))
    await schedule(later, "ses_root", { message: "check on ses_mid", delayMinutes: 5 })
    await schedule(later, "ses_mid", { message: "check on ses_leaf", delayMinutes: 5 })

    expect(await handlers.stop({ sessionID: "ses_mid", by: "ses_root" }, rejected)).toEqual({
      stopped: [
        { sessionID: "ses_leaf", title: "entry ses_leaf", outcome: "interrupted" },
        { sessionID: "ses_mid", title: "entry ses_mid", outcome: "interrupted" },
      ],
      cancelled: 1,
    })
    expect(calls.filter((call) => call.method === "interrupt").map((call) => call.input.sessionID)).toEqual(["ses_leaf", "ses_mid"])
    expect(calls.filter((call) => call.method === "synthetic").map((call) => call.input.sessionID)).toEqual(["ses_root"])
    const [note] = told(calls, "ses_root")
    expect(note).toMatchObject({
      description: "You stopped entry ses_mid",
      metadata: { source: "courier", from: "ses_mid", ended: "stopped", by: "person", resume: false },
      delivery: "steer",
      resume: false,
    })
    expect(note.text).toStartWith('<courier from="ses_mid" ended="stopped" by="person">')
    expect(note.text).toContain('The person stopped "entry ses_mid" from the /courier tree panel, together with the 1 session under it. 2 running turns were interrupted. 1 message scheduled for them was cancelled.')
    expect(note.text).toContain("You started it, and it will not report back.")
    expect(note.text).toContain("Messages scheduled for you with courier_later are left as they are: later_1.")
    expect(note.text).not.toContain("was told")
    expect(await scheduledFor(ports.storage, "ses_root")).toHaveLength(1)
  })

  test("stop of a session further down tells its parent as courier_stop does, and `by` once, without waking it (#705)", async () => {
    const { ports, calls, handlers } = await registered({ ses_mid: { updated: 5 }, ses_leaf: { updated: 5 } })
    await childStore(ports.storage).record(entry("ses_mid", "ses_root"))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid"))

    await handlers.stop({ sessionID: "ses_leaf", by: "ses_root" }, rejected)

    expect(calls.filter((call) => call.method === "synthetic").map((call) => call.input.sessionID).sort()).toEqual(["ses_mid", "ses_root"])
    const [parent] = told(calls, "ses_mid")
    expect(parent.text).toContain("was stopped by ses_root, a session above you")
    expect(parent).not.toHaveProperty("resume")
    const [note] = told(calls, "ses_root")
    expect(note).toMatchObject({ description: "You stopped entry ses_leaf", resume: false, metadata: { by: "person", resume: false } })
    expect(note.text).toContain('The person stopped "entry ses_leaf" from the /courier tree panel. 1 running turn was interrupted.')
    expect(note.text).toContain("ses_mid, which started it, was told.")
    expect(note.text).not.toContain("You started it")
    expect(note.text).not.toContain("courier_later")
  })

  test("stop that interrupted nothing still tells `by` what it stopped, and what its own child left owed (#705)", async () => {
    const { ports, calls, handlers } = await registered({ ses_done: { updated: 5, idle: 5 }, ses_owes: { updated: 5, idle: 5 } })
    const children = childStore(ports.storage)
    await children.record(entry("ses_done", "ses_root"))
    await children.record(entry("ses_owes", "ses_root"))
    await children.prompted("ses_done", 900)
    await children.settled("ses_done", "report", 950, "done")
    await children.prompted("ses_owes", 900)

    expect(await handlers.stop({ sessionID: "ses_done", by: "ses_root" }, rejected)).toEqual({
      stopped: [{ sessionID: "ses_done", title: "entry ses_done", outcome: "idle" }],
      cancelled: 0,
    })
    await handlers.stop({ sessionID: "ses_owes", by: "ses_root" }, rejected)

    const [done, owes] = told(calls, "ses_root")
    expect(calls.filter((call) => call.method === "synthetic")).toHaveLength(2)
    expect(done.text).toContain('The person stopped "entry ses_done" from the /courier tree panel. Nothing was running.\nYou started it, and it owed you no report.')
    expect(done.text).not.toContain("cancelled")
    expect(owes.text).toContain("still owed you a report, so it counts toward maxChildren and maxTotal until it reports or you drop it with courier_cleanup")
    expect([done.resume, owes.resume]).toEqual([false, false])
  })

  test("stop names the stopped session in the root's transcript line by its title on one line, clipped (#705)", async () => {
    const { ports, calls, handlers } = await registered({ ses_long: { updated: 5 } })
    await childStore(ports.storage).record(entry("ses_long", "ses_root", { title: `Fix the login\n  bug ${"x".repeat(80)}` }))

    await handlers.stop({ sessionID: "ses_long", by: "ses_root" }, rejected)

    const [note] = told(calls, "ses_root")
    expect(note.description).toBe(`You stopped Fix the login bug ${"x".repeat(41)}…`)
  })

  test("stop refuses, as its declared error, what courier_stop would refuse", async () => {
    const { ports, handlers } = await registered({ ses_a: { updated: 5 } })
    await childStore(ports.storage).record(entry("ses_a", "ses_root"))
    const error = (type: string, message: string, data: unknown) => ({ type, message, data })

    expect(await handlers.stop({ sessionID: "ses_a", by: "ses_other" }, { error })).toEqual({
      type: "refused",
      message: expect.stringContaining("ses_other is not above ses_a"),
      data: {},
    })
    expect(await handlers.stop({ sessionID: "ses_unknown", by: "ses_root" }, { error })).toMatchObject({ type: "refused" })
  })

  test("cleanup forgets a session as courier_cleanup called from its own parent, when `by` is above it", async () => {
    const { ports, calls, handlers } = await registered({})
    await childStore(ports.storage).record(entry("ses_mid", "ses_root"))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid", { isolated: true, directory: "/wt/leaf" }))
    const error = (type: string, message: string, data: unknown) => ({ type, message, data })

    expect(await handlers.cleanup({ sessionID: "ses_leaf", by: "ses_root" }, { error })).toEqual({ outcome: "removed" })
    expect(calls.filter((call) => call.method === "remove").map((call) => call.input.directory)).toEqual(["/wt/leaf"])
    expect(await childStore(ports.storage).entry("ses_mid", "ses_leaf")).toBeUndefined()
    expect(await handlers.cleanup({ sessionID: "ses_mid", by: "ses_root" }, { error })).toEqual({ outcome: "forgotten" })
    expect(await childStore(ports.storage).entry("ses_root", "ses_mid")).toBeUndefined()
  })

  test("cleanup refuses a `by` that is not above the target, and a session not on the roster, and forgets nothing", async () => {
    const { ports, calls, handlers } = await registered({})
    await childStore(ports.storage).record(entry("ses_mid", "ses_root"))
    await childStore(ports.storage).record(entry("ses_leaf", "ses_mid", { isolated: true, directory: "/wt/leaf" }))
    const error = (type: string, message: string, data: unknown) => ({ type, message, data })

    for (const by of ["ses_other", "ses_leaf"])
      expect(await handlers.cleanup({ sessionID: "ses_leaf", by }, { error })).toEqual({
        type: "refused",
        message: expect.stringContaining(`${by} is not above ses_leaf`),
        data: {},
      })
    expect(await handlers.cleanup({ sessionID: "ses_unknown", by: "ses_root" }, { error })).toMatchObject({ type: "refused" })
    expect(calls.filter((call) => call.method === "remove")).toEqual([])
    expect(await childStore(ports.storage).entry("ses_mid", "ses_leaf")).toBeDefined()
  })

  test("cleanup refuses a session OpenCode still has, or cannot say it lost, and forgets nothing", async () => {
    const { ports, calls, handlers } = await registered({ ses_leaf: { updated: 5 } })
    await childStore(ports.storage).record(entry("ses_leaf", "ses_root", { isolated: true, directory: "/wt/leaf" }))
    const error = (type: string, message: string, data: unknown) => ({ type, message, data })

    expect(await handlers.cleanup({ sessionID: "ses_leaf", by: "ses_root" }, { error })).toEqual({
      type: "refused",
      message: "ses_leaf is still known to OpenCode: only a gone session is forgotten here.",
      data: {},
    })
    ;(ports.session as any).get = async () => Promise.reject(new Error("connection reset"))
    expect(await handlers.cleanup({ sessionID: "ses_leaf", by: "ses_root" }, { error })).toMatchObject({ type: "refused", message: expect.stringContaining("connection reset") })
    expect(calls.filter((call) => call.method === "remove")).toEqual([])
    expect(await childStore(ports.storage).entry("ses_root", "ses_leaf")).toBeDefined()
  })
})

test("the tree, stop and cleanup methods' schemas take a session, stop a caller too, and a kept worktree its reason", async () => {
  const { tree, stop, cleanup } = treeRpc.methods
  expect((await tree.input["~standard"].validate({ sessionID: "ses_root" })).issues).toBeUndefined()
  expect((await tree.output["~standard"].validate({ rows: [] })).issues).toBeUndefined()
  expect((await stop.input["~standard"].validate({ sessionID: "ses_a" })).issues).toBeDefined()
  expect((await stop.input["~standard"].validate({ sessionID: "ses_a", by: "ses_root" })).issues).toBeUndefined()
  expect((await stop.output["~standard"].validate({ stopped: [], cancelled: -1 })).issues).toBeDefined()
  expect((await cleanup.output["~standard"].validate({ outcome: "kept" })).issues).toBeDefined()
  expect((await cleanup.output["~standard"].validate({ outcome: "kept", reason: "1 uncommitted change (a)" })).issues).toBeUndefined()
  expect((await cleanup.output["~standard"].validate({ outcome: "removed" })).issues).toBeUndefined()
})
