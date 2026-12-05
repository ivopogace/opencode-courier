import { describe, expect, test } from "bun:test"
import type { WatchPorts } from "../src/tree/ports.js"
import { childStore, wakeKey, wakeStore } from "../src/tree/store.js"
import { treeEvents } from "../src/tree/events.js"
import { RESTART_GRACE_MS } from "../src/tree/restart.js"
import { missed, stalledAmong, WAKE_MS, waitsInInbox, wakeMissed, type WakePorts } from "../src/tree/wake.js"

type Message = { id: string; type: string }

function fakePorts(messages: Record<string, Message[]> = {}) {
  const times: Record<string, { created: number; updated: number; idle?: number; busy?: number }> = {}
  const store = new Map<string, unknown>()
  const sent: any[] = []
  const logged: string[] = []
  let now = 100_000
  const ports = {
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      context: async ({ sessionID }: { sessionID: string }) => messages[sessionID] ?? [],
      synthetic: async (input: { id?: string }) => {
        sent.push(input)
        return { id: input.id ?? "msg_new" }
      },
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: times[sessionID] ?? { created: 0, updated: 1, idle: 1 } }),
    },
    now: () => now,
    log: (message: string) => void logged.push(message),
    permissions: () => [],
  }
  return {
    ports: ports as unknown as WatchPorts & WakePorts,
    store,
    sent,
    logged,
    messages,
    times,
    at: (time: number) => void (now = time),
  }
}

const idle = (id = "msg_idle"): Message => ({ id, type: "idle" })
const assistant = (id = "msg_a"): Message => ({ id, type: "assistant" })

const enqueued = (sessionID = "ses_parent", inboxID = "msg_report", created = 100_000, metadata: object = { source: "courier", from: "ses_child" }) => ({
  id: `evt_enq_${inboxID}`,
  type: "session.inbox.enqueued",
  created,
  data: { sessionID, inboxID, item: { type: "synthetic", payload: { text: "<courier from=\"ses_child\">done</courier>", description: "Message from ses_child", metadata }, delivery: "steer" } },
})

const event = (type: string, sessionID = "ses_parent", created = 100_000, extra: object = {}) => ({
  id: `evt_${type}_${created}`,
  type,
  created,
  data: { sessionID, ...extra },
})

const handle = (ports: WatchPorts, e: { type: string; data?: unknown }) =>
  treeEvents({ seen: new Set(), inbox: new Map() }, async () => false).handle!(ports, e as never)

describe("watching a courier message until it is delivered", () => {
  test("leaves the row courier_send noted for the message as it is (#330)", async () => {
    const { ports } = fakePorts({ ses_parent: [assistant(), idle()] })
    const store = wakeStore(ports.storage)
    await store.put({ sessionID: "ses_parent", inboxID: "msg_report", at: 99_000, text: "noted", running: true })

    await handle(ports, enqueued())

    expect(await store.of("ses_parent")).toEqual([{ sessionID: "ses_parent", inboxID: "msg_report", at: 99_000, text: "noted", running: true }])
  })

  test("a session whose agent or model was switched since its last turn ended is idle, not running", async () => {
    const { ports } = fakePorts({ ses_parent: [assistant(), idle(), { id: "msg_switch", type: "model-switched" }] })
    await handle(ports, enqueued())
    expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([[false, 100_000]])
  })

  test("so is one whose step a shutdown cut off, which records no idle message and which only the background service resumes", async () => {
    const cut = { ...assistant("msg_cut"), error: { type: "aborted", message: "Step interrupted" } }
    const { ports } = fakePorts({ ses_parent: [assistant(), idle(), cut] })
    await handle(ports, enqueued())
    expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([[false, 100_000]])
  })

  test("one whose turn a decline is ending, its interrupted step not yet followed by the idle message, is still running", async () => {
    const { ports, messages } = fakePorts({ ses_parent: [assistant(), idle(), { id: "msg_task", type: "synthetic" }, assistant("msg_asks")] })
    await handle(ports, enqueued())
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
    messages.ses_parent = [...messages.ses_parent!.slice(0, 3), { ...assistant("msg_asks"), error: { type: "aborted", message: "Step interrupted" } } as Message, idle("msg_declined")]
    await handle(ports, event("session.execution.interrupted", "ses_parent", 200_000, { reason: "user" }))
    expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([[false, 200_000]])
  })

  test("a courier message enqueued for an idle session is watched as waiting since it arrived", async () => {
    const { ports, store } = fakePorts({ ses_parent: [assistant(), idle()] })
    await handle(ports, enqueued())
    expect(store.get(wakeKey("ses_parent", "msg_report"))).toEqual({
      at: 100_000,
      text: "<courier from=\"ses_child\">done</courier>",
      description: "Message from ses_child",
      running: false,
      idleAt: 100_000,
    })
  })

  test("one enqueued for a session running a turn is watched as running, and the person's prompts and others' messages not at all", async () => {
    const { ports, store } = fakePorts({ ses_parent: [assistant()] })
    await handle(ports, enqueued())
    await handle(ports, enqueued("ses_parent", "msg_other", 100_000, { source: "someone" }))
    await handle(ports, { ...enqueued("ses_parent", "msg_user"), data: { sessionID: "ses_parent", inboxID: "msg_user", item: { type: "user", payload: { text: "hi" } } } })
    expect([...store.keys()]).toEqual([wakeKey("ses_parent", "msg_report")])
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
  })

  test("one sent without a wake, which waits for the next turn, is not watched, so it is not sent again or flagged stalled", async () => {
    const { ports, store, sent, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued("ses_parent", "msg_settled", 100_000, { source: "courier", from: "ses_child", resume: false }))
    expect(store.size).toBe(0)
    at(100_000 + WAKE_MS * 3)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
    expect(await stalledAmong(ports, ["ses_parent"])).toEqual(new Map())
  })

  test("its delivery or cancellation ends the watch", async () => {
    const { ports, store } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    await handle(ports, enqueued("ses_parent", "msg_second"))
    await handle(ports, event("session.inbox.delivered", "ses_parent", 100_100, { inboxID: "msg_report" }))
    await handle(ports, event("session.inbox.cancelled", "ses_parent", 100_100, { inboxID: "msg_second" }))
    expect(store.size).toBe(0)
  })

  test("a turn starting marks it running; one ending keeps it waiting from then, unless the turn took it", async () => {
    const { ports, messages } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    await handle(ports, enqueued("ses_parent", "msg_taken"))
    await handle(ports, event("session.execution.started", "ses_parent", 100_500))
    expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([
      [true, undefined],
      [true, undefined],
    ])
    messages.ses_parent = [idle(), { id: "msg_taken", type: "synthetic" }, assistant(), idle("msg_idle_2")]
    await handle(ports, event("session.execution.succeeded", "ses_parent", 101_000))
    expect(await wakeStore(ports.storage).of("ses_parent")).toEqual([
      expect.objectContaining({ inboxID: "msg_report", running: false, idleAt: 101_000 }),
    ])
  })

  test("a deleted session's watched messages are forgotten", async () => {
    const { ports, store } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    await handle(ports, event("session.deleted"))
    expect(store.size).toBe(0)
  })
})

describe("waking a session whose wake was missed", () => {
  test("a message left waiting in an idle session is sent again under its inbox id once WAKE_MS has passed, and only once", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    at(100_000 + WAKE_MS - 1)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        id: "msg_report",
        text: "<courier from=\"ses_child\">done</courier>",
        description: "Message from ses_child",
        metadata: { source: "courier", wake: "again" },
        delivery: "steer",
      },
    ])
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ rewoken: 100_000 + WAKE_MS })
  })

  test("a session that still does not take it WAKE_MS after the wake again is flagged stalled, and is not woken a third time", async () => {
    const { ports, sent, at, logged } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    at(100_000 + 2 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ stalled: 100_000 + 2 * WAKE_MS })
    expect(await stalledAmong(ports, ["ses_parent", "ses_other"])).toEqual(new Map([["ses_parent", 100_000]]))
    at(100_000 + 5 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect(logged.some((line) => line.includes("flagged stalled"))).toBe(true)
  })

  test("a stalled session's flag goes once the message is delivered, as when the person prompts it", async () => {
    const { ports, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    at(100_000 + 2 * WAKE_MS)
    await wakeMissed(ports, new Set())
    await handle(ports, event("session.inbox.delivered", "ses_parent", 200_000, { inboxID: "msg_report" }))
    expect(await stalledAmong(ports, ["ses_parent"])).toEqual(new Map())
  })

  test("a wake that was only slow, whose turn started within WAKE_MS, is left alone", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    await handle(ports, event("session.execution.started", "ses_parent", 100_000 + WAKE_MS - 1_000))
    at(100_000 + 3 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
  })

  test("a session that was running anyway is not woken, however long its turn takes", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [assistant()] })
    await handle(ports, enqueued())
    at(100_000 + 10 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
  })

  test("but one whose turn ends without taking it is woken WAKE_MS after that end", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [assistant()] })
    await handle(ports, enqueued())
    await handle(ports, event("session.execution.interrupted", "ses_parent", 200_000, { reason: "user" }))
    at(200_000 + WAKE_MS - 1)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
    at(200_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
  })

  test("a turn the wake again starts may take the message before the send returns, and the watch stays over", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    const synthetic = ports.session.synthetic
    ;(ports.session as { synthetic: unknown }).synthetic = async (input: any) => {
      await handle(ports, event("session.execution.started", "ses_parent", 140_000))
      await handle(ports, event("session.inbox.delivered", "ses_parent", 140_000, { inboxID: "msg_report" }))
      return synthetic(input)
    }
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect(await wakeStore(ports.storage).all()).toEqual([])
  })

  test("a turn a plain decline ended keeps the message waiting from then and wakes it WAKE_MS later", async () => {
    const { ports, sent, at, messages } = fakePorts({ ses_parent: [assistant()] })
    await handle(ports, enqueued())
    messages.ses_parent = [assistant(), { ...assistant("msg_declined"), error: { type: "aborted" } } as Message, idle("msg_ended"), { id: "msg_switch", type: "model-switched" }]
    await handle(ports, event("session.execution.interrupted", "ses_parent", 200_000, { reason: "user" }))
    expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([[false, 200_000]])
    at(200_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
  })

  describe("a turn a shutdown stops, between steps or during one", () => {
    const cutOff = async (during: boolean) => {
      const fake = fakePorts({ ses_parent: [assistant()] })
      fake.times.ses_parent = { created: 0, updated: 95_000, busy: 90_000 }
      await handle(fake.ports, enqueued())
      expect((await wakeStore(fake.ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
      if (during) fake.messages.ses_parent = [assistant(), { ...assistant("msg_cut"), error: { type: "aborted", message: "Step interrupted" } } as Message]
      await handle(fake.ports, event("session.execution.interrupted", "ses_parent", 200_000, { reason: "shutdown" }))
      return fake
    }

    test.each([false, true])("keeps the message waiting from then, as any end does (during a step: %p)", async (during) => {
      const { ports } = await cutOff(during)
      expect((await wakeStore(ports.storage).of("ses_parent")).map((wake) => [wake.running, wake.idleAt])).toEqual([[false, 200_000]])
    })

    test.each([false, true])("where no start resumes it, as under opencode serve, the message is sent again after the restart (during a step: %p)", async (during) => {
      const { ports, sent, at, logged } = await cutOff(during)
      at(260_000 + WAKE_MS)
      await wakeMissed(ports, new Set())
      expect(sent).toEqual([expect.objectContaining({ sessionID: "ses_parent", id: "msg_report", metadata: { source: "courier", wake: "again" } })])
      expect(logged).toEqual(["courier wake: ses_parent left message msg_report waiting while idle; woken again"])
    })

    test.each([false, true])("where the background service resumes it, the turn is found running though no one saw it start, and nothing is sent (during a step: %p)", async (during) => {
      const { ports, sent, at, messages, times, logged } = await cutOff(during)
      messages.ses_parent = [...messages.ses_parent!, { id: "msg_restart", type: "synthetic" }, assistant("msg_resumed")]
      times.ses_parent = { created: 0, updated: 95_000, busy: 250_000 }
      at(260_000 + WAKE_MS)
      await wakeMissed(ports, new Set())
      await wakeMissed(ports, new Set())
      expect(sent).toEqual([])
      expect(logged).toEqual([])
      expect(await wakeStore(ports.storage).of("ses_parent")).toEqual([expect.objectContaining({ running: true })])
      expect((await wakeStore(ports.storage).of("ses_parent"))[0]?.idleAt).toBeUndefined()
    })

    test("the resumed turn that takes the message ends the watch", async () => {
      const { ports, sent, at } = await cutOff(true)
      await handle(ports, event("session.execution.started", "ses_parent", 250_000))
      expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
      await handle(ports, event("session.inbox.delivered", "ses_parent", 251_000, { inboxID: "msg_report" }))
      at(260_000 + WAKE_MS)
      await wakeMissed(ports, new Set())
      expect(sent).toEqual([])
      expect(await wakeStore(ports.storage).all()).toEqual([])
    })
  })

  describe("a turn a shutdown stops while it has a message to take, its end seen by no instance", () => {
    const BOOTED = 500_000
    const CUT = 200_000

    const unseen = async () => {
      const fake = fakePorts({ ses_parent: [assistant()] })
      fake.times.ses_parent = { created: 0, updated: 95_000, busy: 90_000 }
      await handle(fake.ports, enqueued())
      fake.messages.ses_parent = [assistant(), { ...assistant("msg_cut"), error: { type: "aborted", message: "Step interrupted" }, time: { completed: CUT } } as Message]
      fake.at(BOOTED + RESTART_GRACE_MS)
      return { ...fake, tick: (booted = BOOTED) => wakeMissed(fake.ports, new Set(), undefined, booted) }
    }

    test("the watch stays the running turn's for the minute the background service has to resume it, then the message counts as waiting since the cut and is sent again", async () => {
      const { ports, sent, at, tick, logged } = await unseen()
      at(BOOTED + RESTART_GRACE_MS - 1)
      await tick()
      expect(sent).toEqual([])
      expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })

      at(BOOTED + RESTART_GRACE_MS)
      await tick()
      expect(sent).toEqual([expect.objectContaining({ sessionID: "ses_parent", id: "msg_report", metadata: { source: "courier", wake: "again" } })])
      expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: false, idleAt: CUT, rewoken: BOOTED + RESTART_GRACE_MS })
      expect(logged).toEqual(["courier wake: ses_parent left message msg_report waiting while idle; woken again"])
    })

    test("a session courier did not spawn, a root among them, gets its waiting message and nothing else", async () => {
      const { sent, tick } = await unseen()
      await tick()
      await tick()
      expect(sent).toHaveLength(1)
    })

    test("where the background service resumed the turn, the watch stays that turn's and nothing is sent", async () => {
      const { ports, sent, tick, messages, times } = await unseen()
      messages.ses_parent = [...messages.ses_parent!, { id: "msg_restart", type: "synthetic" }]
      times.ses_parent = { created: 0, updated: 95_000, busy: BOOTED + 400 }
      await tick()
      expect(sent).toEqual([])
      expect(await wakeStore(ports.storage).of("ses_parent")).toEqual([expect.objectContaining({ running: true })])
    })

    test("a turn that started in this server is the running one: its transcript is not read", async () => {
      const { ports, sent, tick, times } = await unseen()
      times.ses_parent = { created: 0, updated: BOOTED + 5, busy: BOOTED + 5 }
      ;(ports.session as { context: unknown }).context = async () => {
        throw new Error("not to be read")
      }
      await tick()
      expect(sent).toEqual([])
      expect(await wakeStore(ports.storage).of("ses_parent")).toEqual([expect.objectContaining({ running: true })])
    })

    test("so is one the watch was made in, after this server started", async () => {
      const { ports, sent, tick } = await unseen()
      await tick(50_000)
      expect(sent).toEqual([])
      expect(await wakeStore(ports.storage).of("ses_parent")).toEqual([expect.objectContaining({ running: true })])
    })

    test("a message the turn took before the shutdown ends the watch", async () => {
      const { ports, sent, tick, messages } = await unseen()
      messages.ses_parent = [assistant(), { id: "msg_report", type: "synthetic" }, messages.ses_parent![1]!]
      await tick()
      expect(sent).toEqual([])
      expect(await wakeStore(ports.storage).all()).toEqual([])
    })

    test("where the session is a child that owes its report, the tick that starts it again sends the waiting message too, for one turn to take both", async () => {
      const { ports, sent, tick } = await unseen()
      const children = childStore(ports.storage)
      await children.record({ sessionID: "ses_parent", parentID: "ses_top", title: "Mid", directory: "/repo", isolated: false, createdAt: 1, reports: "status" })
      await children.prompted("ses_parent", 80_000)
      await tick()
      expect(sent.map((message) => [message.sessionID, message.id, message.metadata])).toEqual([
        ["ses_parent", undefined, { source: "courier", restart: "cut-off" }],
        ["ses_parent", "msg_report", { source: "courier", wake: "again" }],
      ])
      await tick()
      expect(sent).toHaveLength(2)
    })
  })

  test("and a session woken again whose turn runs when it would be flagged stalled is not flagged", async () => {
    const { ports, at, messages, times } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    messages.ses_parent = [idle(), assistant("msg_busy")]
    times.ses_parent = { created: 0, updated: 100_000 + WAKE_MS + 1_000, idle: 1 }
    at(100_000 + 2 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(await stalledAmong(ports, ["ses_parent"])).toEqual(new Map())
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true, rewoken: 100_000 + WAKE_MS })
  })

  test("but one whose transcript cannot be read when it would be woken again is woken again, not left unwatched as running", async () => {
    const { ports, sent, at, times } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    times.ses_parent = { created: 0, updated: 100_000 }
    ;(ports.session as { context: unknown }).context = async () => {
      throw new Error("db locked")
    }
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: false, rewoken: 100_000 + WAKE_MS })
  })

  test("on 2.2.2, one whose session shows no execution started since it was left waiting is woken again by its busy time alone, its transcript unread", async () => {
    const { ports, sent, at, messages, times } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    times.ses_parent = { created: 0, updated: 100_000, idle: 99_000, busy: 98_000 }
    messages.ses_parent = [idle(), assistant("msg_busy")]
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: false, rewoken: 100_000 + WAKE_MS })
    times.ses_parent = { created: 0, updated: 100_000, idle: 99_000, busy: 100_000 + WAKE_MS }
    messages.ses_parent = [idle()]
    at(100_000 + 2 * WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect(await stalledAmong(ports, ["ses_parent"])).toEqual(new Map())
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true, rewoken: 100_000 + WAKE_MS })
  })

  test("and one whose session shows an execution started since it arrived, the start this instance missed, is marked running, not woken again", async () => {
    const { ports, sent, at, times } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    times.ses_parent = { created: 0, updated: 99_000, idle: 99_000, busy: 100_000 }
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toEqual([])
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
  })

  test("but one started since and ended, its end missed, is at rest: the message is woken again, not left to a turn that is over", async () => {
    const { ports, sent, at, times } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    times.ses_parent = { created: 0, updated: 101_000, idle: 102_000, busy: 100_500 }
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: false, rewoken: 100_000 + WAKE_MS })
  })

  test("but a start before the session was last seen idle with it waiting is the turn that ended then: it is woken again", async () => {
    const { ports, sent, at, messages, times } = fakePorts({ ses_parent: [assistant()] })
    await handle(ports, enqueued())
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: true })
    messages.ses_parent = [assistant(), idle()]
    await handle(ports, event("session.execution.succeeded", "ses_parent", 150_000))
    times.ses_parent = { created: 0, updated: 150_000, idle: 150_000, busy: 120_000 }
    at(150_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
    expect((await wakeStore(ports.storage).of("ses_parent"))[0]).toMatchObject({ running: false, idleAt: 150_000, rewoken: 150_000 + WAKE_MS })
  })

  test("and drops the watch on a message the turn took before a decline or a shutdown ended it", async () => {
    for (const reason of ["user", "shutdown"]) {
      const { ports, messages } = fakePorts({ ses_parent: [assistant()] })
      await handle(ports, enqueued())
      messages.ses_parent = [assistant(), { id: "msg_report", type: "synthetic" }, { ...assistant("msg_declined"), error: { type: "aborted" } } as Message, ...(reason === "user" ? [idle("msg_ended")] : [])]
      await handle(ports, event("session.execution.interrupted", "ses_parent", 200_000, { reason }))
      expect(await wakeStore(ports.storage).all()).toEqual([])
    }
  })

  test("a message another tick of the process has claimed is left to it", async () => {
    const { ports, sent, at } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set(["wake ses_parent msg_report"]))
    expect(sent).toEqual([])
  })

  test("a wake again that fails is logged, and tried again at the next tick", async () => {
    const { ports, sent, at, logged } = fakePorts({ ses_parent: [idle()] })
    await handle(ports, enqueued())
    const synthetic = ports.session.synthetic
    ;(ports.session as { synthetic: unknown }).synthetic = async () => {
      throw new Error("session not found")
    }
    at(100_000 + WAKE_MS)
    await wakeMissed(ports, new Set())
    expect(logged.some((line) => line.includes("could not wake ses_parent again"))).toBe(true)
    ;(ports.session as { synthetic: unknown }).synthetic = synthetic
    await wakeMissed(ports, new Set())
    expect(sent).toHaveLength(1)
  })
})

test("waitsInInbox counts a message waiting or, unless told not to, stalled in an idle session, not one a running turn is to take", async () => {
  const { ports, at } = fakePorts({ ses_parent: [assistant()], ses_idle: [idle()] })
  await handle(ports, enqueued())
  expect(await waitsInInbox(ports, "ses_parent")).toBe(false)
  await handle(ports, enqueued("ses_idle"))
  expect(await waitsInInbox(ports, "ses_idle")).toBe(true)
  at(100_000 + WAKE_MS)
  await wakeMissed(ports, new Set())
  at(100_000 + 2 * WAKE_MS)
  await wakeMissed(ports, new Set())
  expect((await wakeStore(ports.storage).of("ses_idle"))[0]).toMatchObject({ stalled: 100_000 + 2 * WAKE_MS })
  expect(await waitsInInbox(ports, "ses_idle")).toBe(true)
  expect(await waitsInInbox(ports, "ses_idle", { stalled: false })).toBe(false)
  expect(await waitsInInbox(ports, "ses_none")).toBe(false)
})

test("missed reads only the stored watch: idle past WAKE_MS since it arrived, went idle or was woken again", () => {
  const wake = { sessionID: "s", inboxID: "m", at: 0, text: "t", running: false }
  expect(missed(wake, WAKE_MS)).toBe(true)
  expect(missed({ ...wake, idleAt: 10 }, WAKE_MS)).toBe(false)
  expect(missed({ ...wake, rewoken: 10 }, WAKE_MS)).toBe(false)
  expect(missed({ ...wake, running: true }, WAKE_MS)).toBe(false)
  expect(missed({ ...wake, stalled: 5 }, 10 * WAKE_MS)).toBe(false)
})
