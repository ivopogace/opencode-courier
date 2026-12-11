import { describe, expect, test } from "bun:test"
import { envelope } from "../src/kernel/protocol.js"
import { asksPermission } from "../src/person/permission.js"
import { asksQuestion } from "../src/person/question/index.js"
import { isScheduled } from "../src/scheduling/index.js"
import { noteEnqueued, notePrompt, reportSilent, waitsOn } from "../src/tree/events.js"
import { nudgeSilent, onIdle } from "../src/tree/nudge.js"
import { reportOf } from "../src/tree/report.js"
import { send } from "../src/tree/send.js"
import { childStore, nudgedKey, promptKey } from "../src/tree/store.js"
import { reportReminder } from "../src/tree/text.js"
import { watchWake } from "../src/tree/wake.js"
import type { CourierPorts, WatchPorts } from "../src/tree/ports.js"
import { child, fakePorts, request } from "./fixtures/events.js"
import { withInstructions } from "./fixtures/instructions.js"

const outside = waitsOn(asksPermission, asksQuestion, isScheduled)

const idle = (sessionID = "ses_child", background: { sessionID: string }[] = []) => ({ sessionID, background })

const delivered = (id: string, created: number, inboxID?: string, sessionID = "ses_child") => ({
  id,
  type: "session.inbox.delivered",
  created,
  data: { sessionID, ...(inboxID ? { inboxID } : {}) },
})

const succeeded = (id: string, created: number) => ({ id, type: "session.execution.succeeded", created, data: { sessionID: "ses_child" } })

async function prompted(pending: Parameters<typeof fakePorts>[1] = []) {
  const fake = fakePorts([], pending)
  await childStore(fake.ports.storage).record(child())
  await notePrompt(fake.ports, delivered("evt_d", 100))
  return fake
}

function reportFrom(ports: WatchPorts, now: number) {
  const courier = { session: { synthetic: async () => ({ id: "msg_r" }), ...withInstructions() }, storage: ports.storage, now: () => now } as unknown as CourierPorts
  return send(courier, "ses_child", { sessionID: "ses_parent", message: "done", status: "done" })
}

describe("nudgeSilent", () => {
  test("reminds a child about to go idle owing a report, once, in its own execution and without a wake", async () => {
    const { ports, sent, store } = await prompted()

    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(true)

    expect(sent).toEqual([
      {
        sessionID: "ses_child",
        text: envelope("courier", reportReminder("ses_parent"), { reminder: "report" }),
        description: "Reminded to report",
        metadata: { source: "courier", reminder: "report", resume: false },
        delivery: "steer",
        resume: false,
      },
    ])
    expect(store.get(nudgedKey("ses_child"))).toEqual({ at: 1_000_000, inboxID: "msg_1" })
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(false)
    expect(sent).toHaveLength(1)
  })

  test("sends one reminder however many hooks run at once", async () => {
    const { ports, sent } = await prompted()
    const seen = new Set<string>()

    await Promise.all([nudgeSilent(ports, seen, outside, idle()), nudgeSilent(ports, seen, outside, idle())])

    expect(sent).toHaveLength(1)
  })

  test("leaves a session courier_spawn did not start, one that reported, and one courier_stop stopped", async () => {
    const { ports, sent } = await prompted()
    expect(await nudgeSilent(ports, new Set(), outside, idle("ses_parent"))).toBe(false)

    const reported = await prompted()
    await reportFrom(reported.ports, 150)
    expect(await nudgeSilent(reported.ports, new Set(), outside, idle())).toBe(false)

    const stopped = await prompted()
    await childStore(stopped.ports.storage).stopped("ses_child", 150)
    expect(await nudgeSilent(stopped.ports, new Set(), outside, idle())).toBe(false)

    expect([...sent, ...reported.sent, ...stopped.sent]).toEqual([])
  })

  test("leaves a child that reported before its own check-in fired, but reminds one its parent's scheduled message reached", async () => {
    const enqueued = (inboxID: string, from: string) => ({
      data: { sessionID: "ses_child", inboxID, item: { type: "synthetic", payload: { metadata: { source: "courier", from, scheduled: "lat_1", scheduledAt: 120 } } } },
    })
    const own = await prompted()
    const inbox = new Map<string, string>()
    await reportFrom(own.ports, 150)
    await noteEnqueued(own.ports, inbox, enqueued("inb_1", "ses_child"))
    expect(await notePrompt(own.ports, delivered("evt_l", 200, "inb_1"), inbox)).toBe(false)
    expect(await nudgeSilent(own.ports, new Set(), outside, idle())).toBe(false)
    expect(own.sent).toEqual([])

    const parents = await prompted()
    await reportFrom(parents.ports, 150)
    await noteEnqueued(parents.ports, inbox, enqueued("inb_2", "ses_parent"))
    expect(await notePrompt(parents.ports, delivered("evt_l", 200, "inb_2"), inbox)).toBe(true)
    expect(await nudgeSilent(parents.ports, new Set(), outside, idle())).toBe(true)
  })

  test("leaves a child that reported before its own child's status-less message, but reminds one its parent's message reached", async () => {
    const enqueued = (inboxID: string, from: string) => ({
      data: { sessionID: "ses_child", inboxID, item: { type: "synthetic", payload: { metadata: { source: "courier", from } } } },
    })
    const own = await prompted()
    const inbox = new Map<string, string>()
    await childStore(own.ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    await reportFrom(own.ports, 150)
    await noteEnqueued(own.ports, inbox, enqueued("inb_1", "ses_grandchild"))
    expect(await notePrompt(own.ports, delivered("evt_m", 200, "inb_1"), inbox)).toBe(false)
    expect(await nudgeSilent(own.ports, new Set(), outside, idle())).toBe(false)
    expect(own.sent).toEqual([])

    const parents = await prompted()
    await reportFrom(parents.ports, 150)
    await noteEnqueued(parents.ports, inbox, enqueued("inb_2", "ses_parent"))
    expect(await notePrompt(parents.ports, delivered("evt_m", 200, "inb_2"), inbox)).toBe(true)
    expect(await nudgeSilent(parents.ports, new Set(), outside, idle())).toBe(true)
  })

  test("leaves a child that reported done before its own child's later done, but reminds one whose own child then reported failed, partial or blocked, until it answers the blocked one", async () => {
    const reportedThenHeard = async (status: "done" | "failed" | "partial" | "blocked") => {
      const fake = await prompted()
      const children = childStore(fake.ports.storage)
      await children.record({ ...child("ses_child"), sessionID: "ses_grandchild" })
      await notePrompt(fake.ports, delivered("evt_g", 110, undefined, "ses_grandchild"))
      await reportFrom(fake.ports, 150)
      const courier = { session: { synthetic: async () => ({ id: "msg_g" }), ...withInstructions() }, storage: fake.ports.storage, now: () => 190 } as unknown as CourierPorts
      await send(courier, "ses_grandchild", { sessionID: "ses_child", message: status, status })
      const inbox = new Map<string, string>()
      await noteEnqueued(fake.ports, inbox, { data: { sessionID: "ses_child", inboxID: "inb_1", item: { type: "synthetic", payload: { metadata: { source: "courier", from: "ses_grandchild", status } } } } })
      return { ...fake, prompt: await notePrompt(fake.ports, delivered("evt_m", 200, "inb_1"), inbox) }
    }

    const done = await reportedThenHeard("done")
    expect(done.prompt).toBe(false)
    expect(await nudgeSilent(done.ports, new Set(), outside, idle())).toBe(false)
    expect(done.sent).toEqual([])

    for (const status of ["failed", "partial", "blocked"] as const) {
      const heard = await reportedThenHeard(status)
      expect(heard.prompt).toBe(true)
      expect(await nudgeSilent(heard.ports, new Set(), outside, idle())).toBe(true)
    }

    const answered = await reportedThenHeard("blocked")
    await notePrompt(answered.ports, delivered("evt_a", 210, undefined, "ses_grandchild"))
    expect(await nudgeSilent(answered.ports, new Set(), outside, idle())).toBe(false)
  })

  test("leaves a child that reported before OpenCode's report of a session on its own roster, as one 1.1.0 started with native: true gets, but reminds one a subagent's report reached", async () => {
    const enqueued = (inboxID: string, childID: string) => ({
      data: { sessionID: "ses_child", inboxID, item: { type: "synthetic", payload: { metadata: { source: "subagent", childID, agent: "subagent", state: "completed" } } } },
    })
    const own = await prompted()
    const inbox = new Map<string, string>()
    await childStore(own.ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild", native: true })
    await reportFrom(own.ports, 150)
    await noteEnqueued(own.ports, inbox, enqueued("inb_1", "ses_grandchild"))
    expect(await notePrompt(own.ports, delivered("evt_h", 200, "inb_1"), inbox)).toBe(false)
    expect(await nudgeSilent(own.ports, new Set(), outside, idle())).toBe(false)
    expect(own.sent).toEqual([])

    const subagent = await prompted()
    await reportFrom(subagent.ports, 150)
    await noteEnqueued(subagent.ports, inbox, enqueued("inb_2", "ses_subagent"))
    expect(await notePrompt(subagent.ports, delivered("evt_h", 200, "inb_2"), inbox)).toBe(true)
    expect(await nudgeSilent(subagent.ports, new Set(), outside, idle())).toBe(true)
  })

  test("counts OpenCode's report of a session it dropped from its roster as a prompt, like a subagent's", async () => {
    const { ports } = await prompted()
    const inbox = new Map<string, string>()
    const children = childStore(ports.storage)
    await children.record({ ...child("ses_child"), sessionID: "ses_grandchild", native: true })
    await reportFrom(ports, 150)
    await children.remove("ses_child", "ses_grandchild")
    await noteEnqueued(ports, inbox, {
      data: { sessionID: "ses_child", inboxID: "inb_1", item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_grandchild", agent: "subagent", state: "completed" } } } },
    })

    expect(await notePrompt(ports, delivered("evt_h", 200, "inb_1"), inbox)).toBe(true)
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(true)
  })

  test("reminds a child whose own message, scheduled after it reported, reached it (#514)", async () => {
    const enqueued = (inboxID: string, scheduledAt: number) => ({
      data: { sessionID: "ses_child", inboxID, item: { type: "synthetic", payload: { metadata: { source: "courier", from: "ses_child", scheduled: "lat_1", scheduledAt } } } },
    })
    const after = await prompted()
    const inbox = new Map<string, string>()
    await reportFrom(after.ports, 150)
    await noteEnqueued(after.ports, inbox, enqueued("inb_1", 160))
    expect(await notePrompt(after.ports, delivered("evt_l", 200, "inb_1"), inbox)).toBe(true)
    expect(await nudgeSilent(after.ports, new Set(), outside, idle())).toBe(true)
  })

  test("leaves a child that waits on a permission request or a session of its own", async () => {
    const asking = await prompted([request])
    expect(await nudgeSilent(asking.ports, new Set(), outside, idle())).toBe(false)

    const splitting = await prompted()
    await childStore(splitting.ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    await notePrompt(splitting.ports, delivered("evt_g", 110, undefined, "ses_grandchild"))
    expect(await nudgeSilent(splitting.ports, new Set(), outside, idle())).toBe(false)

    expect([...asking.sent, ...splitting.sent]).toEqual([])
  })

  test("leaves a child with background work of its own, which wakes it, but not one whose work runs below it", async () => {
    const { ports, sent } = await prompted()

    expect(await nudgeSilent(ports, new Set(), outside, idle("ses_child", [{ sessionID: "ses_child" }]))).toBe(false)
    expect(sent).toEqual([])
    expect(await nudgeSilent(ports, new Set(), outside, idle("ses_child", [{ sessionID: "ses_below" }]))).toBe(true)
  })

  test("its delivery is not a prompt: the child still owes the same report, and its parent is told if it ends without one", async () => {
    const { ports, sent, store } = await prompted()
    await nudgeSilent(ports, new Set(), outside, idle())

    expect(await notePrompt(ports, delivered("evt_n", 200, "msg_1"))).toBe(false)
    expect(store.get(promptKey("ses_child"))).toEqual({ at: 100 })
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(false)

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 300), outside)).toEqual(["ses_parent"])
    expect(sent.map((item: any) => item.sessionID)).toEqual(["ses_child", "ses_parent"])
  })

  test("its delivery is not a prompt when its inbox id was never noted, as the call failed after admitting it", async () => {
    const { ports, sent, store } = await prompted()
    const admitted: any[] = []
    const failing = {
      ...ports,
      session: {
        ...ports.session,
        synthetic: async (input: any) => {
          admitted.push(input)
          throw new Error("timed out")
        },
      },
    } as WatchPorts
    expect(await onIdle(failing, new Set(), outside, idle())).toBe(false)
    expect(store.get(nudgedKey("ses_child"))).toEqual({ at: 1_000_000, failed: true })
    const inbox = new Map<string, string>()
    const { sessionID, text, description, metadata } = admitted[0]

    await noteEnqueued(ports, inbox, { data: { sessionID, inboxID: "inb_r", item: { type: "synthetic", payload: { text, description, metadata } } } })
    expect(await notePrompt(ports, delivered("evt_n", 1_000_100, "inb_r"), inbox)).toBe(false)
    expect(store.get(promptKey("ses_child"))).toEqual({ at: 100 })
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(true)
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(false)
    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 1_000_200), outside)).toEqual(["ses_parent"])
    expect(sent.map((item: any) => item.sessionID)).toEqual(["ses_child", "ses_parent"])
  })

  test("a reminder whose call fails is tried once more at the next idle, and never a third time (#749)", async () => {
    const { ports, sent, store } = await prompted()
    const seen = new Set<string>()
    const calls: any[] = []
    const failing = {
      ...ports,
      session: {
        ...ports.session,
        synthetic: async (input: any) => {
          calls.push(input)
          throw new Error("inbox closed")
        },
      },
    } as WatchPorts

    expect(await onIdle(failing, seen, outside, idle())).toBe(false)
    expect(store.get(nudgedKey("ses_child"))).toEqual({ at: 1_000_000, failed: true })
    expect(await onIdle(failing, seen, outside, idle())).toBe(false)
    expect(store.get(nudgedKey("ses_child"))).toEqual({ at: 1_000_000 })
    expect(await onIdle(failing, seen, outside, idle())).toBe(false)
    expect(await nudgeSilent(ports, seen, outside, idle())).toBe(false)

    expect(calls).toHaveLength(2)
    expect(sent).toEqual([])
  })

  test("a reminder that fails once and then goes through is noted by its inbox id, and not sent again", async () => {
    const { ports, sent, store } = await prompted()
    const seen = new Set<string>()
    const failing = { ...ports, session: { ...ports.session, synthetic: async () => Promise.reject(new Error("inbox closed")) } } as WatchPorts

    expect(await onIdle(failing, seen, outside, idle())).toBe(false)
    expect(await nudgeSilent(ports, seen, outside, idle())).toBe(true)
    expect(await nudgeSilent(ports, seen, outside, idle())).toBe(false)

    expect(sent).toHaveLength(1)
    expect(store.get(nudgedKey("ses_child"))).toEqual({ at: 1_000_000, inboxID: "msg_1" })
  })

  test("a failed reminder for an older prompt does not hold back the one for a new prompt", async () => {
    const { ports, sent } = await prompted()
    const failing = { ...ports, session: { ...ports.session, synthetic: async () => Promise.reject(new Error("inbox closed")) } } as WatchPorts
    await onIdle(failing, new Set(), outside, idle())
    await onIdle(failing, new Set(), outside, idle())
    await notePrompt(ports, delivered("evt_d2", 1_000_200, "msg_other"))

    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(true)
    expect(sent).toHaveLength(1)
  })

  test("reminds again once a new prompt reaches the child", async () => {
    const { ports, sent } = await prompted()
    await nudgeSilent(ports, new Set(), outside, idle())
    await reportFrom(ports, 1_000_100)
    await notePrompt(ports, delivered("evt_d2", 1_000_200, "msg_other"))

    expect((await reportOf(childStore(ports.storage), "ses_child"))?.owes).toBe(true)
    expect(await nudgeSilent(ports, new Set(), outside, idle())).toBe(true)
    expect(sent).toHaveLength(2)
  })

  test("the missed-wake watch leaves it be", async () => {
    const { ports, sent, store } = await prompted()
    await nudgeSilent(ports, new Set(), outside, idle())
    const { sessionID, text, description, metadata } = sent[0]

    expect(await watchWake(ports, { data: { sessionID, inboxID: "msg_1", item: { type: "synthetic", payload: { text, description, metadata } } } })).toBe(false)
    expect([...store.keys()].filter((key) => key.startsWith("wake/"))).toEqual([])
  })

  test("a failure is logged, never thrown, as a failed hook fails the execution", async () => {
    const { ports, logged } = await prompted()
    const failing = { ...ports, session: { ...ports.session, synthetic: async () => Promise.reject(new Error("inbox closed")) } } as WatchPorts

    expect(await onIdle(failing, new Set(), outside, idle())).toBe(false)
    expect(logged).toEqual(["courier idle: could not remind ses_child to report: Error: inbox closed"])
  })
})
