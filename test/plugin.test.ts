import { afterEach, expect, spyOn, test } from "bun:test"
import { Schema } from "effect"
import plugin, { courier } from "../src/index.js"
import { hub, OWNER_KEY, SERVER } from "../src/platform/hub.js"
import { depthRefusal, outsideDirectoryRefusal, pushTitle, relativeDirectoryRefusal } from "../src/tree/text.js"
import { SKILL_ID } from "../src/kernel/protocol.js"
import { SKILL_CONTENT, SKILL_DESCRIPTION } from "../src/skill.js"
import { builtVersions } from "../src/platform/version.js"
import type { QuestionPorts } from "../src/person/question/index.js"
import { shared as relayState } from "../src/person/question/shared.js"
import { withInstructions } from "./fixtures/instructions.js"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function fakeEvents() {
  const waiting: Array<(event: unknown) => void> = []
  const queued: unknown[] = []
  const counted = { subscriptions: 0 }
  return {
    counted,
    emit: (event: unknown) => (waiting.length ? waiting.shift()!(event) : void queued.push(event)),
    subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      counted.subscriptions++
      const stopped = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined)))
      while (!signal.aborted) {
        const event = queued.length ? queued.shift() : await Promise.race([new Promise((resolve) => waiting.push(resolve)), stopped])
        if (event !== undefined) yield event
      }
    },
  }
}

const pinned = { name: "opencode", version: builtVersions().opencode, channel: "latest" }

async function setUp(
  stored: Record<string, unknown> = {},
  options?: Record<string, unknown>,
  permissions: any[] = [],
  app: { name: string; version: string; channel: string } = pinned,
  hold: Promise<unknown> = Promise.resolve(),
  overrides: Record<string, unknown> = {},
) {
  const store = new Map(Object.entries(stored))
  const tools = new Map<string, any>()
  const skills = new Map<string, any>()
  const rpcs = new Map<string, { definition: any; handlers: any }>()
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const calls: { method: string; input: any }[] = []
  const record = (method: string, result: unknown) => async (input: any) => {
    calls.push({ method, input })
    return result
  }
  const events = fakeEvents()
  let declines: Error | undefined
  const ctx = {
    app,
    options,
    event: { subscribe: events.subscribe },
    agent: { get: record("agent.get", { data: { id: "build" } }) },
    location: { directory: "/repo", project: { id: "proj_1" } },
    model: { list: async () => ({ data: [] }), default: async () => ({ data: null }) },
    session: {
      ...withInstructions(),
      create: record("session.create", { id: "ses_child", location: { directory: "/repo" } }),
      prompt: record("session.prompt", { id: "msg_1" }),
      synthetic: record("session.synthetic", { id: "msg_2" }),
      get: async (input: any) => {
        calls.push({ method: "session.get", input })
        return { id: input.sessionID, time: { created: 1, updated: 2 } }
      },
      context: record("session.context", []),
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        if (overrides.refusesHook === name) throw new Error(`Unknown hook: ${name}`)
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
    },
    experimental: {
      push: {
        hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
          hooks.set(`push.${name}`, callback)
          return { dispose: async () => {} }
        },
      },
    },
    worktree: {
      create: record("worktree.create", { directory: "/wt" }),
      remove: record("worktree.remove", undefined),
    },
    permission: {
      list: async ({ sessionID }: { sessionID: string }) => permissions.filter((item) => item.sessionID === sessionID),
      get: async ({ requestID }: { requestID: string }) => {
        const found = permissions.find((item) => item.id === requestID)
        if (!found) throw new Error(`Permission request not found: ${requestID}`)
        return found
      },
      reply: async (input: any) => {
        calls.push({ method: "permission.reply", input })
        permissions.splice(permissions.findIndex((item) => item.id === input.requestID), 1)
      },
      assert: async (input: any) => {
        calls.push({ method: "permission.assert", input })
        if (declines) throw declines
      },
    },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => {
        if (!prefix.startsWith("later/")) await hold
        return { entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (tool: any) => tools.set(tool.name, tool) })
        return { dispose: async () => {} }
      },
    },
    skill: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (skill: any) => skills.set(skill.id, skill) })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async (definition: any, handlers: any) => {
        rpcs.set(definition.id, { definition, handlers })
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
  }
  const cleanup = await courier().setup({ ...ctx, ...overrides } as any)
  if (cleanup) cleanups.push(cleanup)
  return {
    tools,
    skills,
    rpcs,
    hooks,
    calls,
    store,
    emit: events.emit,
    location: ctx.location,
    session: ctx.session,
    cleanup,
    subscriptions: () => events.counted.subscriptions,
    decline: (error?: Error) => void (declines = error),
  }
}

test("OpenCode loads a promise plugin, which wraps no tool of OpenCode's", async () => {
  expect(plugin.id).toBe("courier")
  expect(typeof plugin.setup).toBe("function")
  expect("effect" in plugin).toBe(false)
  const { tools } = await setUp()
  expect([...tools.keys()].filter((name) => !name.startsWith("courier_"))).toEqual([])
})

test("a loaded instance is a member of the hub, its ports in the relay's loaded set, until it unloads", async () => {
  await setUp()

  const member = [...hub.members].find((one) => one.directory === "/repo")
  expect(member).toBeDefined()
  expect(relayState.loaded.has(member!.questions as QuestionPorts)).toBe(true)
  await cleanups.shift()!()
  expect(hub.members.has(member!)).toBe(false)
  expect(relayState.loaded.has(member!.questions as QuestionPorts)).toBe(false)
})

test("unloading waits for the roster's prune and the cut-off questions' notice still in flight", async () => {
  let release = () => {}
  const hold = new Promise<void>((resolve) => (release = resolve))
  const { cleanup } = await setUp({ [OWNER_KEY]: { server: SERVER, at: Date.now() } }, undefined, [], pinned, hold)
  cleanups.pop()
  let unloaded = false
  const unloading = Promise.resolve(cleanup!()).then(() => (unloaded = true))
  await Bun.sleep(20)
  expect(unloaded).toBe(false)
  release()
  await unloading
  expect(unloaded).toBe(true)
})

test("on the pinned OpenCode, loading logs nothing about the version", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    const { tools } = await setUp()
    await tools.get("courier_tree").execute({}, { sessionID: "ses_parent" })

    expect(logged.mock.calls.map(([line]) => line).filter((line) => String(line).includes("built and tested against"))).toEqual([])
  } finally {
    logged.mockRestore()
  }
})

test("on another OpenCode, loading logs one line naming both versions, and tool calls add nothing", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    const { tools } = await setUp({}, undefined, [], { name: "opencode", version: "2.0.33", channel: "beta" })
    const result = await tools.get("courier_tree").execute({}, { sessionID: "ses_parent" })

    const { plugin, opencode } = builtVersions()
    expect(logged.mock.calls.map(([line]) => line).filter((line) => !String(line).startsWith("courier watch: following "))).toEqual([
      `opencode-courier ${plugin} was built and tested against OpenCode ${opencode}; this server is 2.0.33 (channel beta). ` +
        "Its tools may fail: see every release and the OpenCode it is pinned to, " +
        "https://github.com/ivopogace/opencode-courier/blob/main/docs/reference.md#the-opencode-version",
    ])
    expect(result.content).not.toContain("built and tested against")
  } finally {
    logged.mockRestore()
  }
})

test("registers the courier tools", async () => {
  const { tools } = await setUp()

  expect([...tools.keys()]).toEqual([
    "courier_spawn",
    "courier_send",
    "courier_tree",
    "courier_stop",
    "courier_cleanup",
    "courier_answer",
    "courier_later",
    "courier_cancel",
  ])
})

test("registers the courier RPCs for the TUI part, the tree's and the person's, read from this location's storage", async () => {
  const { rpcs } = await setUp()

  expect([...rpcs.keys()]).toEqual(["courier", "courier-person"])
  expect(await rpcs.get("courier")!.handlers.summary({ sessionID: "ses_none" })).toEqual({ running: 0, waiting: 0, idle: 0 })
  expect(await rpcs.get("courier-person")!.handlers.asks({ sessionID: "ses_none" })).toEqual({ top: "ses_none", sessions: [], permissions: [], questions: [] })
})

test("loads all the same when the host cannot register the RPC, and logs it", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const { tools, hooks } = await setUp({}, undefined, [], pinned, Promise.resolve(), { rpc: undefined })

    expect(tools.size).toBe(8)
    expect(hooks.has("context")).toBe(true)
    expect(logged.filter((line) => line.startsWith("courier rpc: not registered"))).toHaveLength(1)
  } finally {
    error.mockRestore()
  }
})

test("registers the experimental.idle hook, which reminds a spawned child owing a report and never throws", async () => {
  const stored = {
    "roster/ses_parent/ses_child": { sessionID: "ses_child", parentID: "ses_parent", title: "t", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" },
    "roster-by-child/ses_child": { ancestors: ["ses_parent"] },
    "report/ses_child/prompt": { at: Date.now() },
  }
  const { hooks, calls } = await setUp(stored)

  await hooks.get("experimental.idle")!({ sessionID: "ses_child", background: [] })
  await hooks.get("experimental.idle")!({ sessionID: "ses_child", background: [] })
  await hooks.get("experimental.idle")!({ sessionID: "ses_nobody", background: [] })

  const reminders = calls.filter((call) => call.method === "session.synthetic")
  expect(reminders).toHaveLength(1)
  expect(reminders[0]!.input).toMatchObject({ sessionID: "ses_child", metadata: { reminder: "report" }, resume: false })
})

test("registers the fork hook after the others, which tells a fork of a spawned child once and leaves other forks alone", async () => {
  const forks: Record<string, unknown> = { ses_fork: { fork: { sessionID: "ses_child" }, metadata: { courier: { parentID: "ses_parent" } } }, ses_plain: { fork: { sessionID: "ses_other" } } }
  const removed: string[] = []
  const { hooks, calls, session } = await setUp()
  const get = session.get
  session.get = async (input: any) => ({ ...(await get(input)), ...(forks[input.sessionID] as object) })
  ;(session as any).instructions = {
    entry: {
      list: async () => [{ key: "role", value: "opencode-courier role: leaf" }],
      remove: async ({ sessionID, key }: { sessionID: string; key: string }) => void removed.push(`${sessionID} ${key}`),
    },
  }

  expect([...hooks.keys()]).toEqual(["context", "experimental.idle", "fork", "push.send"])
  await hooks.get("fork")!({ sessionID: "ses_fork" })
  await hooks.get("fork")!({ sessionID: "ses_fork" })
  ;(session as any).instructions.entry.list = async () => []
  await hooks.get("fork")!({ sessionID: "ses_plain" })

  const notices = calls.filter((call) => call.method === "session.synthetic")
  expect(notices).toHaveLength(1)
  expect(notices[0]!.input).toMatchObject({ sessionID: "ses_fork", metadata: { source: "courier", notice: "fork", of: "ses_child", resume: false }, resume: false })
  expect(removed).toEqual(["ses_fork role"])
})

const pushTree = {
  "roster/ses_top/ses_child": { sessionID: "ses_child", parentID: "ses_top", title: "Fix the parser", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" },
  "roster-by-child/ses_child": { ancestors: ["ses_top"] },
  "roster/ses_child/ses_grandchild": { sessionID: "ses_grandchild", parentID: "ses_child", title: "Run the tests", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" },
  "roster-by-child/ses_grandchild": { ancestors: ["ses_child", "ses_top"] },
}

const titled = (session: any, titles: Record<string, string>) => {
  const get = session.get
  session.get = async (input: any) => ({ ...(await get(input)), title: titles[input.sessionID] ?? "" })
}

const notification = (type: string, sessionID: string, title: string) => ({
  id: `${type}_${sessionID}`,
  type,
  sessionID,
  directory: "/repo",
  time: 1,
  title,
  body: type === "turn" ? "Finished" : "Needs permission: shell",
  attention: type !== "turn",
  data: { replySessionID: sessionID, resources: ["echo hi"] },
  skip: false,
})

test("its push send hook drops the turn notification of a courier child at any depth, and leaves the top session's alone", async () => {
  const { hooks, session } = await setUp(pushTree)
  titled(session, { ses_top: "Ship the release" })
  const send = hooks.get("push.send")!

  const child = notification("turn", "ses_child", "Fix the parser")
  const grandchild = notification("turn", "ses_grandchild", "Run the tests")
  const top = notification("turn", "ses_top", "Ship the release")
  for (const event of [child, grandchild, top]) await send(event)

  expect(child).toEqual({ ...notification("turn", "ses_child", "Fix the parser"), skip: true })
  expect(grandchild).toEqual({ ...notification("turn", "ses_grandchild", "Run the tests"), skip: true })
  expect(top).toEqual(notification("turn", "ses_top", "Ship the release"))
})

test("its push send hook puts the top session's title before a courier child's on a permission or form notification, and changes nothing else", async () => {
  const { hooks, session } = await setUp(pushTree)
  titled(session, { ses_top: "Ship the release" })
  const send = hooks.get("push.send")!

  const permission = notification("permission", "ses_child", "Fix the parser")
  const form = notification("form", "ses_grandchild", "Run the tests")
  await send(permission)
  await send(form)

  expect(permission).toEqual({ ...notification("permission", "ses_child", "Fix the parser"), title: pushTitle("Ship the release", "Fix the parser") })
  expect(form).toEqual({ ...notification("form", "ses_grandchild", "Run the tests"), title: pushTitle("Ship the release", "Run the tests") })
  expect(permission.title).toBe("Ship the release › Fix the parser")
})

test("its push send hook drops the notification of courier's own form in the top session, which the child's own request already sent, and names the child on the form of a cut-off question", async () => {
  const { hooks, session } = await setUp(pushTree)
  titled(session, { ses_top: "Ship the release" })
  const courier = { kind: "question", source: "courier" }
  const forms: Record<string, unknown> = {
    frm_live: { metadata: { ...courier, asks: "permission", from: "ses_child", requestID: "per_1" } },
    frm_cut: { metadata: { ...courier, asks: "question", from: "ses_grandchild", requestID: "question_1", stopped: true } },
    frm_unnamed: { metadata: { ...courier, asks: "question", from: "ses_forgotten", requestID: "question_2", stopped: true } },
    frm_own: { metadata: { kind: "question", tool: { messageID: "msg", id: "call" } } },
  }
  const read: unknown[] = []
  ;(session as any).form = {
    get: async (input: { sessionID: string; formID: string }) => {
      read.push(input)
      if (!(input.formID in forms)) throw Object.assign(new Error("Form not found"), { _tag: "Form.NotFoundError" })
      return forms[input.formID]
    },
  }
  const send = hooks.get("push.send")!
  const of = (formID: string) => ({ ...notification("form", "ses_top", "Ship the release"), data: { formID, replySessionID: "ses_top" } })
  const sent = Object.fromEntries(["frm_live", "frm_cut", "frm_unnamed", "frm_own", "frm_gone"].map((formID) => [formID, of(formID)]))

  for (const event of Object.values(sent)) await send(event)

  expect(sent.frm_live).toEqual({ ...of("frm_live"), skip: true })
  expect(sent.frm_cut).toEqual({ ...of("frm_cut"), title: "Ship the release › Run the tests" })
  expect(sent.frm_unnamed).toEqual({ ...of("frm_unnamed"), title: "Ship the release › ses_forgotten" })
  expect(sent.frm_own).toEqual(of("frm_own"))
  expect(sent.frm_gone).toEqual(of("frm_gone"))
  expect(read[0]).toEqual({ sessionID: "ses_top", formID: "frm_live" })
})

test("its push send hook leaves alone every notification of a session courier did not spawn, and a plugin's own notification", async () => {
  const { hooks, session } = await setUp(pushTree)
  titled(session, { ses_top: "Ship the release", ses_plain: "Plain work" })
  const send = hooks.get("push.send")!

  const events = [
    notification("turn", "ses_plain", "Plain work"),
    notification("permission", "ses_plain", "Plain work"),
    notification("form", "ses_plain", "Plain work"),
    notification("permission", "ses_top", "Ship the release"),
    notification("plugin", "ses_child", "Fix the parser"),
  ]
  const before = structuredClone(events)
  for (const event of events) await send(event)

  expect(events).toEqual(before)
})

test("its push send hook changes nothing when it cannot tell, and logs a failure instead of throwing it", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const { hooks, session, store } = await setUp(pushTree)
    const send = hooks.get("push.send")!

    titled(session, {})
    const untitled = notification("permission", "ses_child", "Fix the parser")
    await send(untitled)
    expect(untitled).toEqual(notification("permission", "ses_child", "Fix the parser"))

    session.get = async () => {
      throw new Error("session gone")
    }
    const gone = notification("form", "ses_child", "Fix the parser")
    await send(gone)
    expect(gone).toEqual(notification("form", "ses_child", "Fix the parser"))

    store.get = () => {
      throw new Error("storage down")
    }
    const unreadable = notification("turn", "ses_child", "Fix the parser")
    await send(unreadable)
    expect(unreadable).toEqual(notification("turn", "ses_child", "Fix the parser"))

    expect(logged.filter((line) => line.startsWith("courier push: cannot read the courier tree of ses_child"))).toEqual([
      expect.stringContaining("its form notification goes as OpenCode made it: Error: session gone"),
      expect.stringContaining("its turn notification goes as OpenCode made it: Error: storage down"),
    ])
  } finally {
    error.mockRestore()
  }
})

const second = {
  "roster/ses_top/ses_other": { sessionID: "ses_other", parentID: "ses_top", title: "Write the notes", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" },
  "roster-by-child/ses_other": { ancestors: ["ses_top"] },
}

const owing = { "report/ses_child/prompt": { at: 10 } }

const reported = { "report/ses_other/prompt": { at: 10 }, "report/ses_other/settled": { at: 20, by: "report", status: "done" } }

const wakeTurn = [
  { id: "msg_1", type: "user", text: "Ship it" },
  { id: "msg_2", type: "assistant", content: [] },
  { id: "msg_idle_1", type: "idle", outcome: "succeeded" },
  { id: "msg_3", type: "synthetic", text: "<courier from=\"ses_other\" status=\"done\">", metadata: { source: "courier", from: "ses_other", status: "done" } },
  { id: "msg_4", type: "assistant", content: [] },
  { id: "msg_idle_2", type: "idle", outcome: "succeeded" },
]

const transcript = (session: any, messages: ReadonlyArray<unknown>) => {
  const read: string[] = []
  session.context = async (input: any) => {
    read.push(input.sessionID)
    return messages
  }
  return read
}

const turn = (sessionID: string, data: Record<string, unknown> = {}) => ({
  ...notification("turn", sessionID, "Ship the release"),
  data: { outcome: "succeeded", messageID: "msg_4", idleMessageID: "msg_idle_2", text: "The notes are written. One session has yet to report.", ...data },
})

test("its push send hook holds the top session's turn notification while a child still owes it a report", async () => {
  const { hooks, session } = await setUp({ ...pushTree, ...second, ...owing, ...reported })
  transcript(session, wakeTurn)
  const send = hooks.get("push.send")!

  const top = turn("ses_top")
  await send(top)

  expect(top).toEqual({ ...turn("ses_top"), skip: true })
})

test("its push send hook holds it whoever opened the turn, the person too, and when the turn wrote no text", async () => {
  const { hooks, session } = await setUp({ ...pushTree, ...owing })
  const send = hooks.get("push.send")!
  const prompted = { id: "msg_3", type: "user", text: "How far is it?" }
  const transcripts = [
    wakeTurn.map((message) => (message.id === "msg_3" ? prompted : message)),
    [...wakeTurn.slice(0, 4), prompted, ...wakeTurn.slice(4)],
    wakeTurn.slice(0, 3).map((message) => (message.id === "msg_idle_1" ? { ...message, id: "msg_idle_2" } : message)),
    wakeTurn.slice(3),
  ]

  for (const messages of transcripts) {
    transcript(session, messages)
    const top = turn("ses_top")
    await send(top)
    expect(top.skip).toBe(true)
  }

  transcript(session, wakeTurn)
  const silent = turn("ses_top", { text: undefined })
  await send(silent)
  expect(silent.skip).toBe(true)
})

test("its push send hook sends the top session's turn notification once no child owes a report: reported, told of, failed, interrupted, stopped or not yet prompted", async () => {
  const settled = (by: string, status?: string) => ({ "report/ses_child/prompt": { at: 10 }, "report/ses_child/settled": { at: 20, by, ...(status ? { status } : {}) } })
  const trees: Record<string, unknown>[] = [
    settled("report", "done"),
    settled("report", "blocked"),
    settled("failed"),
    settled("interrupted"),
    { ...owing, "report/ses_child/told": { at: 20 } },
    { ...owing, "report/ses_child/stopped": { at: 20 } },
    {},
    { ...settled("report", "done"), "report/ses_grandchild/prompt": { at: 10 } },
  ]
  for (const notes of trees) {
    const { hooks, session } = await setUp({ ...pushTree, ...second, ...reported, ...notes })
    transcript(session, wakeTurn)
    const top = turn("ses_top")
    await hooks.get("push.send")!(top)
    expect(top).toEqual(turn("ses_top"))
  }
})

test("its push send hook holds it again once a reported child is prompted anew", async () => {
  const { hooks, session } = await setUp({ ...pushTree, "report/ses_child/prompt": { at: 30 }, "report/ses_child/settled": { at: 20, by: "report", status: "done" } })
  transcript(session, wakeTurn)

  const top = turn("ses_top")
  await hooks.get("push.send")!(top)

  expect(top.skip).toBe(true)
})

test("its push send hook sends the turn that ends asking something, or that failed, though a child still owes a report, without reading the transcript", async () => {
  const { hooks, session } = await setUp({ ...pushTree, ...owing })
  const read = transcript(session, wakeTurn)
  const send = hooks.get("push.send")!

  for (const text of ["The parser session is blocked. Should it drop the old grammar?", "どちらにしますか？", "Which one?\n- the old grammar\n- the new one"]) {
    const asking = turn("ses_top", { text })
    await send(asking)
    expect(asking).toEqual(turn("ses_top", { text }))
  }
  const failed = { ...turn("ses_top", { outcome: "failed", error: { type: "provider" } }), body: "Failed" }
  await send(failed)
  expect(failed.skip).toBe(false)

  expect(read).toEqual([])
})

test("its push send hook sends the turn whose reply asks before a long list of options, which the notification's excerpt leaves out", async () => {
  const { hooks, session } = await setUp({ ...pushTree, ...owing })
  const send = hooks.get("push.send")!
  const options = "- Keep the old grammar: nothing to migrate, and the two parsers stay apart.\n".repeat(12)
  const reply = `NEEDS A DECISION\nWhich grammar should the parser session build on?\n${options}I recommend the old one.`
  const replied = (id: string, text: string) => (message: (typeof wakeTurn)[number]) => (message.id === id ? { ...message, content: [{ type: "text", text }] } : message)

  const read = transcript(session, wakeTurn.map(replied("msg_4", reply)))
  const asking = turn("ses_top", { text: reply.slice(-500) })
  expect(asking.data.text).not.toContain("?")
  await send(asking)
  expect(asking.skip).toBe(false)
  expect(read).toEqual(["ses_top"])

  transcript(session, [...wakeTurn.map(replied("msg_2", "Shall I start?")), { id: "msg_5", type: "synthetic", text: "next" }, { id: "msg_6", type: "assistant", content: [{ type: "text", text: "What now?" }] }])
  const other = turn("ses_top")
  await send(other)
  expect(other.skip).toBe(true)
})

test("its push send hook sends the top session's turn notification when it cannot find the turn", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const { hooks, session } = await setUp({ ...pushTree, ...owing })
    const send = hooks.get("push.send")!

    for (const messages of [wakeTurn.slice(0, 5), []]) {
      transcript(session, messages)
      const top = turn("ses_top")
      await send(top)
      expect(top).toEqual(turn("ses_top"))
    }

    const unnamed = turn("ses_top", { idleMessageID: undefined })
    await send(unnamed)
    expect(unnamed.skip).toBe(false)
    expect(logged.filter((line) => line.startsWith("courier push:"))).toEqual([])

    session.context = async () => {
      throw new Error("transcript gone")
    }
    const unreadable = turn("ses_top")
    await send(unreadable)
    expect(unreadable).toEqual(turn("ses_top"))
    expect(logged.filter((line) => line.startsWith("courier push: cannot read the courier tree of ses_top"))).toEqual([
      expect.stringContaining("its turn notification goes as OpenCode made it: Error: transcript gone"),
    ])
  } finally {
    error.mockRestore()
  }
})

test("its push send hook leaves a finished turn of a session courier did not start, or one with no child, as OpenCode made it, without reading its transcript", async () => {
  const { hooks, session } = await setUp({ ...pushTree, ...owing })
  const read = transcript(session, wakeTurn)
  const send = hooks.get("push.send")!

  const plain = turn("ses_plain")
  const childless = turn("ses_grandchild_of_none")
  await send(plain)
  await send(childless)

  expect(plain).toEqual(turn("ses_plain"))
  expect(childless).toEqual(turn("ses_grandchild_of_none"))
  expect(read).toEqual([])
})

test("loads all the same on a host that refuses the push hook, and logs it", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const refusing = { push: { hook: async () => Promise.reject(new Error("Unknown hook: push.send")) } }
    const { tools, hooks } = await setUp({}, undefined, [], pinned, Promise.resolve(), { experimental: refusing })

    expect(tools.size).toBe(8)
    expect(hooks.has("fork")).toBe(true)
    expect(hooks.has("push.send")).toBe(false)
    expect(logged.filter((line) => line.startsWith("courier push: not registered"))).toHaveLength(1)
  } finally {
    error.mockRestore()
  }
})

test("loads all the same on a host that refuses the fork hook, and logs it", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const { tools, hooks } = await setUp({}, undefined, [], pinned, Promise.resolve(), { refusesHook: "fork" })

    expect(tools.size).toBe(8)
    expect(hooks.has("experimental.idle")).toBe(true)
    expect(hooks.has("fork")).toBe(false)
    expect(logged.filter((line) => line.startsWith("courier fork: not registered"))).toHaveLength(1)
  } finally {
    error.mockRestore()
  }
})

test("loads all the same on a host that refuses the experimental.idle hook, and logs it", async () => {
  const logged: string[] = []
  const error = spyOn(console, "error").mockImplementation((message: unknown) => void logged.push(String(message)))
  try {
    const { tools, hooks } = await setUp({}, undefined, [], pinned, Promise.resolve(), { refusesHook: "experimental.idle" })

    expect(tools.size).toBe(8)
    expect(hooks.has("context")).toBe(true)
    expect(hooks.has("experimental.idle")).toBe(false)
    expect(logged.filter((line) => line.startsWith("courier idle: not registered"))).toHaveLength(1)
  } finally {
    error.mockRestore()
  }
})

test("registers the courier-orchestrate skill, with a description so it is listed, and the playbook as its text", async () => {
  const { skills } = await setUp()

  expect([...skills.keys()]).toEqual([SKILL_ID])
  const skill = skills.get(SKILL_ID)
  expect(skill).toEqual({ id: SKILL_ID, name: SKILL_ID, description: SKILL_DESCRIPTION, path: `skill://${SKILL_ID}/SKILL.md`, content: SKILL_CONTENT })
  expect(skill.path.endsWith("/SKILL.md")).toBe(true)
  expect(skill.description.length).toBeGreaterThan(0)
})

test("registers them as direct tools, not code-mode ones only reachable through execute", async () => {
  const { tools } = await setUp()

  for (const tool of tools.values()) expect(tool.options).toEqual({ codemode: false })
})

const offered = (tools: Map<string, unknown>) => Object.fromEntries([...tools.keys()].map((name) => [name, {}]))

test("its context hook, with the limits from the options, leaves a child at maxDepth four of the registered tools, and its parent all eight (#633)", async () => {
  const { tools, hooks } = await setUp({}, { maxDepth: 1 })
  await tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })
  const event = { sessionID: "ses_child", tools: offered(tools), system: [] as any[] }
  const above = { sessionID: "ses_parent", tools: offered(tools), system: [] as any[] }

  await hooks.get("context")!(event)
  await hooks.get("context")!(above)

  expect(Object.keys(event.tools)).toEqual(["courier_send", "courier_tree", "courier_later", "courier_cancel"])
  expect(Object.keys(above.tools)).toEqual([...tools.keys()])
  expect(Object.keys(above.tools)).toHaveLength(8)
  expect(event.system).toEqual([])
  await expect(tools.get("courier_spawn").execute({ task: "t" }, { sessionID: "ses_child" })).rejects.toThrow(
    `courier_spawn failed: ${depthRefusal(1, 1)}`,
  )
})

test("its context hook adds nothing to a session nobody spawned, with no children", async () => {
  const { hooks } = await setUp()
  const event = { sessionID: "ses_alone", tools: { courier_spawn: {}, courier_send: {} }, system: [] as any[] }

  await hooks.get("context")!(event)

  expect(Object.keys(event.tools)).toEqual(["courier_spawn", "courier_send"])
  expect(event.system).toEqual([])
})

test("its context hook gives an OpenCode subagent of a courier child no role part and the four tools of a leaf (#633)", async () => {
  const { tools, hooks, session } = await setUp()
  await tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })
  const get = session.get
  session.get = async (input: any) => ({ ...(await get(input)), ...(input.sessionID === "ses_sub" ? { parentID: "ses_child" } : {}) })
  const event = { sessionID: "ses_sub", tools: offered(tools), system: [] as any[] }

  await hooks.get("context")!(event)

  expect(Object.keys(event.tools)).toEqual(["courier_send", "courier_tree", "courier_later", "courier_cancel"])
  expect(event.system).toEqual([])
})

test("logs a limit option it cannot use, and keeps that limit's default", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    await setUp({}, { maxChildren: -1 })
    expect(logged.mock.calls.map((call) => call[0])).toContain("courier: maxChildren must be a positive integer, not -1; using 5")
  } finally {
    logged.mockRestore()
  }
})

test("does not read a memory option present in the options, whatever its value, and logs one line for it", async () => {
  for (const memory of [true, false, "yes"]) {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const { tools, rpcs } = await setUp({}, { memory, maxChildren: 2 })
      const lines = logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("memory"))
      expect(lines).toEqual(["courier: the memory option is not read: courier has no such option. Remove it from the config."])
      expect([...tools.keys()].filter((name) => name === "courier_recall" || name === "courier_note")).toEqual([])
      expect([...rpcs.keys()]).not.toContain("courier-memory")
    } finally {
      logged.mockRestore()
    }
  }
})

test("logs no memory line without a memory option", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    await setUp({}, { maxChildren: 2 })
    expect(logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("memory"))).toEqual([])
  } finally {
    logged.mockRestore()
  }
})

test("does not read a nativeChildren option present in the options, whatever its value, logs one line for it, and starts a standalone child", async () => {
  for (const nativeChildren of [true, false, "yes"]) {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const { tools, calls } = await setUp({}, { nativeChildren, maxChildren: 2 })
      const lines = logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("nativeChildren"))
      expect(lines).toEqual([
        "courier: the nativeChildren option is not read: courier has no such option. Remove it from the config.",
      ])
      await tools.get("courier_spawn").execute({ task: "t" }, { sessionID: "ses_parent" })
      expect(calls.find((call) => call.method === "session.create")!.input).not.toHaveProperty("parentID")
    } finally {
      logged.mockRestore()
    }
  }
})

test("logs no nativeChildren line without the option", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    await setUp({}, { maxChildren: 2 })
    expect(logged.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("nativeChildren"))).toEqual([])
  } finally {
    logged.mockRestore()
  }
})

test("courier_spawn rethrows the person's plain decline of a folder outside the caller's as it is, and describes any other refusal", async () => {
  const { tools, calls, session, decline } = await setUp()
  session.get = async (input: any) => ({ id: input.sessionID, time: { created: 1, updated: 2 }, location: { directory: "/repo" } }) as any
  const context = { sessionID: "ses_parent", messageID: "msg_p", id: "call_1" }
  const spawning = (directory: string) =>
    tools
      .get("courier_spawn")
      .execute({ task: "t", directory }, context)
      .then(() => undefined, (error: unknown) => error)

  const declines = Object.assign(new Error(""), { _tag: "Permission.DeclinedError" })
  decline(declines)
  expect(await spawning("/elsewhere/prepared")).toBe(declines)
  expect(calls.find((call) => call.method === "permission.assert")!.input).toEqual({
    sessionID: "ses_parent",
    action: "external_directory",
    resources: ["/elsewhere/prepared/*"],
    metadata: { source: "courier", tool: "courier_spawn" },
    source: { type: "tool", messageID: "msg_p", id: "call_1" },
  })

  const cancelled = Object.assign(new Error("Permission request cancelled because the location shut down."), { _tag: "Permission.CancelledError" })
  decline(cancelled)
  expect(await spawning("/elsewhere/prepared")).toBe(cancelled)

  decline(Object.assign(new Error("Permission denied: external_directory"), { _tag: "Tool.Error", error: { _tag: "Permission.BlockedError" } }))
  expect(await spawning("/elsewhere/prepared")).toEqual(
    new Error(`courier_spawn failed: ${outsideDirectoryRefusal("/elsewhere/prepared", "/repo", "Permission denied: external_directory")}`),
  )
  decline(undefined)
  expect(await spawning("prepared")).toEqual(new Error(`courier_spawn failed: ${relativeDirectoryRefusal("prepared")}`))
  expect(calls.map((call) => call.method)).not.toContain("session.create")
})

test("courier_spawn given a native field starts a standalone child, with isolate too, and its result names no native", async () => {
  const { tools, calls } = await setUp()
  const created = () => calls.filter((call) => call.method === "session.create").at(-1)!.input

  const result = await tools.get("courier_spawn").execute({ task: "t", native: true }, { sessionID: "ses_parent" })
  expect(created()).not.toHaveProperty("parentID")
  expect(created()).toMatchObject({ permissions: [{ action: "automation_*", resource: "*", effect: "deny" }, { action: "opencode_session_interrupt", resource: "*", effect: "deny" }] })
  expect(result.metadata).not.toHaveProperty("native")
  expect(result.content).not.toContain("native")

  const isolated = await tools.get("courier_spawn").execute({ task: "t", native: true, isolate: true }, { sessionID: "ses_parent" })
  expect(created()).not.toHaveProperty("parentID")
  expect(created()).toHaveProperty("location")
  expect(isolated.metadata).not.toHaveProperty("native")
  expect(calls.filter((call) => call.method === "worktree.create")).toHaveLength(1)
})

test("tool inputs decode with their schemas", async () => {
  const { tools } = await setUp()

  const decode = (name: string, value: unknown) => Schema.decodeUnknownSync(tools.get(name).input)(value)
  expect(decode("courier_spawn", { task: "t", isolate: true })).toEqual({ task: "t", isolate: true })
  expect(decode("courier_spawn", { task: "t", group: "reviews" })).toEqual({ task: "t" })
  expect(decode("courier_spawn", { task: "t", native: true })).toEqual({ task: "t" })
  expect(decode("courier_spawn", { task: "t", native: "yes", isolate: true })).toEqual({ task: "t", isolate: true })
  expect(decode("courier_send", { sessionID: "s", message: "m" })).toEqual({ sessionID: "s", message: "m" })
  expect(decode("courier_send", { sessionID: "s", message: "m", queue: true })).toEqual({ sessionID: "s", message: "m" })
  expect(decode("courier_send", { sessionID: "s", message: "m", status: "done", finding: "f" })).toEqual({ sessionID: "s", message: "m", status: "done" })
  expect(() => decode("courier_send", { sessionID: "s" })).toThrow()
  const report = { sessionID: "s", message: "m", status: "done", artifacts: { branch: "b", commits: ["c"], files: ["f"], checks: [{ command: "bun test", result: "ok" }] } }
  expect(decode("courier_send", report)).toEqual(report)
  expect(() => decode("courier_send", { ...report, status: "finished" })).toThrow()
  expect(() => decode("courier_send", { ...report, artifacts: { checks: ["bun test"] } })).toThrow()
  const answer = { sessionID: "s", requestID: "per_1", reply: "reject", message: "no" }
  expect(decode("courier_answer", answer)).toEqual(answer)
  expect(() => decode("courier_answer", { ...answer, reply: "yes" })).toThrow()
  const answers = { sessionID: "s", requestID: "question_1", answers: ["Hi", ["Hello", "Hey"]] }
  expect(decode("courier_answer", answers)).toEqual(answers)
  expect(() => decode("courier_answer", { ...answers, answers: [1] })).toThrow()
})

test("courier_answer tells a question from a permission request by its id, and says what each takes", async () => {
  const { tools } = await setUp()
  const call = (input: object) => tools.get("courier_answer").execute({ sessionID: "ses_child", ...input }, { sessionID: "ses_parent" })

  await expect(call({ requestID: "question_1", reply: "once" })).rejects.toThrow(
    "courier_answer failed: question_1 is a question: pass the person's answers in answers, not reply or message.",
  )
  await expect(call({ requestID: "question_1" })).rejects.toThrow("question_1 is a question: answers is required")
  await expect(call({ requestID: "per_1", answers: ["Hi"] })).rejects.toThrow(
    "per_1 is a permission request: pass the answer you propose in reply (once or reject), not answers.",
  )
  await expect(call({ requestID: "per_1" })).rejects.toThrow("per_1 is a permission request: reply is required")
})

test("a spawned child's question shows under pending, and courier_answer passes the answers on", async () => {
  const { tools, calls, store } = await setUp()
  await tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })
  const questions = [{ question: "Which greeting?", header: "Greeting", options: [{ label: "Hi", description: "" }] }]
  store.set("question/question_p1", { requestID: "question_p1", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions, askedAt: Date.now() })

  const listed = await tools.get("courier_tree").execute({}, { sessionID: "ses_parent" })
  expect(listed.metadata.sessions[0].pending).toEqual([{ type: "question", requestID: "question_p1", questions, stopped: true }])

  const answered = await tools
    .get("courier_answer")
    .execute({ sessionID: "ses_child", requestID: "question_p1", answers: ["Hi"] }, { sessionID: "ses_parent" })
  expect(answered.metadata).toEqual({ sessionID: "ses_child", requestID: "question_p1", answered: true, by: "message", answers: [["Hi"]] })
  expect(answered.content).toContain("Passed the answers to question question_p1 on to ses_child as a message")
  const message = calls.findLast((call) => call.method === "session.synthetic")!.input
  expect(message.sessionID).toBe("ses_child")
  expect(message.text).toContain('<courier from="ses_parent" answers="question_p1">')
  expect(message.text).toContain('User has answered your questions: "Which greeting?"="Hi".')

  const late = await tools
    .get("courier_answer")
    .execute({ sessionID: "ses_child", requestID: "question_p1", answers: ["Hi"] }, { sessionID: "ses_parent" })
  expect(late.metadata.answered).toBe(false)
  expect(late.content).toContain("no longer waits on question question_p1")
})

test("courier_later takes delayMinutes as a number or a string, which some models send instead", async () => {
  const { tools } = await setUp()

  const input = tools.get("courier_later").input
  const decode = (delayMinutes: unknown) => Schema.decodeUnknownSync(input)({ message: "m", delayMinutes })
  expect(decode(3)).toEqual({ message: "m", delayMinutes: 3 })
  expect(decode("3")).toEqual({ message: "m", delayMinutes: "3" })
  expect(() => decode(true)).toThrow()
  const scheduled = await tools.get("courier_later").execute({ message: "m", delayMinutes: "3" }, { sessionID: "ses_parent" })
  expect(Date.parse(scheduled.metadata.fireAt) - Date.now()).toBeGreaterThan(170_000)
})

test("tool inputs use no schema checks or transformations, which OpenCode's own copy of effect cannot run", async () => {
  const { tools } = await setUp()

  const unsupported = (ast: any, path: string): string[] => [
    ...(ast.checks?.length ? [`${path} has a check`] : []),
    ...(ast.encoding?.length ? [`${path} has a transformation`] : []),
    ...(ast.propertySignatures ?? []).flatMap((property: any) => unsupported(property.type, `${path}.${String(property.name)}`)),
    ...(ast.indexSignatures ?? []).flatMap((index: any) => [...unsupported(index.parameter, `${path}[key]`), ...unsupported(index.type, `${path}[]`)]),
    ...[...(ast.elements ?? []), ...(ast.rest ?? [])].flatMap((element: any) => unsupported(element, `${path}[]`)),
    ...(ast.types ?? []).flatMap((type: any) => unsupported(type, path)),
  ]
  expect([...tools.values()].flatMap((tool) => unsupported(tool.input.ast, tool.name))).toEqual([])
})

test("courier_spawn uses the calling session as the parent", async () => {
  const { tools, calls } = await setUp()

  const result = await tools.get("courier_spawn").execute({ task: "t" }, { sessionID: "ses_parent" })

  expect(calls.find((call) => call.method === "session.create")!.input.metadata).toEqual({ courier: { parentID: "ses_parent" } })
  expect(result.content).toContain("ses_child")
})

test("a spawned child whose turn fails is reported to its parent", async () => {
  const { tools, calls, emit } = await setUp()
  await tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })

  emit({
    id: `evt_${Math.random()}`,
    type: "session.execution.failed",
    data: { sessionID: "ses_child", error: { type: "provider.auth", message: "blocked", status: 403 } },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const notice = calls.find((call) => call.method === "session.synthetic")!.input
  expect(notice.sessionID).toBe("ses_parent")
  expect(notice.text).toContain('<courier from="ses_child" failed="provider.auth">')
  expect(notice.text).toContain("failed: blocked (provider.auth, status 403)")
})

test("two instances follow OpenCode's events, one as a standby, and a third takes over when one of them unloads", async () => {
  const request = { id: "per_9", sessionID: "ses_child", action: "shell", resources: ["git push"] }
  const first = await setUp()
  const second = await setUp()
  const third = await setUp({}, undefined, [request])
  expect([first.subscriptions(), second.subscriptions(), third.subscriptions()]).toEqual([1, 1, 0])

  await third.tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })
  await first.cleanup!()
  cleanups.splice(cleanups.indexOf(first.cleanup!), 1)
  expect(third.subscriptions()).toBe(1)

  await new Promise((resolve) => setTimeout(resolve, 20))
  const notices = third.calls.filter((call) => call.method === "session.synthetic").map((call) => call.input.text)
  expect(notices).toHaveLength(1)
  expect(notices[0]).toContain('<courier from="ses_child" asks="permission" request="per_9">')
})

test("a spawned child's permission request reaches its parent, and courier_answer passes the choice back", async () => {
  const request = { id: "per_1", sessionID: "ses_child", action: "shell", resources: ["git push"] }
  const { tools, calls, emit, decline } = await setUp({}, undefined, [request])
  await tools.get("courier_spawn").execute({ task: "Fix the bug" }, { sessionID: "ses_parent" })

  emit({ id: `evt_${Math.random()}`, type: "permission.asked", data: request })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const notice = calls.find((call) => call.method === "session.synthetic")!.input
  expect(notice.sessionID).toBe("ses_parent")
  expect(notice.text).toContain('<courier from="ses_child" asks="permission" request="per_1">')
  const listed = await tools.get("courier_tree").execute({}, { sessionID: "ses_parent" })
  expect(listed.metadata.sessions[0].pending).toEqual([{ type: "permission", requestID: "per_1", action: "shell", resources: ["git push"] }])

  const declines = Object.assign(new Error(""), { _tag: "Permission.DeclinedError" })
  decline(declines)
  const declined = await tools
    .get("courier_answer")
    .execute({ sessionID: "ses_child", requestID: "per_1", reply: "once" }, { sessionID: "ses_parent", messageID: "msg_p", id: "call_1" })
    .then(() => undefined, (error: unknown) => error)
  expect(declined).toBe(declines)
  expect(calls.filter((call) => call.method === "permission.reply")).toHaveLength(0)
  decline(undefined)

  const answered = await tools
    .get("courier_answer")
    .execute({ sessionID: "ses_child", requestID: "per_1", reply: "once" }, { sessionID: "ses_parent", messageID: "msg_p", id: "call_1" })
  expect(answered.metadata).toEqual({ sessionID: "ses_child", requestID: "per_1", reply: "once", answered: true })
  expect(calls.filter((call) => call.method === "permission.assert").map((call) => call.input)).toEqual(
    Array(2).fill({
      sessionID: "ses_parent",
      action: "shell",
      resources: ["git push"],
      metadata: { source: "courier", from: "ses_child", asks: "permission", requestID: "per_1" },
      source: { type: "tool", messageID: "msg_p", id: "call_1" },
    }),
  )
  expect(answered.content).toContain("Allowed in your session, by the person in OpenCode's prompt or by your rules, and passed on once for request per_1 of ses_child")
  expect(calls.find((call) => call.method === "permission.reply")!.input).toEqual({ sessionID: "ses_child", requestID: "per_1", decision: "once" })

  emit({ id: `evt_${Math.random()}`, type: "permission.replied", data: { sessionID: "ses_child", requestID: "per_1", reply: "once" } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(calls.filter((call) => call.method === "session.synthetic")).toHaveLength(1)

  const late = await tools.get("courier_answer").execute({ sessionID: "ses_child", requestID: "per_1", reply: "once" }, { sessionID: "ses_parent" })
  expect(late.metadata.answered).toBe(false)
  expect(late.content).toContain("no request per_1 of ses_child is pending in this OpenCode server")
  await expect(
    tools.get("courier_answer").execute({ sessionID: "ses_child", requestID: "per_1", reply: "once" }, { sessionID: "ses_x" }),
  ).rejects.toThrow("courier_answer failed: ses_child's permission requests go to ses_parent")
})

test("courier_spawn tells the parent to end its turn rather than wait for the child", async () => {
  const { tools } = await setUp()

  const result = await tools.get("courier_spawn").execute({ task: "t" }, { sessionID: "ses_parent" })

  expect(result.content).toContain("starts a new turn for you")
  expect(result.content).toContain("end your turn: reply without calling more tools. That does not drop the task")
})

test("courier_tree lists what courier_spawn started from the calling session, or another", async () => {
  const { tools } = await setUp()

  await tools.get("courier_spawn").execute({ task: "t" }, { sessionID: "ses_parent" })

  const own = await tools.get("courier_tree").execute({}, { sessionID: "ses_parent" })
  expect(own.metadata.sessions.map((child: any) => child.sessionID)).toEqual(["ses_child"])
  expect(own.content).toContain("ses_child")
  const other = await tools.get("courier_tree").execute({ sessionID: "ses_parent" }, { sessionID: "ses_x" })
  expect(other.metadata.sessions).toHaveLength(1)
  const empty = await tools.get("courier_tree").execute({ sessionID: "" }, { sessionID: "ses_parent" })
  expect(empty.metadata.sessions).toHaveLength(1)
  const none = await tools.get("courier_tree").execute({}, { sessionID: "ses_x" })
  expect(none).toEqual({ content: "No sessions started with courier_spawn.", metadata: { sessionID: "ses_x", sessions: [] } })
})

test("courier_send steers a message in, a queue a model still passes being ignored", async () => {
  const { tools, calls } = await setUp()

  await tools.get("courier_send").execute({ sessionID: "ses_parent", message: "m", queue: true }, { sessionID: "ses_child" })

  expect(calls.find((call) => call.method === "session.synthetic")!.input.delivery).toBe("steer")
})

test("courier_cleanup reports the worktree of an isolated child that is already gone, and forgets it", async () => {
  const { tools, store } = await setUp()

  await tools.get("courier_spawn").execute({ task: "t", isolate: true }, { sessionID: "ses_parent" })
  const result = await tools.get("courier_cleanup").execute({ sessionID: "ses_child" }, { sessionID: "ses_parent" })

  expect(result.metadata).toEqual({ sessionID: "ses_child", directory: "/wt", outcome: "gone" })
  expect(result.content).toContain("already gone")
  expect([...store.keys()].filter((key) => key.startsWith("roster"))).toEqual([])
  await expect(tools.get("courier_cleanup").execute({ sessionID: "ses_child" }, { sessionID: "ses_parent" })).rejects.toThrow(
    "courier_cleanup failed: ses_child is not a child of ses_parent: courier_cleanup takes a session you started yourself.",
  )
})

test("courier_send signs the message with the calling session, and carries the status", async () => {
  const { tools, calls } = await setUp()

  await tools.get("courier_send").execute({ sessionID: "ses_parent", message: "done" }, { sessionID: "ses_child" })
  const result = await tools.get("courier_send").execute({ sessionID: "ses_parent", message: "done", status: "done" }, { sessionID: "ses_child" })

  const sent = calls.filter((call) => call.method === "session.synthetic")
  expect(sent[0]!.input.metadata).toEqual({ source: "courier", from: "ses_child" })
  expect(sent[1]!.input.metadata).toEqual({ source: "courier", from: "ses_child", status: "done" })
  expect(sent[1]!.input.text).toStartWith('<courier from="ses_child" status="done">')
  expect(result.metadata).toEqual({ messageID: "msg_2", status: "done" })
})

test("courier_later schedules for the calling session and courier_cancel drops it", async () => {
  const { tools, store } = await setUp()

  const scheduled = await tools.get("courier_later").execute({ message: "check", delayMinutes: 10 }, { sessionID: "ses_parent" })

  expect(scheduled.metadata.sessionID).toBe("ses_parent")
  expect(store.get(`later/${scheduled.metadata.id}`)).toMatchObject({ from: "ses_parent", message: "check" })
  const cancelled = await tools.get("courier_cancel").execute({ id: scheduled.metadata.id }, { sessionID: "ses_parent" })
  expect(cancelled.metadata).toEqual({ id: scheduled.metadata.id, cancelled: true })
  expect([...store.keys()].filter((key) => key.startsWith("later/"))).toEqual([])
})

test("courier_later tells a session scheduling its own check-in to end its turn, and no one else", async () => {
  const { tools } = await setUp()

  const own = await tools.get("courier_later").execute({ message: "check", delayMinutes: 10 }, { sessionID: "ses_parent" })
  const other = await tools
    .get("courier_later")
    .execute({ message: "check", delayMinutes: 10, sessionID: "ses_child" }, { sessionID: "ses_parent" })

  expect(own.content).toContain("It arrives when due, after your current turn if one is running, so do not wait for it")
  expect(own.content).toContain("end your turn by replying without calling more tools")
  expect(own.content).toContain("Once the last report it covers arrives, cancel it with courier_cancel.")
  expect(other.content).toContain("to ses_child. Cancel it with courier_cancel if it is no longer needed.")
  expect(other.content).not.toContain("end your turn")
})

test("courier_later names what was wrong with its input", async () => {
  const { tools } = await setUp()

  await expect(tools.get("courier_later").execute({ message: "m" }, { sessionID: "ses_parent" })).rejects.toThrow(
    "courier_later failed: Give exactly one of delayMinutes or at.",
  )
})

test("on setup, delivers messages that fell due while OpenCode was down", async () => {
  const due = { id: "later_x", sessionID: "ses_parent", from: "ses_parent", message: "wake", fireAt: 1, createdAt: 0 }
  const { calls, store } = await setUp({ "later/later_x": due })

  for (let i = 0; i < 300 && store.has("later/later_x"); i++) await Bun.sleep(10)

  expect(calls.find((call) => call.method === "session.synthetic")?.input).toMatchObject({
    sessionID: "ses_parent",
    delivery: "queue",
  })
  expect([...store.keys()]).toEqual(["scheduler/owner"])
})

test("a webhook option left from an older release starts no receiver and adds no tools", async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  process.env.COURIER_TEST_SECRET = "s"
  const { tools } = await setUp({}, { webhook: { port, secretEnv: "COURIER_TEST_SECRET" } })
  await Bun.sleep(50)

  const status = await fetch(`http://127.0.0.1:${port}/github`, { method: "POST", body: "{}" }).then((response) => response.status, () => "down")
  expect(status).toBe("down")
  expect([...tools.keys()].filter((name) => name.includes("subscribe"))).toEqual([])
})
