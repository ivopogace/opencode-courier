import { describe, expect, test } from "bun:test"
import { envelope } from "../src/kernel/protocol.js"
import { BRIEF_FIRST_LINE, failureNotice, silentNotice, typedNotice, withdrawnNotice, withheldNotice, type TypedReader } from "../src/tree/text.js"
import { personEvents } from "../src/person/events.js"
import type { PersonState } from "../src/person/index.js"
import { asksPermission, type PermissionAsked } from "../src/person/permission.js"
import { open, type Hub, type Member } from "../src/platform/hub.js"
import { resetHub } from "./fixtures/reset.js"
import { send } from "../src/tree/send.js"
import { awaited, reportOf } from "../src/tree/report.js"
import { cleanup } from "../src/tree/cleanup.js"
import { forgetChild } from "../src/tree/forget.js"
import { childStore, passedKey, promptKey, settledKey, toldKey, typedKey, wakeStore, withheldKey } from "../src/tree/store.js"
import {
  noteDeleted,
  noteInterrupted,
  noteEnqueued,
  notePrompt,
  reportFailure,
  reportSilent,
  treeEvents,
  waitsOn,
  type ExecutionFailed,
  type SessionEvent,
} from "../src/tree/events.js"
import type { CourierPorts, WatchPorts, WatchState } from "../src/tree/ports.js"
import { follow, watchFromHub } from "../src/platform/events.js"
import { isScheduled } from "../src/scheduling/index.js"
import { asksQuestion } from "../src/person/question/index.js"
import { asked, child, fakePorts, fresh, replied, request, settled, shown } from "./fixtures/events.js"
import { withInstructions } from "./fixtures/instructions.js"

const outside = waitsOn(asksPermission, asksQuestion, isScheduled)

const modules = (state: WatchState & PersonState) => [treeEvents(state, outside), personEvents(state)]

const watchChildren = (ports: WatchPorts, state: WatchState & PersonState, signal: AbortSignal, retryMs?: number) =>
  follow(ports, modules(state), signal, retryMs)

const owesReport = async (storage: Parameters<typeof childStore>[0], sessionID: string) => (await reportOf(childStore(storage), sessionID))?.owes

const blocked = { type: "provider.auth", message: "This model is not available in your country", status: 403 }

const failed = (sessionID = "ses_child", id = "evt_1"): ExecutionFailed & { type: string } => ({
  id,
  type: "session.execution.failed",
  data: { sessionID, error: blocked },
})


describe("reportFailure", () => {
  test("tells the parent which child failed and why, waking it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())

    const told = await reportFailure(ports, new Set(), failed())

    expect(told).toEqual(["ses_parent"])
    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        text: envelope("ses_child", failureNotice("Fix the bug", blocked), { failed: "provider.auth" }),
        description: "Session ses_child failed",
        metadata: { source: "courier", from: "ses_child", failed: true },
        delivery: "steer",
      },
    ])
    expect(sent[0].text).toContain("failed: This model is not available in your country (provider.auth, status 403)")
    expect(sent[0].text).toContain("will not report back on its own")
  })

  test("names the sessions still running under the failed one, which still counts, and offers no replacement (#462)", async () => {
    const { ports, sent } = fakePorts()
    ;(ports.session as any).get = async ({ sessionID }: { sessionID: string }) => ({
      time: sessionID === "ses_done" ? { created: 1, updated: 5, idle: 5 } : { created: 1, updated: 5 },
    })
    const children = childStore(ports.storage)
    await children.record(child())
    await children.record({ ...child("ses_child"), sessionID: "ses_grand", title: "Write the tests" })
    await children.record({ ...child("ses_grand"), sessionID: "ses_done", title: "Read the spec" })
    await children.settled("ses_done", "report", 2)

    await reportFailure(ports, new Set(), failed())

    expect(sent[0].text).toBe(envelope("ses_child", failureNotice("Fix the bug", blocked, 1_000_000, ["Write the tests"]), { failed: "provider.auth" }))
    expect(sent[0].text).toContain('It has 1 session of its own still running ("Write the tests"), whose reports will wake it')
    expect(sent[0].text).toContain("still counts toward your limits")
    expect(sent[0].text).not.toContain("start a replacement")
    expect(sent[0].text).not.toContain("will not report back on its own")
  })

  test("leaves the event unclaimed when the parent cannot be told, so another watcher tells it (#750)", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => Promise.reject(new Error("inbox closed"))

    await expect(reportFailure(ports, seen, failed())).rejects.toThrow("inbox closed")
    expect(seen.has("evt_1")).toBe(false)
    ;(ports.session as any).synthetic = synthetic

    expect(await reportFailure(ports, seen, failed())).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
    expect(await reportFailure(ports, seen, failed())).toEqual([])
  })

  test("leaves the event unclaimed when the roster cannot be read (#750)", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()
    const get = ports.storage.get
    ;(ports.storage as any).get = async () => Promise.reject(new Error("disk gone"))

    await expect(reportFailure(ports, seen, failed())).rejects.toThrow("disk gone")
    ;(ports.storage as any).get = get

    expect(await reportFailure(ports, seen, failed())).toEqual(["ses_parent"])
  })

  test("leaves out a status the error does not carry", () => {
    expect(failureNotice("t", { type: "unknown", message: "boom" })).toContain("failed: boom (unknown).")
  })

  test("gives the time a provider limit lifts, from the event, and notes it for the panel (#353)", async () => {
    const { ports, sent, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    const error = { type: "provider.rate-limit", message: "Rate limit reached", status: 429, retryAfterMs: 90_000 }

    await reportFailure(ports, new Set(), { ...failed(), created: 1_000_000, data: { sessionID: "ses_child", error } })

    expect(sent[0].text).toBe(envelope("ses_child", failureNotice("Fix the bug", error, 1_000_000), { failed: "provider.rate-limit" }))
    expect(sent[0].text).toContain("asked to wait about 2 minutes")
    expect(sent[0].text).toContain("Do not message it with courier_send before then")
    expect(store.get(settledKey("ses_child"))).toEqual({ at: 1_000_000, by: "failed", resumesAt: 1_090_000 })
    expect(await reportOf(childStore(ports.storage), "ses_child")).toMatchObject({ ended: true, resumesAt: 1_090_000 })
  })

  test("takes no retry time for a failure without one, or with one that is not a positive number", async () => {
    for (const retryAfterMs of [undefined, 0, -5, Number.NaN, "soon", 1e16, 31 * 24 * 3_600_000]) {
      const { ports, sent, store } = fakePorts()
      await childStore(ports.storage).record(child())
      await reportFailure(ports, new Set(), { ...failed(), data: { sessionID: "ses_child", error: { ...blocked, retryAfterMs } as never } })
      expect(sent[0].text).not.toContain("asked to wait")
      expect(sent[0].text).toContain("Message it with courier_send to have it try again")
      expect(store.get(settledKey("ses_child"))).not.toHaveProperty("resumesAt")
    }
  })

  test("forgets the retry time once the child is prompted again", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await reportFailure(ports, new Set(), { ...failed(), created: 200, data: { sessionID: "ses_child", error: { ...blocked, retryAfterMs: 60_000 } } })
    expect(await reportOf(childStore(ports.storage), "ses_child")).toHaveProperty("resumesAt", 60_200)

    await notePrompt(ports, delivered("evt_d2", 300))
    expect(await reportOf(childStore(ports.storage), "ses_child")).not.toHaveProperty("resumesAt")
  })

  test("ignores a failed session that courier_spawn did not start", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())

    expect(await reportFailure(ports, new Set(), failed("ses_other"))).toEqual([])
    expect(sent).toEqual([])
  })

  test("reports an event once, however many plugin instances see it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()

    await Promise.all([reportFailure(ports, seen, failed()), reportFailure(ports, seen, failed())])

    expect(sent).toHaveLength(1)
  })

  test("tells nothing of a failure after courier_stop stopped the child, until it is prompted again", async () => {
    const { ports, sent, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await childStore(ports.storage).stopped("ses_child", 150)

    expect(await reportFailure(ports, new Set(), failed("ses_child", "evt_1"))).toEqual([])
    expect(sent).toEqual([])
    expect(store.get(settledKey("ses_child"))).toMatchObject({ by: "failed" })

    await notePrompt(ports, delivered("evt_d2", 300))
    expect(await reportFailure(ports, new Set(), failed("ses_child", "evt_2"))).toEqual(["ses_parent"])
  })

  test("reports each failed turn of the same child", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()

    await reportFailure(ports, seen, failed("ses_child", "evt_1"))
    await reportFailure(ports, seen, failed("ses_child", "evt_2"))

    expect(sent).toHaveLength(2)
  })
})

const sessionEvent = (type: string, id: string, created: number, sessionID = "ses_child", reason?: string) => ({
  id,
  type,
  created,
  data: { sessionID, ...(reason ? { reason } : {}) },
})
const delivered = (id: string, created: number, sessionID = "ses_child", inboxID?: string) => {
  const event = sessionEvent("session.inbox.delivered", id, created, sessionID)
  return inboxID ? { ...event, data: { ...event.data, inboxID } } : event
}
const enqueued = (id: string, inboxID: string, type: string, sessionID = "ses_child", metadata?: Record<string, unknown>) => ({
  id,
  type: "session.inbox.enqueued",
  created: 1,
  data: { sessionID, inboxID, item: { type, payload: metadata ? { text: "t", metadata } : {}, delivery: "steer" } },
})
const succeeded = (id: string, created: number, sessionID = "ses_child") => sessionEvent("session.execution.succeeded", id, created, sessionID)

function sendFrom(ports: WatchPorts, from: string, to: string, now: number, status: "done" | "blocked" | "none" = "done") {
  const courier = { session: { synthetic: async () => ({ id: "msg_r" }), ...withInstructions() }, storage: ports.storage, now: () => now } as unknown as CourierPorts
  return send(courier, from, { sessionID: to, message: "done", ...(status === "none" ? {} : { status }) })
}

describe("the Waits port's composition", () => {
  const ports = fakePorts().ports
  const supplier = (answer: boolean | Error, asked: string[], name: string) => async () => {
    asked.push(name)
    if (answer instanceof Error) throw answer
    return answer
  }

  test("waitsOn asks its suppliers in order, the first that waits answering", async () => {
    const asked: string[] = []
    const waits = waitsOn(supplier(false, asked, "a"), supplier(true, asked, "b"), supplier(true, asked, "c"))
    expect(await waits(ports, "ses_child", 0)).toBe(true)
    expect(asked).toEqual(["a", "b"])
    expect(await waitsOn(supplier(false, asked, "d"))(ports, "ses_child", 0)).toBe(false)
  })
})

describe("reportSilent", () => {
  test("tells the parent once of a turn that ended without a report, with the child's last reply, waking it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()
    await notePrompt(ports, delivered("evt_d", 100))

    const told = await Promise.all([reportSilent(ports, seen, succeeded("evt_s", 200), outside), reportSilent(ports, seen, succeeded("evt_s", 200), outside)])

    expect(told).toEqual([["ses_parent"], []])
    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        text: envelope("ses_child", silentNotice("Fix the bug", "Looked at it; line 4 is wrong."), { ended: "without-report" }),
        description: "Session ses_child ended without a report",
        metadata: { source: "courier", from: "ses_child", ended: "without-report" },
        delivery: "steer",
      },
    ])
  })

  test("leaves the event unclaimed when the parent cannot be told, so another watcher tells it (#750)", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    const seen = new Set<string>()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => Promise.reject(new Error("inbox closed"))

    await expect(reportSilent(ports, seen, succeeded("evt_s", 200), outside)).rejects.toThrow("inbox closed")
    expect(seen.has("evt_s")).toBe(false)
    ;(ports.session as any).synthetic = synthetic

    expect(await reportSilent(ports, seen, succeeded("evt_s", 200), outside)).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
  })

  test("tells nothing of a turn that ended after courier_stop stopped the child, even before the interrupt was noted", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await childStore(ports.storage).stopped("ses_child", 150)

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
  })

  test("tells nothing of a turn in which the child reported to its parent", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150)

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
  })

  test("tells of a turn after a message to the parent without a status, which is progress, and says so", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150, "none")

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual(["ses_parent"])

    expect(sent[0].text).toBe(envelope("ses_child", silentNotice("Fix the bug", "Looked at it; line 4 is wrong.", true), { ended: "without-report" }))
    expect(sent[0].text).toContain("Its last message to you had no status")
  })

  test("a blocked report settles the report too: the parent has been told and must act", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150, "blocked")

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
    expect(await owesReport(ports.storage, "ses_child")).toBe(false)
  })

  test("takes a message without a status from a child an older release briefed as its report, and tells nothing", async () => {
    const { ports, sent } = fakePorts()
    const { reports, ...older } = child()
    await childStore(ports.storage).record(older)
    await notePrompt(ports, delivered("evt_d", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150, "none")

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
  })

  test("tells of a turn after a message that reached the child once it had reported", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()
    await notePrompt(ports, delivered("evt_d1", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150)
    await notePrompt(ports, delivered("evt_d2", 160))

    expect(await reportSilent(ports, seen, succeeded("evt_s", 200), outside)).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
  })

  test("judges by when OpenCode delivered the prompt, not when the watcher got to it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await sendFrom(ports, "ses_child", "ses_parent", 150)
    await notePrompt(ports, delivered("evt_d", 100))

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
  })

  test("a message to any session but its parent is not a report", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child(), sessionID: "ses_sibling" })
    await notePrompt(ports, delivered("evt_d", 100))
    await sendFrom(ports, "ses_child", "ses_sibling", 150)
    await sendFrom(ports, "ses_child", "ses_root", 150)

    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
  })

  test("tells nothing while the child waits on a permission request or a question", async () => {
    const waiting = fakePorts([], [request])
    await childStore(waiting.ports.storage).record(child())
    await notePrompt(waiting.ports, delivered("evt_d", 100))
    expect(await reportSilent(waiting.ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])

    const asking = fakePorts()
    await childStore(asking.ports.storage).record(child())
    await notePrompt(asking.ports, delivered("evt_d", 100))
    await asking.ports.storage.set("question/question_1", {
      requestID: "question_1",
      sessionID: "ses_child",
      top: "ses_parent",
      title: "Fix the bug",
      questions: [],
      askedAt: 1,
    })
    expect(await reportSilent(asking.ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect([...waiting.sent, ...asking.sent]).toEqual([])
  })

  test("tells nothing while a session it started owes it a report, as one that split its task waits for them", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    const seen = new Set<string>()
    await notePrompt(ports, delivered("evt_d1", 100))
    await notePrompt(ports, delivered("evt_d2", 110, "ses_grandchild"))
    expect(await reportSilent(ports, seen, succeeded("evt_s1", 200), outside)).toEqual([])

    await sendFrom(ports, "ses_grandchild", "ses_child", 300)
    await notePrompt(ports, delivered("evt_d3", 310))
    expect(await reportSilent(ports, seen, succeeded("evt_s2", 400), outside)).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
  })

  test("once told of a child's silent end, the parent no longer counts as waiting for it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    const seen = new Set<string>()
    await notePrompt(ports, delivered("evt_d1", 100))
    await notePrompt(ports, delivered("evt_d2", 110, "ses_grandchild"))
    expect(await reportSilent(ports, seen, succeeded("evt_s1", 200), outside)).toEqual([])
    expect(await reportSilent(ports, seen, succeeded("evt_s2", 300, "ses_grandchild"), outside)).toEqual(["ses_child"])
    await notePrompt(ports, delivered("evt_d3", 310))

    expect(await reportSilent(ports, seen, succeeded("evt_s3", 400), outside)).toEqual(["ses_parent"])
    expect(sent.map((notice: any) => notice.sessionID)).toEqual(["ses_child", "ses_parent"])
  })

  test("forgets the children of a deleted session, whose reports can no longer be delivered", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))

    expect(await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150, "ses_parent") as SessionEvent)).toEqual(["ses_child"])

    expect([...store.keys()].filter((key) => key.startsWith("report/"))).toEqual([])
  })

  test("forgets the roster entry of a deleted child that is not isolated and has no children of its own", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())

    await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150) as SessionEvent)

    expect(await childStore(ports.storage).entry("ses_parent", "ses_child")).toBeUndefined()
    expect(await childStore(ports.storage).indexedParent("ses_child")).toBeUndefined()
    expect([...store.keys()]).toEqual([])
  })

  test("keeps the roster entry of a deleted isolated child, for courier_cleanup", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record({ ...child(), isolated: true })

    await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150) as SessionEvent)

    expect(await childStore(ports.storage).entry("ses_parent", "ses_child")).toMatchObject({ isolated: true })
  })

  test("keeps the entry of a deleted child whose own children are on the roster, until the last of them goes", async () => {
    const { ports } = fakePorts()
    const children = childStore(ports.storage)
    await children.record(child())
    await children.record({ ...child("ses_child"), sessionID: "ses_grandchild" })

    await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150) as SessionEvent)
    expect(await children.entry("ses_parent", "ses_child")).toBeDefined()
    await noteDeleted(ports, sessionEvent("session.deleted", "evt_y", 160, "ses_grandchild") as SessionEvent)
    expect(await children.entry("ses_child", "ses_grandchild")).toBeUndefined()
    expect(await children.entry("ses_parent", "ses_child")).toBeDefined()
  })

  test("forgets the whole chain of deleted children when the leaf is deleted first", async () => {
    const { ports, store } = fakePorts()
    const children = childStore(ports.storage)
    await children.record(child())
    await children.record({ ...child("ses_child"), sessionID: "ses_grandchild" })

    await noteDeleted(ports, sessionEvent("session.deleted", "evt_y", 150, "ses_grandchild") as SessionEvent)
    await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 160) as SessionEvent)

    expect([...store.keys()]).toEqual([])
  })

  test("takes back that the parent was told when the notice cannot be delivered", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    ;(ports.session as any).synthetic = async () => Promise.reject(new Error("parent is gone"))
    await notePrompt(ports, delivered("evt_d", 100))

    await expect(reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).rejects.toThrow("parent is gone")
    expect(store.has(toldKey("ses_child"))).toBe(false)

    ;(ports.session as any).synthetic = async () => {
      store.set(toldKey("ses_child"), { at: 400 })
      throw new Error("parent is gone")
    }
    await expect(reportSilent(ports, new Set(), succeeded("evt_s2", 300), outside)).rejects.toThrow("parent is gone")
    expect(store.get(toldKey("ses_child"))).toEqual({ at: 400 })
  })

  test("tells nothing while a scheduled message for the child is pending, but a webhook subscription left from an older release holds nothing", async () => {
    const later = fakePorts()
    await childStore(later.ports.storage).record(child())
    await notePrompt(later.ports, delivered("evt_d", 100))
    await later.ports.storage.set("later/later_1", { id: "later_1", sessionID: "ses_child", from: "ses_child", message: "m", fireAt: 500, createdAt: 150 })
    expect(await reportSilent(later.ports, new Set(), succeeded("evt_s", 200), outside)).toEqual([])
    expect(later.sent).toEqual([])

    const hooked = fakePorts()
    await childStore(hooked.ports.storage).record(child())
    await notePrompt(hooked.ports, delivered("evt_d", 100))
    await hooked.ports.storage.set("webhook/o%2Fr%237/ses_child", { sessionID: "ses_child", topic: "o/r#7", createdAt: 150 })
    expect(await reportSilent(hooked.ports, new Set(), succeeded("evt_s1", 200), outside)).toEqual(["ses_parent"])
  })

  test("notes the parent was told before telling it, as the notice may end the parent's turn at once", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    let toldFirst: unknown
    ;(ports.session as any).synthetic = async () => {
      toldFirst = store.get(toldKey("ses_child"))
      return { id: "msg_1" }
    }
    await notePrompt(ports, delivered("evt_d", 100))
    await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)
    expect(toldFirst).toEqual({ at: 200 })
  })

  test("keeps the later time when a subscription that is behind notes an older event", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d2", 160))
    await notePrompt(ports, delivered("evt_d1", 100))
    expect(store.get(promptKey("ses_child"))).toEqual({ at: 160 })

    await sendFrom(ports, "ses_child", "ses_parent", 200)
    await noteInterrupted(ports, sessionEvent("session.execution.interrupted", "evt_i", 150, "ses_child", "user") as SessionEvent)
    expect(store.get(settledKey("ses_child"))).toEqual({ at: 200, by: "report", status: "done" })
  })

  test("forgets a deleted child, so its parent no longer waits for it", async () => {
    const { ports, store, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    await notePrompt(ports, delivered("evt_d1", 100))
    await notePrompt(ports, delivered("evt_d2", 110, "ses_grandchild"))

    expect(await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150, "ses_grandchild") as SessionEvent)).toEqual(["ses_grandchild"])
    expect(await noteDeleted(ports, sessionEvent("session.deleted", "evt_y", 150, "ses_stranger") as SessionEvent)).toEqual([])

    expect(store.has(promptKey("ses_grandchild"))).toBe(false)
    expect(await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)).toEqual(["ses_parent"])
    expect(sent).toHaveLength(1)
  })

  test("what it keeps survives a restart: a new instance over the same storage judges the same", async () => {
    const before = fakePorts()
    await childStore(before.ports.storage).record(child())
    await notePrompt(before.ports, delivered("evt_d1", 100))
    await sendFrom(before.ports, "ses_child", "ses_parent", 150)

    const after = fakePorts([], [], before.store)
    expect(await reportSilent(after.ports, new Set(), succeeded("evt_s1", 200), outside)).toEqual([])
    await notePrompt(after.ports, delivered("evt_d2", 300))
    expect(await reportSilent(after.ports, new Set(), succeeded("evt_s2", 400), outside)).toEqual(["ses_parent"])
    expect(after.sent).toHaveLength(1)
  })

  test("sends the notice without the reply when the child's messages cannot be read", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    ;(ports.session as any).context = async () => {
      throw new Error("gone")
    }
    await notePrompt(ports, delivered("evt_d", 100))

    await reportSilent(ports, new Set(), succeeded("evt_s", 200), outside)

    expect(sent[0].text).toBe(envelope("ses_child", silentNotice("Fix the bug", undefined), { ended: "without-report" }))
  })

  test("ignores sessions courier_spawn did not start, and those of a release that kept nothing, reading the reverse index alone", async () => {
    const { ports, sent, scanned, store } = fakePorts()
    await childStore(ports.storage).record(child())
    scanned.length = 0
    expect(await notePrompt(ports, delivered("evt_d", 100, "ses_parent"))).toBe(false)
    expect(await reportSilent(ports, new Set(), succeeded("evt_s1", 200, "ses_parent"), outside)).toEqual([])
    expect(await reportSilent(ports, new Set(), succeeded("evt_s2", 200), outside)).toEqual([])
    expect(sent).toEqual([])
    expect(scanned).toEqual([])
    expect(store.has(promptKey("ses_parent"))).toBe(false)
  })

  test("claims only the turns of spawned sessions, so others do not crowd out the events remembered", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    const seen = new Set<string>()

    expect(await reportSilent(ports, seen, succeeded("evt_s1", 200, "ses_parent"), outside)).toEqual([])
    expect([...seen]).toEqual([])
    const told = await Promise.all([reportSilent(ports, seen, succeeded("evt_s2", 200), outside), reportSilent(ports, seen, succeeded("evt_s2", 200), outside)])

    expect(told).toEqual([["ses_parent"], []])
    expect(sent).toHaveLength(1)
    expect([...seen]).toEqual(["evt_s2"])
  })
})

describe("a child whose roster entry names a group of an earlier release", () => {
  const grouped = { ...child(), group: "pair" }
  const held = { title: "t", joinedAt: 1 }

  async function pair(ports: WatchPorts) {
    await childStore(ports.storage).record(grouped)
    await ports.storage.set("group/ses_parent/pair/ses_child", held)
    const { get } = ports.storage
    ;(ports.storage as any).get = async (key: string) => (key.startsWith("group/") ? Promise.reject(new Error("read")) : get(key))
  }

  test("its failed turn is told without a word on a group, and its group key is neither read nor changed", async () => {
    const { ports, sent, logged, store } = fakePorts()
    await pair(ports)

    await reportFailure(ports, new Set(), failed())

    expect(sent).toHaveLength(1)
    expect(sent[0].text).not.toContain("group")
    expect(logged).toEqual([])
    expect(store.get("group/ses_parent/pair/ses_child")).toEqual(held)
  })

  test("its silent end is told without a word on a group", async () => {
    const { ports, sent, logged, store } = fakePorts()
    await pair(ports)
    await notePrompt(ports, delivered("evt_d", 100))

    await reportSilent(ports, new Set(), succeeded("evt_s", 200) as SessionEvent, outside)

    expect(sent).toHaveLength(1)
    expect(sent[0].text).not.toContain("group")
    expect(logged).toEqual([])
    expect(store.get("group/ses_parent/pair/ses_child")).toEqual(held)
  })

  test("its interrupted turn and its deletion leave the group key in storage, and so does its parent's deletion", async () => {
    const { ports, logged, store } = fakePorts()
    await pair(ports)
    await notePrompt(ports, delivered("evt_d", 100))

    await noteInterrupted(ports, sessionEvent("session.execution.interrupted", "evt_i", 150, "ses_child", "user") as SessionEvent)
    await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 160) as SessionEvent)
    await noteDeleted(ports, sessionEvent("session.deleted", "evt_y", 170, "ses_parent") as SessionEvent)

    expect(logged).toEqual([])
    expect([...store.keys()]).toEqual(["group/ses_parent/pair/ses_child"])
  })
})

describe("a deleted session", () => {
  test("with a reverse key but no roster entry is still forgotten", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    store.delete("roster/ses_parent/ses_child")

    expect(await noteDeleted(ports, sessionEvent("session.deleted", "evt_x", 150) as SessionEvent)).toEqual(["ses_child"])
    expect([...store.keys()].filter((key) => key.startsWith("report/"))).toEqual([])
  })
})

describe("what makes a child owe a report", () => {
  async function afterReport(events: unknown[], reported: "done" | "blocked" = "done") {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([events])
    ;(ports as any).log = () => watching.abort()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    await notePrompt(ports, delivered("evt_d0", 100))
    await sendFrom(ports, "ses_child", "ses_parent", 150, reported)
    await watchChildren(ports, fresh(), watching.signal, 1)
    return sent
  }
  const exchange = (type: string) => [enqueued("evt_e", "inb_1", type), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]

  test("what the person types in the child's session does not", async () => {
    expect(await afterReport(exchange("user"))).toEqual([])
  })

  test("a compaction or a move of the child does not", async () => {
    expect(await afterReport(exchange("compaction"))).toEqual([])
    expect(await afterReport(exchange("move"))).toEqual([])
  })

  test("a message through courier or the plugin does", async () => {
    expect(await afterReport(exchange("synthetic"))).toHaveLength(1)
  })

  test("its own check-in delivered after it reported does not, but its parent's scheduled message does", async () => {
    const scheduled = (from: string) => ({ source: "courier", from, scheduled: "lat_1", scheduledAt: 120 })
    const own = [enqueued("evt_e", "inb_1", "synthetic", "ses_child", scheduled("ses_child")), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]
    expect(await afterReport(own)).toEqual([])
    const parents = [enqueued("evt_e", "inb_1", "synthetic", "ses_child", scheduled("ses_parent")), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]
    expect(await afterReport(parents)).toHaveLength(1)
  })

  test("its own child's message without a status or with done, delivered after it reported, does not; its parent's, another session's or its child's failed, partial or blocked does", async () => {
    const from = (sender: string, extra = {}) => [
      enqueued("evt_e", "inb_1", "synthetic", "ses_child", { source: "courier", from: sender, ...extra }),
      delivered("evt_d", 160, "ses_child", "inb_1"),
      succeeded("evt_s", 200),
    ]
    expect(await afterReport(from("ses_grandchild"))).toEqual([])
    expect(await afterReport(from("ses_parent"))).toHaveLength(1)
    expect(await afterReport(from("ses_other"))).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild", { status: "done" }))).toEqual([])
    expect(await afterReport(from("ses_grandchild", { status: "failed" }))).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild", { status: "partial" }))).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild", { status: "blocked" }))).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild", { status: "done" }), "blocked")).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild"), "blocked")).toHaveLength(1)
    expect(await afterReport(from("ses_grandchild", { failed: true }))).toHaveLength(1)
  })

  test("its own child's message without a status or with done, delivered before it reported, does, the report still owed", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild" })
    const inbox = new Map<string, string>()
    await notePrompt(ports, delivered("evt_d0", 100))
    await noteEnqueued(ports, inbox, enqueued("evt_e", "inb_1", "synthetic", "ses_child", { source: "courier", from: "ses_grandchild" }))
    await noteEnqueued(ports, inbox, enqueued("evt_e2", "inb_2", "synthetic", "ses_child", { source: "courier", from: "ses_grandchild", status: "done" }))
    expect(await notePrompt(ports, delivered("evt_d", 160, "ses_child", "inb_1"), inbox)).toBe(true)
    expect(await notePrompt(ports, delivered("evt_d2", 170, "ses_child", "inb_2"), inbox)).toBe(true)
    expect(await owesReport(ports.storage, "ses_child")).toBe(true)
  })

  test("its own message scheduled after it reported does, delivered after it too (#514)", async () => {
    const scheduled = (scheduledAt: number) => ({ source: "courier", from: "ses_child", scheduled: "lat_1", scheduledAt })
    const after = [enqueued("evt_e", "inb_1", "synthetic", "ses_child", scheduled(155)), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]
    expect(await afterReport(after)).toHaveLength(1)
    const sameTime = [enqueued("evt_e", "inb_1", "synthetic", "ses_child", scheduled(150)), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]
    expect(await afterReport(sameTime)).toHaveLength(1)
  })

  test("its own check-in delivered before it reported does, the report still owed", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record(child())
    const inbox = new Map<string, string>()
    await notePrompt(ports, delivered("evt_d0", 100))
    await noteEnqueued(ports, inbox, enqueued("evt_e", "inb_1", "synthetic", "ses_child", { source: "courier", from: "ses_child", scheduled: "lat_1" }))
    expect(await notePrompt(ports, delivered("evt_d", 160, "ses_child", "inb_1"), inbox)).toBe(true)
    expect(await owesReport(ports.storage, "ses_child")).toBe(true)
  })

  test("a group's reports that a copy of an earlier release delivers after it reported do, as any courier message does", async () => {
    const released = { source: "courier", from: "ses_a,ses_b", group: "halves", reports: 2 }
    const group = [enqueued("evt_e", "inb_1", "synthetic", "ses_child", released), delivered("evt_d", 160, "ses_child", "inb_1"), succeeded("evt_s", 200)]
    expect(await afterReport(group)).toHaveLength(1)
  })

  test("a delivery whose item was not seen enqueued does, failing toward telling the parent", async () => {
    expect(await afterReport([delivered("evt_d", 160, "ses_child", "inb_unknown"), succeeded("evt_s", 200)])).toHaveLength(1)
  })

  test("its task does, by the note courier_spawn writes before handing it over as a user prompt", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([exchange("user")])
    ;(ports as any).log = () => watching.abort()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).prompted("ses_child", 100)
    await watchChildren(ports, fresh(), watching.signal, 1)
    expect(sent.map((notice: any) => notice.metadata.ended)).toEqual(["without-report"])
  })

  test("remembers the item types of spawned sessions only, reading nothing but the reverse index for others", async () => {
    const { ports, scanned } = fakePorts()
    await childStore(ports.storage).record(child())
    scanned.length = 0
    const inbox = new Map<string, string>()
    expect(await noteEnqueued(ports, inbox, enqueued("evt_e1", "inb_1", "user", "ses_parent"))).toBe(false)
    expect(await noteEnqueued(ports, inbox, enqueued("evt_e2", "inb_2", "user"))).toBe(true)
    expect([...inbox]).toEqual([["inb_2", "user"]])
    expect(scanned).toEqual([])
  })
})

describe("what settles a child's report", () => {
  test("an interrupted turn does, unless a shutdown stopped it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const seen = new Set<string>()
    await notePrompt(ports, delivered("evt_d", 100))

    expect(await noteInterrupted(ports, sessionEvent("session.execution.interrupted", "evt_i1", 150, "ses_child", "shutdown") as SessionEvent)).toBe(false)
    expect(await owesReport(ports.storage, "ses_child")).toBe(true)
    expect(await noteInterrupted(ports, sessionEvent("session.execution.interrupted", "evt_i2", 160, "ses_child", "user") as SessionEvent)).toBe(true)
    expect(await owesReport(ports.storage, "ses_child")).toBe(false)
    expect(await reportSilent(ports, seen, succeeded("evt_s", 200), outside)).toEqual([])
    expect(sent).toEqual([])
  })

  test("a shutdown tells the parent nothing and leaves the report owed, between steps or during one, where the transcript ends on the interrupted step", async () => {
    const cut = [{ type: "user" }, { type: "assistant", content: [], error: { type: "aborted", message: "Step interrupted" } }]
    for (const messages of [[{ type: "user" }, { type: "assistant", content: [] }], cut]) {
      const { ports, sent } = fakePorts()
      ;(ports.session as { context: unknown }).context = async () => messages
      await childStore(ports.storage).record(child())
      await notePrompt(ports, delivered("evt_d", 100))
      const module = treeEvents({ seen: new Set(), inbox: new Map() }, outside)

      expect(await module.handle!(ports, sessionEvent("session.execution.interrupted", "evt_i1", 150, "ses_child", "shutdown") as never)).toBe(false)
      expect(sent).toEqual([])
      expect(await owesReport(ports.storage, "ses_child")).toBe(true)
      expect(await awaited(childStore(ports.storage), "ses_child")).toBe(true)
    }
  })

  test("a plain decline or a dismissed question, a stop by the person whose interrupted step an idle message follows, settles the report and tells the parent nothing", async () => {
    const declined = [{ type: "user" }, { type: "assistant", content: [], error: { type: "aborted", message: "Step interrupted" } }, { type: "idle" }]
    const { ports, sent } = fakePorts()
    ;(ports.session as { context: unknown }).context = async () => declined
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    const module = treeEvents({ seen: new Set(), inbox: new Map() }, outside)

    expect(await module.handle!(ports, sessionEvent("session.execution.interrupted", "evt_i1", 150, "ses_child", "user") as never)).toBe(true)
    expect(sent).toEqual([])
    expect(await owesReport(ports.storage, "ses_child")).toBe(false)
  })

  test("a failed turn does, and is reported as a failure", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))

    await reportFailure(ports, new Set(), { ...failed(), created: 150 })

    expect(await owesReport(ports.storage, "ses_child")).toBe(false)
    expect(sent.map((notice: any) => notice.description)).toEqual(["Session ses_child failed"])
  })

  test("a failure that cannot be noted is still reported", async () => {
    const { ports, sent, logged } = fakePorts()
    await childStore(ports.storage).record(child())
    const set = ports.storage.set
    ;(ports.storage as any).set = async (key: string, value: unknown) => {
      if (key === settledKey("ses_child")) throw new Error("disk full")
      return set(key, value as never)
    }

    await reportFailure(ports, new Set(), failed())

    expect(sent).toHaveLength(1)
    expect(logged).toEqual(["courier watch: could not note the failed turn of ses_child: Error: disk full"])
  })

  test("is dropped with the child's roster entry", async () => {
    const { ports, store } = fakePorts()
    await childStore(ports.storage).record(child())
    await notePrompt(ports, delivered("evt_d", 100))
    await reportSilent(ports, new Set(), succeeded("evt_s", 120), outside)
    await sendFrom(ports, "ses_child", "ses_parent", 130, "none")
    await sendFrom(ports, "ses_child", "ses_parent", 150)
    expect([...store.keys()].filter((key) => key.startsWith("report/")).sort()).toEqual([
      "report/ses_child/progress",
      "report/ses_child/prompt",
      "report/ses_child/settled",
      "report/ses_child/told",
    ])

    await forgetChild(ports.storage, "ses_parent", "ses_child")

    expect([...store.keys()]).toEqual([])
  })
})

describe("watchChildren", () => {
  test("reports failed turns and permission requests from the event stream and skips other events", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([
      [{ id: "evt_0", type: "session.idle", data: { sessionID: "ses_child" } }, failed(), asked(), replied()],
    ])
    await childStore(ports.storage).record(child())
    ;(ports.session as any).synthetic = async (input: unknown) => {
      if (sent.push(input) === 3) watching.abort()
      return { id: "msg_1" }
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(sent.map((notice: any) => notice.description)).toEqual([
      "Session ses_child failed",
      "Fix the bug asks for permission",
      "Fix the bug no longer asks for permission",
    ])
    expect(sent.map((notice: any) => notice.resume)).toEqual([undefined, false, false])
  })

  test("a sub-orchestrator's turn that ends without a report is told of, whatever a group key of an earlier release holds for it", async () => {
    const watching = new AbortController()
    const { ports, sent, store } = fakePorts([[delivered("evt_d", 100), succeeded("evt_s", 200)]])
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_child"), sessionID: "ses_grandchild", createdAt: 150, group: "pair" })
    const held = { title: "G", joinedAt: 150, report: { at: 180, status: "done", message: "m" } }
    await ports.storage.set("group/ses_child/pair/ses_grandchild", held)
    await childStore(ports.storage).settled("ses_grandchild", "report", 180, "done")
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async (input: any) => {
      const told = await synthetic(input)
      watching.abort()
      return told
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(sent.map((one: any) => one.description)).toEqual(["Session ses_child ended without a report"])
    expect(store.get("group/ses_child/pair/ses_grandchild")).toEqual(held)
  })

  test("tells of a child's turn that ended without a report from the event stream", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([[delivered("evt_d", 100), succeeded("evt_s", 200)]])
    await childStore(ports.storage).record(child())
    ;(ports.session as any).synthetic = async (input: unknown) => {
      sent.push(input)
      watching.abort()
      return { id: "msg_1" }
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(sent.map((notice: any) => notice.description)).toEqual(["Session ses_child ended without a report"])
  })

  test("subscribes again after the stream ends or breaks, and logs the break", async () => {
    const watching = new AbortController()
    const { ports, logged, subscriptions } = fakePorts([[], []])
    ;(ports as any).log = (message: string) => {
      logged.push(message)
      watching.abort()
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(subscriptions()).toBe(3)
    expect(logged).toEqual(["courier watch: event stream broke: Error: stream closed"])
  })

  test("tells about a child's form and its settling from the event stream", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([[shown(), settled("evt_s", "form.cancelled")]])
    await childStore(ports.storage).record(child())
    ;(ports.session as any).synthetic = async (input: any) => {
      sent.push(input)
      if (sent.length === 2) watching.abort()
      return { id: "msg_1" }
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(sent.map((notice: any) => notice.metadata.asks ?? notice.metadata.settled)).toEqual(["form", "cancelled"])
  })

  test("logs a notice that cannot be delivered and keeps watching", async () => {
    const watching = new AbortController()
    const { ports, logged } = fakePorts([[failed("ses_child", "evt_1"), asked("evt_2"), shown("evt_3")]])
    await childStore(ports.storage).record(child())
    let attempts = 0
    ;(ports.session as any).synthetic = async () => {
      if (++attempts === 3) watching.abort()
      throw new Error("parent is gone")
    }

    await watchChildren(ports, fresh(), watching.signal, 1)

    expect(attempts).toBe(3)
    expect(logged).toEqual([
      "courier watch: could not handle session.execution.failed of ses_child: Error: parent is gone",
      "courier watch: could not handle permission.asked of ses_child: Error: parent is gone",
      "courier watch: could not handle form.created of ses_child: Error: parent is gone",
    ])
  })
})

describe("watchChildren, stopped", () => {
  test("ends once aborted, though the stream neither ends nor yields again, after the event it is handling", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    let deliver = (_: unknown) => {}
    ;(ports.session as any).synthetic = (input: unknown) => {
      sent.push(input)
      return new Promise((resolve) => (deliver = resolve))
    }
    ;(ports.event as any).subscribe = async function* () {
      yield failed()
      await new Promise(() => {})
    }
    let ended = false
    const done = watchChildren(ports, fresh(), watching.signal, 1).then(() => (ended = true))
    await Bun.sleep(1)
    expect(sent).toHaveLength(1)

    watching.abort()
    await Bun.sleep(1)
    expect(ended).toBe(false)
    deliver({ id: "msg_1" })
    await done
    expect(ended).toBe(true)
  })

  test("holds no listener on its signal per event it has seen", async () => {
    const watching = new AbortController()
    const { ports } = fakePorts()
    let listening = 0
    const add = watching.signal.addEventListener.bind(watching.signal)
    const remove = watching.signal.removeEventListener.bind(watching.signal)
    watching.signal.addEventListener = ((...args: Parameters<typeof add>) => (listening++, add(...args))) as typeof add
    watching.signal.removeEventListener = ((...args: Parameters<typeof remove>) => (listening--, remove(...args))) as typeof remove
    let seen = 0
    let atEnd = -1
    ;(ports.event as any).subscribe = async function* () {
      for (; seen < 1_000; seen++) yield { id: `evt_${seen}`, type: "session.idle", data: {} }
      atEnd = listening
      watching.abort()
    }
    await watchChildren(ports, fresh(), watching.signal, 1)
    expect(seen).toBe(1_000)
    expect(atEnd).toBe(1)
  })

  test("ends after the relay of the requests already pending", async () => {
    const watching = new AbortController()
    const { ports, sent } = fakePorts([], [request])
    await childStore(ports.storage).record(child())
    let deliver = (_: unknown) => {}
    ;(ports.session as any).synthetic = (input: unknown) => {
      sent.push(input)
      return new Promise((resolve) => (deliver = resolve))
    }
    ;(ports.event as any).subscribe = async function* () {
      await new Promise(() => {})
    }
    let ended = false
    const done = watchChildren(ports, fresh(), watching.signal, 1).then(() => (ended = true))
    await Bun.sleep(1)
    expect(sent.map((notice: any) => notice.description)).toEqual(["Fix the bug asks for permission"])

    watching.abort()
    await Bun.sleep(1)
    expect(ended).toBe(false)
    deliver({ id: "msg_1" })
    await done
    expect(ended).toBe(true)
  })
})

describe("the hub's subscriptions: one active, one standby", () => {
  const idle = { every: () => 0, stop: () => {}, wait: async () => {} }

  function member(name: string, pending: PermissionAsked["data"][] = [], events: unknown[] = []) {
    const { ports, sent } = fakePorts([], pending)
    let subscriptions = 0
    let ended = 0
    ;(ports.event as any).subscribe = async function* ({ signal }: { signal: AbortSignal }) {
      subscriptions++
      try {
        yield* events
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve))
      } finally {
        ended++
      }
    }
    const joined = { directory: `/${name}`, watch: ports, log: () => {} } as unknown as Member
    return { joined, ports, sent, subscriptions: () => subscriptions, ended: () => ended }
  }

  function load(opened: ReturnType<typeof open>, loaded: ReturnType<typeof member>, state = fresh()) {
    watchFromHub(opened.hub, modules(state), 1)
    const leave = opened.join(loaded.joined)
    return () => {
      const done = opened.hub.watchers.find((watcher) => watcher.member === loaded.joined)?.done
      leave()
      return done ?? Promise.resolve()
    }
  }

  const watchingThrough = (hub: Hub) => hub.watchers.map((watcher) => watcher.member)
  const following = (...members: ReturnType<typeof member>[]) => members.reduce((count, one) => count + one.subscriptions() - one.ended(), 0)

  test("one instance gives one subscription and no standby; a second starts the standby, a third neither", async () => {
    resetHub()
    const opened = open({}, [], idle)
    const [a, b, c] = [member("a"), member("b"), member("c")]
    const unloadA = load(opened, a)
    expect(watchingThrough(opened.hub)).toEqual([a.joined])
    expect(following(a)).toBe(1)

    const unloadB = load(opened, b)
    const unloadC = load(opened, c)
    expect(watchingThrough(opened.hub)).toEqual([a.joined, b.joined])
    expect([a.subscriptions(), b.subscriptions(), c.subscriptions()]).toEqual([1, 1, 0])
    expect(following(a, b, c)).toBe(2)

    await unloadC()
    expect(watchingThrough(opened.hub)).toEqual([a.joined, b.joined])

    await unloadA()
    expect(watchingThrough(opened.hub)).toEqual([b.joined])
    await unloadB()
    expect(watchingThrough(opened.hub)).toEqual([])
    expect([a.ended(), b.ended()]).toEqual([1, 1])
    expect(following(a, b, c)).toBe(0)
    resetHub()
  })

  test("when the first one's instance leaves, the standby keeps following and a new one starts, through the earliest instance without one", async () => {
    resetHub()
    const opened = open({}, [], idle)
    const state = fresh()
    const [a, b, c] = [member("a"), member("b"), member("c", [request])]
    await childStore(c.ports.storage).record(child())
    const unloadA = load(opened, a, state)
    const unloadB = load(opened, b, state)
    const unloadC = load(opened, c, state)

    const ended = unloadA()
    expect(watchingThrough(opened.hub)).toEqual([b.joined, c.joined])
    expect(following(a, b, c)).toBe(3)
    await ended
    expect(following(a, b, c)).toBe(2)
    expect([b.subscriptions(), c.subscriptions()]).toEqual([1, 1])

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(c.sent.map((notice: any) => notice.metadata.requestID)).toEqual(["per_1"])

    await unloadB()
    await unloadC()
    expect(following(a, b, c)).toBe(0)
    resetHub()
  })

  test("when the standby's instance leaves, another starts", async () => {
    resetHub()
    const opened = open({}, [], idle)
    const [a, b, c] = [member("a"), member("b"), member("c")]
    const unloadA = load(opened, a)
    const unloadB = load(opened, b)
    const unloadC = load(opened, c)

    await unloadB()

    expect(watchingThrough(opened.hub)).toEqual([a.joined, c.joined])
    expect([b.subscriptions(), b.ended(), c.subscriptions()]).toEqual([1, 1, 1])
    await unloadA()
    await unloadC()
    resetHub()
  })

  test("a subscription started after an update runs the watcher of the copy loaded last", async () => {
    resetHub()
    const opened = open({}, [], idle)
    const [a, b, c] = [member("a"), member("b"), member("c")]
    const unloadA = load(opened, a)
    const unloadB = load(opened, b)
    let newer = 0
    const subscribe = opened.hub.subscribe!
    opened.hub.subscribe = (joined) => (newer++, subscribe(joined))
    const leaveC = opened.join(c.joined)

    await unloadA()

    expect(newer).toBe(1)
    expect(watchingThrough(opened.hub)).toEqual([b.joined, c.joined])
    await unloadB()
    leaveC()
    resetHub()
  })

  test("after a reload, which closes every location and loads it again, both subscriptions run through new instances", async () => {
    resetHub()
    const opened = open({}, [], idle)
    const old = [member("a"), member("b"), member("c")]
    const unloads = old.map((loaded) => load(opened, loaded))
    const fresh_ = [member("a2"), member("b2"), member("c2")]
    const reloads: Array<() => Promise<void>> = []
    for (const [index, unload] of unloads.entries()) {
      await unload()
      reloads.push(load(opened, fresh_[index]!))
    }
    expect(watchingThrough(opened.hub).every((joined) => fresh_.some((loaded) => loaded.joined === joined))).toBe(true)
    expect(watchingThrough(opened.hub)).toHaveLength(2)
    for (const reload of reloads) await reload()
    resetHub()
  })
})

describe("the fan-up of text typed into a spawned session", () => {
  const REST = { created: 1, updated: 30, idle: 30 }
  const entry = (sessionID: string, parentID: string, title: string) => ({ ...child(parentID), sessionID, title })
  const item = (inboxID: string, text: string, metadata: Record<string, unknown> | null = null, sessionID = "ses_leaf", extra: Record<string, unknown> = {}) => ({
    id: `evt_e_${inboxID}`,
    type: "session.inbox.enqueued",
    created: 500,
    data: { sessionID, inboxID, item: { type: "user", payload: { text, metadata, ...extra }, delivery: "steer" } },
  })
  const taken = (inboxID: string, sessionID = "ses_leaf") => ({ id: `evt_d_${inboxID}`, type: "session.inbox.delivered", created: 600, data: { sessionID, inboxID } })
  const envelopeOf = (text: string, reader: TypedReader = { idle: true }) =>
    envelope("courier", typedNotice("ses_leaf", "Leaf", 500, 1_000_000, text, reader), { route: "prompt", in: "ses_leaf" })
  const ROW = typedKey("ses_leaf", "msg_1")
  const QUIET = { source: "courier", route: "prompt", in: "ses_leaf", resume: false }
  const RUNNING = { created: 1, updated: 40, idle: 30, busy: 40 }
  const TOLD_BOTH = "courier fan-up: text typed into ses_leaf reached nobody: the tree has finished, and 2 sessions were told that it was typed"

  async function finished() {
    const made = fakePorts()
    const got = new Map<string, string[]>()
    const synthetic = made.ports.session.synthetic
    let messages = 0
    ;(made.ports.session as any).synthetic = async (input: { sessionID: string }) => {
      await synthetic(input as never)
      const id = `msg_c${++messages}`
      got.set(input.sessionID, [...(got.get(input.sessionID) ?? []), id])
      return { id }
    }
    const reads = (...sessionIDs: string[]) => {
      for (const sessionID of sessionIDs)
        made.transcripts.set(sessionID, [{ id: "msg_task", type: "user", text: "go", time: { created: 1 } }, ...(got.get(sessionID) ?? []).map((id) => ({ id, type: "synthetic", time: { created: 650 } })), { type: "idle" }])
    }
    const state = fresh() as unknown as WatchState & PersonState
    const children = childStore(made.ports.storage)
    await children.record(entry("ses_mid", "ses_root", "Mid"))
    await children.record(entry("ses_leaf", "ses_mid", "Leaf"))
    for (const sessionID of ["ses_root", "ses_mid", "ses_leaf"]) made.times.set(sessionID, REST)
    for (const sessionID of ["ses_mid", "ses_leaf"]) {
      await children.prompted(sessionID, 10)
      await children.settled(sessionID, "report", 20, "done")
    }
    const module = treeEvents(state, outside)
    const handle = (event: unknown) => module.handle!(made.ports, event as never)
    const type = async (text = "PERSON-SAYS", metadata: Record<string, unknown> | null = null, inboxID = "msg_1") => {
      await handle(item(inboxID, text, metadata))
      return handle(taken(inboxID))
    }
    return { ...made, state, children, handle, type, reads }
  }

  const envelopes = (sent: any[]) => sent.map((message) => message.sessionID)

  test("a user item writes the row; delivery with the tree at work sends one envelope per ancestor, parent first, and wakes none", async () => {
    const { sent, store, logged, handle, children, ports } = await finished()
    await children.prompted("ses_leaf", 100)

    await handle(item("msg_1", "PERSON-SAYS"))
    expect(store.get(ROW)).toEqual({ at: 500, text: "PERSON-SAYS" })
    expect(sent).toEqual([])
    await handle(taken("msg_1"))

    expect(sent).toEqual(
      ["ses_mid", "ses_root"].map((sessionID) => ({
        sessionID,
        text: envelopeOf("PERSON-SAYS"),
        description: "Text typed into ses_leaf",
        metadata: QUIET,
        delivery: "steer",
        resume: false,
      })),
    )
    expect(sent[0].text).toStartWith('<courier from="courier" route="prompt" in="ses_leaf">\n')
    for (const sessionID of ["ses_mid", "ses_root"]) expect(await wakeStore(ports.storage).of(sessionID)).toEqual([])
    expect(store.has(ROW)).toBe(false)
    expect(logged).toContain("courier fan-up: text typed into ses_leaf passed to 2 sessions")
  })

  test("the item's time falls back to the plugin's clock, and the envelope's title to none when the entry is gone", async () => {
    const { sent, handle, children, store } = await finished()
    await children.prompted("ses_leaf", 100)
    const { created: _, ...noTime } = item("msg_1", "PERSON-SAYS")
    await handle(noTime)
    expect(store.get(ROW)).toEqual({ at: 1_000_000, text: "PERSON-SAYS" })
    store.delete("roster/ses_mid/ses_leaf")
    await handle(taken("msg_1"))
    expect(sent[0].text).toBe(envelope("courier", typedNotice("ses_leaf", undefined, 1_000_000, 1_000_000, "PERSON-SAYS", { idle: true }), { route: "prompt", in: "ses_leaf" }))
    expect(sent[0].text).not.toContain('("')
  })

  describe("what the envelope says of the session that gets it", () => {
    const IDLE = "You were idle then, and courier wakes no session for it"

    test("one whose turn runs gets the text as it is, an idle one is told it reads it in a later turn", async () => {
      const { sent, times, transcripts, children, type } = await finished()
      await children.prompted("ses_leaf", 100)
      times.set("ses_root", RUNNING)
      transcripts.set("ses_root", [{ type: "user", text: "go" }])
      await type()
      expect(sent.map((message) => [message.sessionID, message.text.includes(IDLE)])).toEqual([["ses_mid", true], ["ses_root", false]])
      expect(sent[1].text).toBe(envelopeOf("PERSON-SAYS", {}))
      expect(sent.every((message) => message.resume === false && message.metadata.resume === false)).toBe(true)
    })

    test("a session that cannot be read gets the text as it is", async () => {
      const { sent, times, children, type } = await finished()
      await children.prompted("ses_leaf", 100)
      times.delete("ses_mid")
      await type()
      expect(sent[0].text).toBe(envelopeOf("PERSON-SAYS", {}))
    })
  })

  describe("texts that wait unread", () => {
    const typeMany = async (made: Awaited<ReturnType<typeof finished>>, count: number, from = 1) => {
      for (let n = from; n < from + count; n++) {
        await made.handle(item(`msg_${n}`, `TEXT-${n}`))
        await made.handle({ ...taken(`msg_${n}`), created: 600 + n })
      }
    }
    const working = async () => {
      const made = await finished()
      await made.children.prompted("ses_leaf", 100)
      return made
    }
    const CAPPED = "With this one, 3 texts from ses_leaf waited for you unread"

    test("the third says it is the last, a fourth is held back and logged, and nothing of it is kept", async () => {
      const made = await working()
      await typeMany(made, 4)
      expect(envelopes(made.sent)).toEqual(["ses_mid", "ses_root", "ses_mid", "ses_root", "ses_mid", "ses_root"])
      expect(made.sent.map((message) => message.text.includes(CAPPED))).toEqual([false, false, false, false, true, true])
      expect(made.sent[4].text).toBe(envelope("courier", typedNotice("ses_leaf", "Leaf", 500, 1_000_000, "TEXT-3", { idle: true, waiting: 3 }), { route: "prompt", in: "ses_leaf" }))
      for (const sessionID of ["ses_mid", "ses_root"])
        expect(made.logged).toContain(`courier fan-up: text typed into ses_leaf not passed to ${sessionID}: 3 texts from it wait there unread`)
      expect(made.logged).toContain("courier fan-up: text typed into ses_leaf passed to 0 sessions")
      expect(made.store.has(passedKey("ses_leaf", "msg_4"))).toBe(false)
      expect(made.store.has(typedKey("ses_leaf", "msg_4"))).toBe(false)
    })

    test("a session that has read them gets the next text, one that has not does not", async () => {
      const made = await working()
      await typeMany(made, 3)
      made.reads("ses_mid")
      made.sent.length = 0
      await typeMany(made, 1, 4)
      expect(envelopes(made.sent)).toEqual(["ses_mid"])
      expect(made.sent[0].text).toBe(envelopeOf("TEXT-4", { idle: true, partial: true }))
      expect(made.sent[0].text).toContain("passing it to the sessions between it and you and to those above you is courier's part.")
      expect(made.store.get(passedKey("ses_leaf", "msg_4"))).toMatchObject({ to: ["ses_mid"], ids: ["msg_c7"] })
    })

    test("texts passed before the compaction a transcript starts at count as read", async () => {
      const made = await working()
      await typeMany(made, 3)
      made.transcripts.set("ses_mid", [{ id: "msg_c", type: "compaction", time: { created: 700 } }])
      made.sent.length = 0
      await typeMany(made, 1, 4)
      expect(envelopes(made.sent)).toEqual(["ses_mid"])
    })

    test("a transcript that cannot be read holds nothing back", async () => {
      const made = await working()
      await typeMany(made, 3)
      const context = made.ports.session.context
      ;(made.ports.session as any).context = (input: { sessionID: string }) => (input.sessionID === "ses_root" ? Promise.reject(new Error("down")) : context(input as never))
      made.sent.length = 0
      await typeMany(made, 1, 4)
      expect(envelopes(made.sent)).toEqual(["ses_root"])
    })

    test("text passed without its message ids, and what was passed that cannot be read, hold nothing back", async () => {
      const made = await working()
      await typeMany(made, 3)
      for (const n of [1, 2, 3]) {
        const { ids: _, ...row } = made.store.get(passedKey("ses_leaf", `msg_${n}`)) as { ids: string[] }
        made.store.set(passedKey("ses_leaf", `msg_${n}`), row)
      }
      made.sent.length = 0
      await typeMany(made, 1, 4)
      expect(envelopes(made.sent)).toEqual(["ses_mid", "ses_root"])

      const unread = await working()
      await typeMany(unread, 3)
      const scan = unread.ports.storage.scan
      ;(unread.ports.storage as any).scan = (input: { prefix: string }) => (input.prefix === "passed/ses_leaf/" ? Promise.reject(new Error("down")) : scan(input))
      unread.sent.length = 0
      await typeMany(unread, 1, 4)
      expect(envelopes(unread.sent)).toEqual(["ses_mid", "ses_root"])
    })

    test("text typed into another session is counted apart", async () => {
      const made = await working()
      await made.children.record(entry("ses_twin", "ses_mid", "Twin"))
      made.times.set("ses_twin", REST)
      await made.children.prompted("ses_twin", 100)
      await typeMany(made, 3)
      made.sent.length = 0
      await made.handle(item("msg_9", "TWIN-TEXT", null, "ses_twin"))
      await made.handle(taken("msg_9", "ses_twin"))
      expect(envelopes(made.sent)).toEqual(["ses_mid", "ses_root"])
      expect(made.sent[0].text).not.toContain("waited for you unread")
    })
  })

  describe("text typed into a finished tree", () => {
    const LINE = envelope("courier", withheldNotice("ses_leaf", "Leaf", 500, 1_000_000), { route: "prompt", in: "ses_leaf", withheld: "true" })
    const typeMany = async (made: Awaited<ReturnType<typeof finished>>, count: number, from = 1) => {
      for (let n = from; n < from + count; n++) {
        await made.handle(item(`msg_${n}`, `TEXT-${n}`))
        await made.handle({ ...taken(`msg_${n}`), created: 600 + n })
      }
    }

    test("each session above gets one line that carries no text and wakes none, parent first, and which message it was is kept", async () => {
      const { sent, store, logged, ports, type } = await finished()
      await type()
      expect(sent).toEqual(
        ["ses_mid", "ses_root"].map((sessionID) => ({
          sessionID,
          text: LINE,
          description: "Text was typed into ses_leaf after the tree finished",
          metadata: { ...QUIET, withheld: true },
          delivery: "steer",
          resume: false,
        })),
      )
      expect(LINE).toStartWith('<courier from="courier" route="prompt" in="ses_leaf" withheld="true">\n')
      expect(LINE).not.toContain("PERSON-SAYS")
      for (const sessionID of ["ses_mid", "ses_root"]) expect(await wakeStore(ports.storage).of(sessionID)).toEqual([])
      expect(store.get(withheldKey("ses_leaf"))).toEqual({ lines: [{ to: "ses_mid", id: "msg_c1", at: 600 }, { to: "ses_root", id: "msg_c2", at: 600 }] })
      expect([...store.keys()].filter((key) => key.startsWith("passed/"))).toEqual([])
      expect(logged).toContain(TOLD_BOTH)
    })

    test("more text adds no line while the first waits unread, and is logged", async () => {
      const made = await finished()
      await typeMany(made, 4)
      expect(envelopes(made.sent)).toEqual(["ses_mid", "ses_root"])
      expect(made.logged.filter((line) => line.includes("and 0 sessions were told that it was typed"))).toHaveLength(3)
      expect(made.store.get(withheldKey("ses_leaf"))).toEqual({ lines: [{ to: "ses_mid", id: "msg_c1", at: 601 }, { to: "ses_root", id: "msg_c2", at: 601 }] })
    })

    test("a session that has read its line gets a new one for the next text, one that has not does not", async () => {
      const made = await finished()
      await typeMany(made, 2)
      made.reads("ses_root")
      made.sent.length = 0
      await typeMany(made, 2, 3)
      expect(envelopes(made.sent)).toEqual(["ses_root"])
      expect(made.store.get(withheldKey("ses_leaf"))).toEqual({ lines: [{ to: "ses_mid", id: "msg_c1", at: 601 }, { to: "ses_root", id: "msg_c3", at: 603 }] })
    })

    test("a line from before the compaction a transcript starts at counts as read", async () => {
      const made = await finished()
      await typeMany(made, 1)
      made.transcripts.set("ses_mid", [{ id: "msg_c", type: "compaction", time: { created: 700 } }])
      made.sent.length = 0
      await typeMany(made, 1, 2)
      expect(envelopes(made.sent)).toEqual(["ses_mid"])
    })

    test("a transcript that cannot be read gets no second line", async () => {
      const made = await finished()
      await typeMany(made, 1)
      made.reads("ses_mid", "ses_root")
      const context = made.ports.session.context
      ;(made.ports.session as any).context = (input: { sessionID: string }) => (input.sessionID === "ses_root" ? Promise.reject(new Error("down")) : context(input as never))
      made.sent.length = 0
      await typeMany(made, 1, 2)
      expect(envelopes(made.sent)).toEqual(["ses_mid"])
      expect(made.store.get(withheldKey("ses_leaf"))).toEqual({ lines: [{ to: "ses_mid", id: "msg_c3", at: 602 }, { to: "ses_root", id: "msg_c2", at: 601 }] })
    })

    test("when what was told cannot be read, nobody is told, and it is logged", async () => {
      const made = await finished()
      const get = made.ports.storage.get
      ;(made.ports.storage as any).get = (key: string) => (key === withheldKey("ses_leaf") ? Promise.reject(new Error("down")) : get(key))
      await made.type()
      expect(made.sent).toEqual([])
      expect(made.logged).toContain("courier fan-up: could not read which sessions were told of text typed into ses_leaf after the tree finished, so none is told: Error: down")
      expect(made.logged).toContain("courier fan-up: text typed into ses_leaf reached nobody: the tree has finished, and 0 sessions were told that it was typed")
      expect(made.store.has(ROW)).toBe(false)
    })

    test("a failing send does not stop the others, and a failing note is logged", async () => {
      const made = await finished()
      const synthetic = made.ports.session.synthetic
      ;(made.ports.session as any).synthetic = (input: { sessionID: string }) => (input.sessionID === "ses_mid" ? Promise.reject(new Error("gone")) : synthetic(input as never))
      const set = made.ports.storage.set
      ;(made.ports.storage as any).set = (key: string, value: never) => (key === withheldKey("ses_leaf") ? Promise.reject(new Error("full")) : set(key, value))
      await made.type()
      expect(envelopes(made.sent)).toEqual(["ses_root"])
      expect(made.logged).toContain("courier fan-up: could not tell ses_mid that text was typed into ses_leaf after the tree finished: Error: gone")
      expect(made.logged).toContain("courier fan-up: could not note which sessions were told of text typed into ses_leaf after the tree finished: Error: full")
      expect(made.logged).toContain("courier fan-up: text typed into ses_leaf reached nobody: the tree has finished, and 1 sessions were told that it was typed")
    })

    test("text typed into another session is told apart", async () => {
      const made = await finished()
      await made.children.record(entry("ses_twin", "ses_mid", "Twin"))
      made.times.set("ses_twin", REST)
      await made.children.prompted("ses_twin", 10)
      await made.children.settled("ses_twin", "report", 20, "done")
      await typeMany(made, 1)
      made.sent.length = 0
      await made.handle(item("msg_9", "TWIN-TEXT", null, "ses_twin"))
      await made.handle(taken("msg_9", "ses_twin"))
      expect(made.sent.map((message) => [message.sessionID, message.metadata.in])).toEqual([["ses_mid", "ses_twin"], ["ses_root", "ses_twin"]])
    })

    test("the line is unowed at an ancestor: delivering it asks for no new report", async () => {
      const { handle, store } = await finished()
      await handle({ id: "evt_e", type: "session.inbox.enqueued", created: 700, data: { sessionID: "ses_mid", inboxID: "msg_e", item: { type: "synthetic", payload: { text: "t", metadata: { ...QUIET, withheld: true } } } } })
      await handle({ id: "evt_d", type: "session.inbox.delivered", created: 800, data: { sessionID: "ses_mid", inboxID: "msg_e" } })
      expect(store.get(promptKey("ses_mid"))).toEqual({ at: 10 })
    })

    test("with the tree back at work, the next text is passed on as written", async () => {
      const made = await finished()
      await typeMany(made, 1)
      await made.children.prompted("ses_leaf", 700)
      made.sent.length = 0
      await typeMany(made, 1, 2)
      expect(made.sent.map((message) => message.metadata.withheld)).toEqual([undefined, undefined])
      expect(made.sent[0].text).toContain("TEXT-2")
    })
  })

  describe("what counts as typed", () => {
    const stored = async (event: unknown) => {
      const { handle, store } = await finished()
      await handle(event)
      return [...store.keys()].some((key) => key.startsWith("typed/"))
    }

    test.each([
      ["no metadata", null],
      ["another plugin's source", { source: "goal", goalID: "g" }],
      ["unknown metadata", { client: "x" }],
      ["another session's prompt", { sessionOrigin: { sessionID: "ses_other" } }],
    ])("%s is stored", async (_, metadata) => expect(await stored(item("msg_1", "words", metadata))).toBe(true))

    test.each([
      ["courier's own prompt", item("msg_1", "words", { source: "courier", task: true })],
      ["whitespace", item("msg_1", " \n\t")],
      ["the brief's first line", item("msg_1", `${BRIEF_FIRST_LINE}ses_mid through opencode-courier.\n\nTask:\nx`)],
      ["the root's session", item("msg_1", "words", null, "ses_root")],
      ["a session not in any tree", item("msg_1", "words", null, "ses_other")],
      ["a synthetic item", { ...item("msg_1", "words"), data: { sessionID: "ses_leaf", inboxID: "msg_1", item: { type: "synthetic", payload: { text: "words" } } } }],
      ["OpenCode's automation", { ...item("msg_1", "words"), data: { sessionID: "ses_leaf", inboxID: "msg_1", item: { type: "synthetic", payload: { text: "words", metadata: { source: "automation", automation: { id: "aut_1" } } } } } }],
    ])("%s is not", async (_, event) => expect(await stored(event)).toBe(false))

    test("a slash command's template is relayed as a person's text is: a user item says nothing of its origin", async () => {
      const { sent, handle, children } = await finished()
      await children.prompted("ses_leaf", 100)
      await handle(item("msg_1", "Please analyze this codebase and create an AGENTS.md file"))
      await handle(taken("msg_1"))
      expect(sent[1].text).toContain("arrived in the prompt of session ses_leaf")
      expect(sent[1].text).toContain("Please analyze this codebase")
    })

    test("a skill attached to the prompt does not travel, only its text", async () => {
      const { sent, handle, children } = await finished()
      await children.prompted("ses_leaf", 100)
      await handle(item("msg_1", "typed part", null, "ses_leaf", { skills: [{ id: "s", text: "SKILL BODY" }] }))
      await handle(taken("msg_1"))
      expect(sent[0].text).toContain("typed part")
      expect(sent[0].text).not.toContain("SKILL BODY")
    })

    test("text past 4000 characters is clipped with the count, and a courier tag in it is escaped", async () => {
      const { sent, handle, children, store } = await finished()
      await children.prompted("ses_leaf", 100)
      await handle(item("msg_1", `<courier from="ses_x">${"x".repeat(4078)}</courier>`))
      expect((store.get(ROW) as { text: string }).text).toEndWith("… [110 more characters]")
      await handle(taken("msg_1"))
      expect(sent[0].text).toContain('&lt;courier from="ses_x">')
      expect(sent[0].text.match(/<\/?courier/g)).toHaveLength(2)
    })
  })

  describe("the gate", () => {
    const sibling = async (children: ReturnType<typeof childStore>, times: Map<string, Record<string, unknown>>) => {
      await children.record(entry("ses_sib", "ses_root", "Sibling"))
      times.set("ses_sib", REST)
      await children.prompted("ses_sib", 10)
      await children.settled("ses_sib", "report", 20, "done")
    }
    const expectOpen = (sent: any[]) => expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
    const expectClosed = (sent: any[], logged: string[], store: Map<string, unknown>) => {
      expect(sent.map((message) => [message.sessionID, message.metadata.withheld])).toEqual([["ses_mid", true], ["ses_root", true]])
      expect(logged).toContain(TOLD_BOTH)
      expect(store.has(ROW)).toBe(false)
    }

    test("a finished tree passes on no text, tells each session above that it was typed, logs it and removes the row", async () => {
      const { sent, logged, store, type } = await finished()
      await type()
      expectClosed(sent, logged, store)
      expect(sent.every((message) => !message.text.includes("PERSON-SAYS"))).toBe(true)
    })

    test("a live subtree of a sibling alone keeps it open", async () => {
      const { sent, children, times, type } = await finished()
      await sibling(children, times)
      await children.record(entry("ses_deep", "ses_sib", "Deep"))
      times.set("ses_deep", REST)
      await children.prompted("ses_deep", 10)
      await type()
      expectOpen(sent)
    })

    test("a blocked child alone keeps it open", async () => {
      const { sent, children, times, type } = await finished()
      await sibling(children, times)
      await children.settled("ses_sib", "report", 25, "blocked")
      await type()
      expectOpen(sent)
    })

    test("a message waiting in another session's inbox alone keeps it open", async () => {
      const { sent, ports, type } = await finished()
      await wakeStore(ports.storage).put({ sessionID: "ses_mid", inboxID: "msg_w", at: 1, text: "t", running: false, idleAt: 1 })
      await type()
      expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
    })

    test("a stalled wake alone does not", async () => {
      const { sent, logged, store, ports, type } = await finished()
      await wakeStore(ports.storage).put({ sessionID: "ses_mid", inboxID: "msg_w", at: 1, text: "t", running: false, idleAt: 1, stalled: 5 })
      await type()
      expectClosed(sent, logged, store)
    })

    test("the root's turn keeps it open, through time.busy and through the transcript", async () => {
      for (const time of [{ created: 1, updated: 40, idle: 30, busy: 40 }, { created: 1, updated: 40, idle: 30 }]) {
        const { sent, times, transcripts, type } = await finished()
        times.set("ses_root", time)
        transcripts.set("ses_root", [{ type: "user", text: "go" }])
        await type()
        expectOpen(sent)
      }
    })

    test("a root at rest whose times cannot tell reads its transcript, and stays closed", async () => {
      const { sent, logged, store, times, transcripts, type } = await finished()
      times.set("ses_root", { created: 1, updated: 40, idle: 30 })
      transcripts.set("ses_root", [{ type: "user", text: "go" }, { type: "idle", outcome: "succeeded" }])
      await type()
      expectClosed(sent, logged, store)
    })

    test("the typed-in session's own started turn does not hold it open", async () => {
      const { sent, logged, store, times, transcripts, type } = await finished()
      times.set("ses_leaf", { created: 1, updated: 600, idle: 30, busy: 600 })
      transcripts.set("ses_leaf", [{ type: "user", text: "PERSON-SAYS" }])
      await type()
      expectClosed(sent, logged, store)
    })

    test("the typed-in session owing a report, blocked, or with a courier message waiting keeps it open", async () => {
      const owing = await finished()
      await owing.children.prompted("ses_leaf", 100)
      await owing.type()
      expectOpen(owing.sent)

      const blocked = await finished()
      await blocked.children.settled("ses_leaf", "report", 25, "blocked")
      await blocked.type()
      expectOpen(blocked.sent)

      const waiting = await finished()
      await wakeStore(waiting.ports.storage).put({ sessionID: "ses_leaf", inboxID: "msg_w", at: 1, text: "t", running: false, idleAt: 1 })
      await waiting.type()
      expectOpen(waiting.sent)
    })

    test("the typed-in session that ended its turn without reporting, or was stopped owing its report, does not keep it open", async () => {
      const told = await finished()
      await told.children.prompted("ses_leaf", 100)
      await told.children.told("ses_leaf", 150)
      await told.type()
      expectClosed(told.sent, told.logged, told.store)

      const stopped = await finished()
      await stopped.children.prompted("ses_leaf", 100)
      await stopped.children.stopped("ses_leaf", 150)
      await stopped.type()
      expectClosed(stopped.sent, stopped.logged, stopped.store)
    })

    test("a task or message that reached it after it ended that way keeps it open again", async () => {
      const { sent, children, type } = await finished()
      await children.prompted("ses_leaf", 100)
      await children.told("ses_leaf", 150)
      await children.stopped("ses_leaf", 160)
      await children.prompted("ses_leaf", 200)
      await type()
      expectOpen(sent)
    })

    test("another session that ended its turn without reporting does not keep it open, unless its turn runs or a courier message waits for it", async () => {
      const ended = async () => {
        const made = await finished()
        await sibling(made.children, made.times)
        await made.children.prompted("ses_sib", 100)
        await made.children.told("ses_sib", 150)
        return made
      }
      const rests = await ended()
      await rests.type()
      expectClosed(rests.sent, rests.logged, rests.store)

      const runs = await ended()
      runs.times.set("ses_sib", { created: 1, updated: 600, idle: 150, busy: 600 })
      runs.transcripts.set("ses_sib", [{ type: "user", text: "carry on" }])
      await runs.type()
      expectOpen(runs.sent)

      const waits = await ended()
      await wakeStore(waits.ports.storage).put({ sessionID: "ses_sib", inboxID: "msg_w", at: 1, text: "t", running: false, idleAt: 1 })
      await waits.type()
      expectOpen(waits.sent)
    })

    test("a session whose notes cannot be read counts as at work", async () => {
      const { sent, children, times, ports, type } = await finished()
      await sibling(children, times)
      await children.prompted("ses_sib", 100)
      await children.told("ses_sib", 150)
      const get = ports.storage.get
      ;(ports.storage as any).get = (key: string) => (key === "report/ses_sib/told" ? Promise.reject(new Error("down")) : get(key))
      await type()
      expectOpen(sent)
    })

    test("a rejected session.get counts as not running, and is logged", async () => {
      const { sent, logged, store, times, type } = await finished()
      times.delete("ses_root")
      await type()
      expect(logged.join("\n")).toContain("courier fan-up: could not read session ses_root")
      expectClosed(sent, logged, store)
    })

    test("a rejected session.get of a part under the root is logged too", async () => {
      const { sent, logged, store, times, type } = await finished()
      times.delete("ses_mid")
      await type()
      expect(logged.join("\n")).toContain("courier fan-up: could not read session ses_mid")
      expectClosed(sent, logged, store)
    })

    test("a rejected storage read counts as at work, so it never silences the person", async () => {
      const scanFails = await finished()
      const scan = scanFails.ports.storage.scan
      ;(scanFails.ports.storage as any).scan = (input: { prefix: string }) => (input.prefix === "roster/" ? Promise.reject(new Error("down")) : scan(input))
      await scanFails.type()
      expectOpen(scanFails.sent)

      const reportFails = await finished()
      const get = reportFails.ports.storage.get
      ;(reportFails.ports.storage as any).get = (key: string) => (key === "report/ses_mid/settled" ? Promise.reject(new Error("down")) : get(key))
      await reportFails.type()
      expectOpen(reportFails.sent)
    })
  })

  test("a cancelled item removes the row and sends nothing", async () => {
    const { sent, store, handle, children } = await finished()
    await children.prompted("ses_leaf", 100)
    await handle(item("msg_1", "words"))
    await handle({ id: "evt_c", type: "session.inbox.cancelled", data: { sessionID: "ses_leaf", inboxID: "msg_1" } })
    expect(store.has(ROW)).toBe(false)
    await handle(taken("msg_1"))
    expect(sent).toEqual([])
  })

  test("two subscriptions send once and leave no row, a late enqueue included", async () => {
    const { sent, store, handle, children } = await finished()
    await children.prompted("ses_leaf", 100)
    await handle(item("msg_1", "words"))
    await handle(taken("msg_1"))
    await handle(item("msg_1", "words"))
    expect(store.has(ROW)).toBe(true)
    await handle(taken("msg_1"))
    expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
    expect(store.has(ROW)).toBe(false)
  })

  test("a failing send does not stop the others, and is logged", async () => {
    const { sent, logged, store, handle, children, ports } = await finished()
    await children.prompted("ses_leaf", 100)
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = (input: { sessionID: string }) =>
      input.sessionID === "ses_mid" ? Promise.reject(new Error("gone")) : synthetic(input as never)
    await handle(item("msg_1", "words"))
    await handle(taken("msg_1"))
    expect(envelopes(sent)).toEqual(["ses_root"])
    expect(logged).toContain("courier fan-up: could not pass text typed into ses_leaf to ses_mid: Error: gone")
    expect(logged).toContain("courier fan-up: text typed into ses_leaf passed to 1 sessions")
    expect(store.has(ROW)).toBe(false)
  })

  test("the envelope is unowed at an ancestor: delivering it asks for no new report", async () => {
    const { handle, store } = await finished()
    await handle({ id: "evt_e", type: "session.inbox.enqueued", created: 700, data: { sessionID: "ses_mid", inboxID: "msg_e", item: { type: "synthetic", payload: { text: "t", metadata: QUIET } } } })
    await handle({ id: "evt_d", type: "session.inbox.delivered", created: 800, data: { sessionID: "ses_mid", inboxID: "msg_e" } })
    expect(store.get(promptKey("ses_mid"))).toEqual({ at: 10 })
  })

  test("a failed fan-up still leaves the delivery noted", async () => {
    const { handle, logged, store, children, ports } = await finished()
    await children.prompted("ses_leaf", 100)
    await handle(item("msg_1", "words"))
    const get = ports.storage.get
    ;(ports.storage as any).get = (key: string) => (key === ROW ? Promise.reject(new Error("down")) : get(key))
    await handle(taken("msg_1"))
    expect(logged).toContain("courier fan-up: could not pass on text typed into ses_leaf: Error: down")
    expect(store.get(promptKey("ses_leaf"))).toEqual({ at: 100 })
  })

  describe("the text taken back", () => {
    const PASSED = passedKey("ses_leaf", "msg_1")
    const reverted = (to: string, id = "evt_r", sessionID = "ses_leaf") => ({ id, type: "session.revert.committed", created: 900, data: { sessionID, to } })
    const before = { id: "msg_0", type: "user", text: "the task", time: { created: 1 } }
    const noticeOf = (...texts: { at: number; text: string }[]) =>
      envelope("courier", withdrawnNotice("ses_leaf", "Leaf", 1_000_000, texts), { route: "prompt", in: "ses_leaf", withdrawn: "true" })

    async function passed(texts: Record<string, string> = { msg_1: "PERSON-SAYS" }) {
      const made = await finished()
      await made.children.prompted("ses_leaf", 100)
      for (const [inboxID, text] of Object.entries(texts)) {
        await made.handle(item(inboxID, text))
        await made.handle({ ...taken(inboxID), created: 600 + Number(inboxID.slice(4)) })
      }
      made.sent.length = 0
      made.transcripts.set("ses_leaf", [before])
      made.reads("ses_mid", "ses_root")
      return made
    }
    const unread = async (texts?: Record<string, string>) => {
      const made = await passed(texts)
      for (const sessionID of ["ses_mid", "ses_root"]) made.transcripts.delete(sessionID)
      return made
    }
    const QUIETLY = { source: "courier", route: "prompt", in: "ses_leaf", withdrawn: true, resume: false }

    test("the fan-up keeps what it passed, to whom, as which messages and when, with the start of a long text", async () => {
      const { store } = await passed()
      expect(store.get(PASSED)).toEqual({ at: 500, text: "PERSON-SAYS", to: ["ses_mid", "ses_root"], ids: ["msg_c1", "msg_c2"], delivered: 601 })

      const long = await passed({ msg_1: `${"word ".repeat(60)}end` })
      expect((long.store.get(PASSED) as { text: string }).text).toBe(`${"word ".repeat(40).trimEnd()}… [104 more characters]`)
    })

    test("a revert that removes passed text wakes each session that has read it once, parent first, and forgets it", async () => {
      const { sent, store, logged, handle, ports } = await passed()
      await handle(reverted("msg_1"))

      expect(sent).toEqual(
        ["ses_mid", "ses_root"].map((sessionID) => ({
          sessionID,
          text: noticeOf({ at: 500, text: "PERSON-SAYS" }),
          description: "Text typed into ses_leaf was taken back",
          metadata: { source: "courier", route: "prompt", in: "ses_leaf", withdrawn: true },
          delivery: "steer",
        })),
      )
      expect(sent[0].text).toStartWith('<courier from="courier" route="prompt" in="ses_leaf" withdrawn="true">\n')
      for (const sessionID of ["ses_mid", "ses_root"]) expect(await wakeStore(ports.storage).of(sessionID)).toHaveLength(1)
      expect(store.has(PASSED)).toBe(false)
      expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 2 of them woken for it")

      await handle(reverted("msg_1", "evt_r2"))
      expect(sent).toHaveLength(2)
    })

    test("two subscriptions tell once, and log the revert once", async () => {
      const { sent, store, logged, handle } = await passed()
      const get = store.get.bind(store)
      await Promise.all([handle(reverted("msg_1")), handle(reverted("msg_1"))])
      expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
      expect(get(PASSED)).toBeUndefined()
      expect(logged.filter((line) => line.includes("taken back in ses_leaf"))).toEqual(["courier fan-up: text taken back in ses_leaf told to 2 sessions, 2 of them woken for it"])
    })

    test("a revert that leaves the message tells nobody and keeps what was passed", async () => {
      const { sent, store, logged, transcripts, handle } = await passed()
      transcripts.set("ses_leaf", [before, { id: "msg_1", type: "user", text: "PERSON-SAYS", time: { created: 601 } }])
      await handle(reverted("msg_9"))
      expect(sent).toEqual([])
      expect(store.has(PASSED)).toBe(true)
      expect(logged).toContain("courier fan-up: the revert in ses_leaf took back none of the 1 texts passed up from it")
    })

    test("a revert to an earlier message takes back every passed text after it, in one notice each", async () => {
      const { sent, store, handle } = await passed({ msg_1: "FIRST", msg_2: "SECOND" })
      await handle(reverted("msg_0"))
      expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
      expect(sent[0].text).toBe(noticeOf({ at: 500, text: "FIRST" }, { at: 500, text: "SECOND" }))
      expect([...store.keys()].filter((key) => key.startsWith("passed/"))).toEqual([])
    })

    test("a revert to the later of two texts leaves the earlier one standing", async () => {
      const { sent, store, transcripts, handle } = await passed({ msg_1: "FIRST", msg_2: "SECOND" })
      transcripts.set("ses_leaf", [before, { id: "msg_1", type: "user", text: "FIRST", time: { created: 601 } }])
      await handle(reverted("msg_2"))
      expect(sent[0].text).toBe(noticeOf({ at: 500, text: "SECOND" }))
      expect([...store.keys()].filter((key) => key.startsWith("passed/"))).toEqual([PASSED])
    })

    test("text from before the compaction the transcript starts at is not read as taken back", async () => {
      const { sent, store, transcripts, handle } = await passed({ msg_1: "BEFORE", msg_2: "AFTER" })
      transcripts.set("ses_leaf", [{ id: "msg_c", type: "compaction", time: { created: 602 } }])
      await handle(reverted("msg_9"))
      expect(sent[0].text).toBe(noticeOf({ at: 500, text: "AFTER" }))
      expect([...store.keys()].filter((key) => key.startsWith("passed/"))).toEqual([PASSED])
    })

    test("when the transcript cannot be read, only the message the revert names counts, and it is logged", async () => {
      const { sent, logged, ports, handle } = await passed({ msg_1: "FIRST", msg_2: "SECOND" })
      const context = ports.session.context
      ;(ports.session as any).context = (input: { sessionID: string }) => (input.sessionID === "ses_leaf" ? Promise.reject(new Error("down")) : context(input as never))
      await handle(reverted("msg_1"))
      expect(sent[0].text).toBe(noticeOf({ at: 500, text: "FIRST" }))
      expect(logged.join("\n")).toContain("courier fan-up: could not read the transcript of ses_leaf, so only the message its revert names counts as taken back: Error: down")
    })

    test("a session with no passed text tells nobody, and its revert is not remembered", async () => {
      const { sent, state, handle } = await finished()
      for (const sessionID of ["ses_leaf", "ses_root", "ses_other"]) await handle(reverted("msg_1", `evt_${sessionID}`, sessionID))
      expect(sent).toEqual([])
      expect(state.seen.size).toBe(0)
    })

    test("in a finished tree the sessions that have read the text are told without being woken, and what was passed is forgotten", async () => {
      const { sent, store, logged, children, handle, ports } = await passed()
      await children.settled("ses_leaf", "report", 700, "done")
      await handle(reverted("msg_1"))
      expect(sent.map((message) => [message.sessionID, message.resume, message.metadata])).toEqual([["ses_mid", false, QUIETLY], ["ses_root", false, QUIETLY]])
      for (const sessionID of ["ses_mid", "ses_root"]) expect(await wakeStore(ports.storage).of(sessionID)).toEqual([])
      expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 0 of them woken for it")
      expect(store.has(PASSED)).toBe(false)
    })

    test("a session that has not read the text is told without being woken, so it reads both in one turn", async () => {
      const { sent, store, logged, handle, ports } = await unread()
      await handle(reverted("msg_1"))
      expect(sent).toEqual(
        ["ses_mid", "ses_root"].map((sessionID) => ({
          sessionID,
          text: noticeOf({ at: 500, text: "PERSON-SAYS" }),
          description: "Text typed into ses_leaf was taken back",
          metadata: QUIETLY,
          delivery: "steer",
          resume: false,
        })),
      )
      for (const sessionID of ["ses_mid", "ses_root"]) expect(await wakeStore(ports.storage).of(sessionID)).toEqual([])
      expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 0 of them woken for it")
      expect(store.has(PASSED)).toBe(false)
    })

    test("in a finished tree it is told without being woken too, as is the session that has read the text", async () => {
      const { sent, logged, children, reads, handle } = await unread()
      reads("ses_mid")
      await children.settled("ses_leaf", "report", 700, "done")
      await handle(reverted("msg_1"))
      expect(sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", false], ["ses_root", false]])
      expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 0 of them woken for it")
    })

    test("with the tree at work, the session that has read it is woken and the one that has not is not", async () => {
      const { sent, reads, ports, handle } = await unread()
      reads("ses_root")
      await handle(reverted("msg_1"))
      expect(sent.map((message) => [message.sessionID, message.resume, message.metadata.resume])).toEqual([["ses_mid", false, false], ["ses_root", undefined, undefined]])
      expect(await wakeStore(ports.storage).of("ses_mid")).toEqual([])
      expect(await wakeStore(ports.storage).of("ses_root")).toHaveLength(1)
    })

    test("a session that has read one of two texts taken back counts as having read", async () => {
      const made = await passed({ msg_1: "FIRST" })
      await made.handle(item("msg_2", "SECOND"))
      await made.handle({ ...taken("msg_2"), created: 602 })
      made.sent.length = 0
      await made.handle(reverted("msg_0"))
      expect(made.sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", undefined], ["ses_root", undefined]])
      expect(made.sent[0].text).toBe(noticeOf({ at: 500, text: "FIRST" }, { at: 500, text: "SECOND" }))
    })

    test("text read before the compaction a transcript starts at, text passed without its message ids and a transcript that cannot be read count as read", async () => {
      const compacted = await unread()
      for (const sessionID of ["ses_mid", "ses_root"]) compacted.transcripts.set(sessionID, [{ id: "msg_c", type: "compaction", time: { created: 700 } }])
      await compacted.handle(reverted("msg_1"))
      expect(compacted.sent.map((message) => message.resume)).toEqual([undefined, undefined])

      const old = await unread()
      const { ids: _, ...row } = old.store.get(PASSED) as { ids: string[] }
      old.store.set(PASSED, row)
      await old.handle(reverted("msg_1"))
      expect(old.sent.map((message) => message.resume)).toEqual([undefined, undefined])

      const down = await unread()
      const context = down.ports.session.context
      ;(down.ports.session as any).context = (input: { sessionID: string }) => (input.sessionID === "ses_mid" ? Promise.reject(new Error("down")) : context(input as never))
      await down.handle(reverted("msg_1"))
      expect(down.sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", undefined], ["ses_root", false]])
    })

    test("a session the text did not reach is not told, and a failing notice does not stop the others", async () => {
      const made = await finished()
      await made.children.prompted("ses_leaf", 100)
      const failAtMid = (ports: WatchPorts) => {
        const synthetic = ports.session.synthetic
        ;(ports.session as any).synthetic = (input: { sessionID: string }) => (input.sessionID === "ses_mid" ? Promise.reject(new Error("gone")) : synthetic(input as never))
      }
      failAtMid(made.ports)
      await made.type()
      expect(made.store.get(PASSED)).toMatchObject({ to: ["ses_root"] })
      made.sent.length = 0
      made.transcripts.set("ses_leaf", [before])
      await made.handle(reverted("msg_1"))
      expect(envelopes(made.sent)).toEqual(["ses_root"])

      const { sent, logged, ports, handle } = await passed()
      failAtMid(ports)
      await handle(reverted("msg_1"))
      expect(envelopes(sent)).toEqual(["ses_root"])
      expect(logged).toContain("courier fan-up: could not tell ses_mid that text typed into ses_leaf was taken back: Error: gone")
      expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 1 sessions, 1 of them woken for it")
    })

    test("text that reached nobody leaves nothing to take back", async () => {
      const { store, type } = await finished()
      await type()
      expect([...store.keys()].filter((key) => key.startsWith("passed/"))).toEqual([])
    })

    describe("in a session its parent has cleaned up", () => {
      const untitled = (...texts: { at: number; text: string }[]) =>
        envelope("courier", withdrawnNotice("ses_leaf", undefined, 1_000_000, texts), { route: "prompt", in: "ses_leaf", withdrawn: "true" })
      const rows = (store: Map<string, unknown>, prefix: string) => [...store.keys()].filter((key) => key.startsWith(prefix))

      async function cleanedUp(texts?: Record<string, string>) {
        const made = await passed(texts)
        await made.children.settled("ses_leaf", "report", 700, "done")
        const cleanupPorts = { session: withInstructions(), storage: made.ports.storage, worktree: { remove: async () => {} }, projectID: "prj", inspect: async () => undefined, now: made.ports.now }
        expect(await cleanup(cleanupPorts, "ses_mid", { sessionID: "ses_leaf" })).toMatchObject({ outcome: "forgotten" })
        expect(await made.children.indexedParent("ses_leaf")).toBeUndefined()
        await made.children.prompted("ses_mid", 800)
        return made
      }

      test("the cleanup leaves what was passed, and the take-back tells each session the text reached once, naming the session without a title", async () => {
        const { sent, store, logged, handle } = await cleanedUp()
        expect(rows(store, "report/ses_leaf/")).toEqual([])
        expect(store.get(PASSED)).toEqual({ at: 500, text: "PERSON-SAYS", to: ["ses_mid", "ses_root"], ids: ["msg_c1", "msg_c2"], delivered: 601 })

        await handle(reverted("msg_1"))

        expect(sent).toEqual(
          ["ses_mid", "ses_root"].map((sessionID) => ({
            sessionID,
            text: untitled({ at: 500, text: "PERSON-SAYS" }),
            description: "Text typed into ses_leaf was taken back",
            metadata: { source: "courier", route: "prompt", in: "ses_leaf", withdrawn: true },
            delivery: "steer",
          })),
        )
        expect(sent[0].text).toContain("the prompt of session ses_leaf, a session under yours")
        expect(sent[0].text).not.toContain('("')
        expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 2 of them woken for it")
        expect(store.has(PASSED)).toBe(false)

        await Promise.all([handle(reverted("msg_1")), handle(reverted("msg_1", "evt_r2"))])
        expect(sent).toHaveLength(2)
      })

      test("a revert to the later of two texts takes back that one and keeps the earlier", async () => {
        const { sent, store, transcripts, handle } = await cleanedUp({ msg_1: "FIRST", msg_2: "SECOND" })
        transcripts.set("ses_leaf", [before, { id: "msg_1", type: "user", text: "FIRST", time: { created: 601 } }])
        await handle(reverted("msg_2"))
        expect(envelopes(sent)).toEqual(["ses_mid", "ses_root"])
        expect(sent[0].text).toBe(untitled({ at: 500, text: "SECOND" }))
        expect(rows(store, "passed/")).toEqual([PASSED])
      })

      test("in a finished tree the sessions that have read the text are told without being woken, and what was passed is forgotten", async () => {
        const { sent, store, logged, children, handle } = await cleanedUp()
        await children.settled("ses_mid", "report", 900, "done")
        await handle(reverted("msg_1"))
        expect(sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", false], ["ses_root", false]])
        expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 0 of them woken for it")
        expect(store.has(PASSED)).toBe(false)
      })

      test("the top is the session above the highest one the text reached, so its running turn alone keeps the tree at work", async () => {
        const made = await finished()
        await made.children.prompted("ses_leaf", 100)
        const synthetic = made.ports.session.synthetic
        ;(made.ports.session as any).synthetic = (input: { sessionID: string }) => (input.sessionID === "ses_root" ? Promise.reject(new Error("busy")) : synthetic(input as never))
        await made.type()
        ;(made.ports.session as any).synthetic = synthetic
        expect(made.store.get(PASSED)).toMatchObject({ to: ["ses_mid"], ids: ["msg_c1"] })
        made.reads("ses_mid")
        await made.children.settled("ses_leaf", "report", 700, "done")
        await forgetChild(made.ports.storage, "ses_mid", "ses_leaf")
        made.sent.length = 0
        made.transcripts.set("ses_leaf", [before])
        made.times.set("ses_root", { created: 1, updated: 40, idle: 30, busy: 40 })
        made.transcripts.set("ses_root", [{ type: "user", text: "go" }])

        await made.handle(reverted("msg_1"))

        expect(made.sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", undefined]])
      })

      test("when the session above it has been cleaned up too, the highest session the text reached is the top", async () => {
        const { sent, logged, ports, handle } = await cleanedUp()
        await forgetChild(ports.storage, "ses_root", "ses_mid")
        await handle(reverted("msg_1"))
        expect(sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", false], ["ses_root", false]])
        expect(logged).toContain("courier fan-up: text taken back in ses_leaf told to 2 sessions, 0 of them woken for it")

        const running = await cleanedUp()
        await forgetChild(running.ports.storage, "ses_root", "ses_mid")
        running.times.set("ses_root", { created: 1, updated: 40, idle: 30, busy: 40 })
        running.transcripts.set("ses_root", [{ type: "user", text: "go" }])
        await running.handle(reverted("msg_1"))
        expect(running.sent.map((message) => [message.sessionID, message.resume])).toEqual([["ses_mid", undefined], ["ses_root", false]])
      })

      test("passed text that names no session it reached tells nobody, logs it and is forgotten", async () => {
        const { sent, store, logged, handle } = await cleanedUp()
        store.set(PASSED, { ...(store.get(PASSED) as object), to: [] })
        await handle(reverted("msg_1"))
        expect(sent).toEqual([])
        expect(logged).toContain("courier fan-up: text taken back in ses_leaf reached nobody: no session above it is known")
        expect(store.has(PASSED)).toBe(false)
      })

      test("a deleted session leaves no rows, cleaned up or not, and its revert tells nobody", async () => {
        const deleted = (sessionID: string) => ({ id: `evt_x_${sessionID}`, type: "session.deleted", created: 950, data: { sessionID } })
        for (const made of [await cleanedUp({ msg_1: "FIRST", msg_2: "SECOND" }), await passed({ msg_1: "FIRST", msg_2: "SECOND" })]) {
          await made.handle(item("msg_3", "still waiting"))
          expect(rows(made.store, "passed/ses_leaf/")).toHaveLength(2)
          await made.handle(deleted("ses_leaf"))
          expect([...rows(made.store, "passed/"), ...rows(made.store, "typed/")]).toEqual(made.store.has("roster/ses_mid/ses_leaf") ? ["typed/ses_leaf/msg_3"] : [])
          await made.handle(reverted("msg_1"))
          expect(made.sent).toEqual([])
          expect(made.logged.filter((line) => line.includes("taken back"))).toEqual([])
        }
      })

      test("deleting the session above it leaves what was passed", async () => {
        const { store, handle } = await passed()
        await handle({ id: "evt_x", type: "session.deleted", created: 950, data: { sessionID: "ses_mid" } })
        expect(store.has(PASSED)).toBe(true)
      })
    })

    test("the notice is unowed at an ancestor: delivering it asks for no new report", async () => {
      const { handle, store } = await finished()
      const metadata = { source: "courier", route: "prompt", in: "ses_leaf", withdrawn: true }
      await handle({ id: "evt_e", type: "session.inbox.enqueued", created: 700, data: { sessionID: "ses_mid", inboxID: "msg_e", item: { type: "synthetic", payload: { text: "t", metadata } } } })
      await handle({ id: "evt_d", type: "session.inbox.delivered", created: 800, data: { sessionID: "ses_mid", inboxID: "msg_e" } })
      expect(store.get(promptKey("ses_mid"))).toEqual({ at: 10 })
    })
  })
})
