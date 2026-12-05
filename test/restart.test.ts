import { describe, expect, test } from "bun:test"
import { envelope } from "../src/kernel/protocol.js"
import { cutOffAt } from "../src/tree/domain.js"
import { noteEnqueued, notePrompt } from "../src/tree/events.js"
import { reportOf } from "../src/tree/report.js"
import { RESTART_GRACE_MS, restartCutOff } from "../src/tree/restart.js"
import { childStore, restartedKey, toldKey } from "../src/tree/store.js"
import { cutOffNotice, silentNotice } from "../src/tree/text.js"
import type { Waits } from "../src/tree/ports.js"
import { child, fakePorts } from "./fixtures/events.js"

const BOOTED = 500_000
const PROMPTED = 100_000
const STARTED = 100_100
const CUT = 200_000

const unwaited: Waits = async () => false

const task = { id: "msg_task", type: "synthetic", text: "the brief" }
const reply = { id: "msg_reply", type: "assistant", content: [{ type: "text", text: "Running the migration." }], time: { created: STARTED, completed: STARTED + 50 } }
const cut = (id = "msg_cut", at = CUT) => ({
  id,
  type: "assistant",
  content: [{ type: "tool", name: "shell", state: { status: "error" } }],
  error: { type: "aborted", message: "Step interrupted" },
  time: { created: at - 1_000, completed: at },
})
const idle = { id: "msg_idle", type: "idle" }

async function cutOff() {
  const fake = fakePorts()
  const children = childStore(fake.ports.storage)
  await children.record(child())
  await children.prompted("ses_child", PROMPTED)
  fake.times.set("ses_child", { created: 1, updated: STARTED, busy: STARTED })
  fake.transcripts.set("ses_child", [task, reply, cut()])
  fake.time.now = () => BOOTED + RESTART_GRACE_MS
  const tick = (booted = BOOTED, outside = unwaited, claimed = new Set<string>()) => restartCutOff(fake.ports, claimed, outside, booted)
  return { ...fake, children, tick }
}

const restart = {
  sessionID: "ses_child",
  text: envelope("courier", cutOffNotice("ses_parent"), { cutoff: "restart" }),
  description: "Started again after a restart",
  metadata: { source: "courier", restart: "cut-off" },
  delivery: "steer",
}

describe("cutOffAt", () => {
  const time = { updated: STARTED, busy: STARTED }

  test("is when the interrupted step ended, where a shutdown left it last and no execution started since", () => {
    expect(cutOffAt([task, reply, cut()], time)).toBe(CUT)
    expect(cutOffAt([task, reply, cut(), { type: "model-switched" }], { ...time, idle: 50_000 })).toBe(CUT)
  })

  test("is nothing for a turn that runs, one that ended, one the person stopped, and one an execution started after", () => {
    expect(cutOffAt([task, reply], time)).toBeUndefined()
    expect(cutOffAt([task, reply, idle], { ...time, idle: STARTED + 100 })).toBeUndefined()
    expect(cutOffAt([task, reply, cut(), idle], { ...time, idle: CUT })).toBeUndefined()
    expect(cutOffAt([task, reply, cut()], { updated: STARTED, busy: CUT + 1 })).toBeUndefined()
    expect(cutOffAt([task, reply, cut(), { type: "synthetic" }], { updated: STARTED, busy: CUT + 1 })).toBeUndefined()
  })

  test("falls back on the execution's start for a step that carries no time", () => {
    expect(cutOffAt([task, { type: "assistant", error: { type: "aborted" } }], time)).toBe(STARTED)
  })
})

describe("starting a child a restart cut off again", () => {
  test("sends it one message that says its call may have taken effect, once the background service has had its time, and notes it", async () => {
    const { tick, sent, store, time, logged } = await cutOff()
    time.now = () => BOOTED + RESTART_GRACE_MS - 1
    await tick()
    expect(sent).toEqual([])

    time.now = () => BOOTED + RESTART_GRACE_MS
    await tick()
    expect(sent).toEqual([restart])
    expect(store.get(restartedKey("ses_child"))).toEqual({ at: BOOTED + RESTART_GRACE_MS, inboxID: "msg_1" })
    expect(logged).toEqual(["courier restart: ses_child was cut off by a server restart owing its report; started again"])
  })

  test("the message names the parent, says the call's outcome is unknown, and does not say when to start sessions", () => {
    const text = cutOffNotice("ses_parent")
    expect(text).toContain("may or may not have taken effect")
    expect(text).toContain("Check what it did before you repeat it")
    expect(text).toContain("ses_parent")
    expect(text).not.toMatch(/courier_spawn|start a session|divide/i)
  })

  test("only once: not at the next tick, and not after a second restart that finds the message still waiting", async () => {
    const { tick, sent, time } = await cutOff()
    await tick()
    time.now = () => BOOTED + RESTART_GRACE_MS + 15_000
    await tick()
    time.now = () => 900_000 + RESTART_GRACE_MS
    await tick(900_000)
    expect(sent).toHaveLength(1)
  })

  test("counts the minute from the later of the server's start and the cut", async () => {
    const { tick, sent, time, transcripts } = await cutOff()
    transcripts.set("ses_child", [task, reply, cut("msg_cut", BOOTED + 40_000)])
    time.now = () => BOOTED + RESTART_GRACE_MS
    await tick(BOOTED + 50_000)
    await tick(BOOTED + 45_000)
    expect(sent).toEqual([])
    time.now = () => BOOTED + 50_000 + RESTART_GRACE_MS
    await tick(BOOTED + 50_000)
    expect(sent).toHaveLength(1)
  })

  test("its delivery is no prompt, by the enqueued item's kind or by the noted id, so the turn is still the one that was cut off", async () => {
    const { tick, ports, children } = await cutOff()
    await tick()
    const inbox = new Map<string, string>()
    const item = { type: "synthetic", payload: { text: restart.text, metadata: restart.metadata } }
    await noteEnqueued(ports, inbox, { created: 600_000, data: { sessionID: "ses_child", inboxID: "msg_1", item } })
    const delivered = { id: "evt_d", created: 600_100, data: { sessionID: "ses_child", inboxID: "msg_1" } }
    expect(await notePrompt(ports, delivered, inbox)).toBe(false)
    expect(await notePrompt(ports, delivered, new Map())).toBe(false)
    expect((await reportOf(children, "ses_child"))?.prompt).toBe(PROMPTED)
    expect(await notePrompt(ports, { ...delivered, data: { sessionID: "ses_child", inboxID: "msg_other" } }, new Map())).toBe(true)
  })

  test("a later prompt's turn that is cut off too gets a message of its own", async () => {
    const { tick, sent, time, children, times, transcripts } = await cutOff()
    await tick()
    await children.prompted("ses_child", 700_000)
    times.set("ses_child", { created: 1, updated: 700_100, busy: 700_100 })
    transcripts.set("ses_child", [task, reply, cut(), { id: "msg_more", type: "synthetic" }, cut("msg_cut_2", 750_000)])
    time.now = () => 900_000 + RESTART_GRACE_MS
    await tick(900_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(restart)
  })

  test("leaves a turn the background service resumed: an execution started since the cut, or its notice follows the step", async () => {
    const resumed = await cutOff()
    resumed.times.set("ses_child", { created: 1, updated: STARTED, busy: BOOTED + 400 })
    resumed.transcripts.set("ses_child", [task, reply, cut(), { id: "msg_restart", type: "synthetic", text: "The server restarted while you were working." }])
    await resumed.tick()
    expect(resumed.sent).toEqual([])

    const about = await cutOff()
    about.transcripts.set("ses_child", [task, reply, cut(), { id: "msg_restart", type: "synthetic" }])
    await about.tick()
    expect(about.sent).toEqual([])
  })

  test("reads no transcript of a session whose execution started in this server, or whose turn ended", async () => {
    const { tick, ports, sent, times } = await cutOff()
    ;(ports.session as { context: unknown }).context = async () => {
      throw new Error("not to be read")
    }
    times.set("ses_child", { created: 1, updated: BOOTED + 10, busy: BOOTED + 10 })
    await tick()
    times.set("ses_child", { created: 1, updated: STARTED, busy: STARTED, idle: STARTED + 500 })
    await tick()
    expect(sent).toEqual([])
  })

  test("leaves a child the person stopped, whose interrupted step an idle message follows", async () => {
    const { tick, sent, times, transcripts } = await cutOff()
    transcripts.set("ses_child", [task, reply, cut(), idle])
    times.set("ses_child", { created: 1, updated: STARTED, busy: STARTED, idle: CUT })
    await tick()
    expect(sent).toEqual([])
  })

  test("leaves one a decline is ending, its idle message written and its idle time not yet stamped", async () => {
    const { tick, sent, transcripts } = await cutOff()
    transcripts.set("ses_child", [task, reply, cut(), idle])
    await tick()
    expect(sent).toEqual([])
  })

  test("leaves a child that owes nothing: one that reported, one whose turn failed, one courier_stop stopped", async () => {
    for (const settle of [
      (children: ReturnType<typeof childStore>) => children.settled("ses_child", "report", PROMPTED + 500, "done"),
      (children: ReturnType<typeof childStore>) => children.settled("ses_child", "failed", PROMPTED + 500),
      (children: ReturnType<typeof childStore>) => children.stopped("ses_child", PROMPTED + 500),
    ]) {
      const { tick, sent, children } = await cutOff()
      await settle(children)
      await tick()
      expect(sent).toEqual([])
    }
  })

  test("leaves a session courier did not spawn, a root among them, whatever notes storage holds for it", async () => {
    const { tick, sent, children, times, transcripts, store } = await cutOff()
    await children.remove("ses_parent", "ses_child")
    times.set("ses_parent", { created: 1, updated: STARTED, busy: STARTED })
    transcripts.set("ses_parent", [task, reply, cut()])
    await tick()
    store.set("report/ses_child/prompt", { at: PROMPTED })
    store.set("report/ses_parent/prompt", { at: PROMPTED })
    await tick()
    expect(sent).toEqual([])
  })

  test("leaves one another tick of the process has claimed", async () => {
    const { tick, sent } = await cutOff()
    await tick(BOOTED, unwaited, new Set(["restart ses_child"]))
    expect(sent).toEqual([])
  })

  test("a send that fails is logged, its note undone, and tried again at the next tick", async () => {
    const { tick, ports, sent, store, logged } = await cutOff()
    const synthetic = ports.session.synthetic
    ;(ports.session as { synthetic: unknown }).synthetic = async () => {
      throw new Error("db locked")
    }
    await tick()
    expect(store.get(restartedKey("ses_child"))).toBeUndefined()
    expect(logged).toEqual(["courier restart: could not start ses_child again: Error: db locked"])
    ;(ports.session as { synthetic: unknown }).synthetic = synthetic
    await tick()
    expect(sent).toHaveLength(1)
  })

  test("a session it cannot read is left for the next tick", async () => {
    const { tick, sent, times } = await cutOff()
    const time = times.get("ses_child")!
    times.delete("ses_child")
    await tick()
    expect(sent).toEqual([])
    times.set("ses_child", time)
    await tick()
    expect(sent).toHaveLength(1)
  })
})

describe("a child cut off again in the turn that started it again", () => {
  async function cutAgain() {
    const fake = await cutOff()
    await fake.tick()
    fake.sent.length = 0
    fake.logged.length = 0
    const restartedAt = BOOTED + RESTART_GRACE_MS
    fake.times.set("ses_child", { created: 1, updated: restartedAt + 100, busy: restartedAt + 100 })
    fake.transcripts.set("ses_child", [task, reply, cut(), { id: "msg_1", type: "synthetic" }, cut("msg_cut_2", restartedAt + 5_000)])
    fake.time.now = () => 900_000 + RESTART_GRACE_MS
    return fake
  }

  test("is not started a second time: its parent is told it ended without a report, once", async () => {
    const { tick, sent, store, logged } = await cutAgain()
    await tick(900_000)
    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        text: envelope("ses_child", silentNotice("Fix the bug", ""), { ended: "without-report" }),
        description: "Session ses_child ended without a report",
        metadata: { source: "courier", from: "ses_child", ended: "without-report" },
        delivery: "steer",
      },
    ])
    expect(store.get(toldKey("ses_child"))).toEqual({ at: 900_000 + RESTART_GRACE_MS })
    expect(logged).toEqual(["courier restart: ses_child was cut off again after it was started again; ses_parent is told it ended without a report"])
    await tick(900_000)
    await tick(1_200_000)
    expect(sent).toHaveLength(1)
  })

  test("is left alone while the message that starts it again still waits in it", async () => {
    const { tick, sent, times, transcripts } = await cutAgain()
    times.set("ses_child", { created: 1, updated: STARTED, busy: STARTED })
    transcripts.set("ses_child", [task, reply, cut()])
    await tick(900_000)
    expect(sent).toEqual([])
  })

  test("is not told of within the minute after the server's start, nor while it waits on what will wake it", async () => {
    const { tick, sent, time } = await cutAgain()
    time.now = () => 900_000 + RESTART_GRACE_MS - 1
    await tick(900_000)
    time.now = () => 900_000 + RESTART_GRACE_MS
    await tick(900_000, async () => true)
    expect(sent).toEqual([])
    await tick(900_000)
    expect(sent).toHaveLength(1)
  })

  test("is not told of once the background service resumed it", async () => {
    const { tick, sent, times } = await cutAgain()
    times.set("ses_child", { created: 1, updated: 900_300, busy: 900_300 })
    await tick(900_000)
    expect(sent).toEqual([])
  })

  test("a notice that fails undoes its note, so the next tick tells the parent", async () => {
    const { tick, ports, sent, store, logged } = await cutAgain()
    const synthetic = ports.session.synthetic
    ;(ports.session as { synthetic: unknown }).synthetic = async () => {
      throw new Error("db locked")
    }
    await tick(900_000)
    expect(store.get(toldKey("ses_child"))).toBeUndefined()
    expect(logged).toEqual(["courier restart: could not start ses_child again: Error: db locked"])
    ;(ports.session as { synthetic: unknown }).synthetic = synthetic
    await tick(900_000)
    expect(sent).toHaveLength(1)
  })
})
