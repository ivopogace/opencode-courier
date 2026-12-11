import { expect, test } from "bun:test"
import { forgetChild } from "../src/tree/forget.js"
import { cleanup } from "../src/tree/cleanup.js"
import type { RosterStorage } from "../src/tree/ports.js"
import { pruneExpired } from "../src/tree/roster.js"
import { standingRows } from "../src/tree/standing.js"
import { childStore, wakeStore } from "../src/tree/store.js"
import { withInstructions } from "./fixtures/instructions.js"

function loggingStorage() {
  const store = new Map<string, string>()
  const writes: string[] = []
  const storage: RosterStorage = {
    get: async (key) => (store.has(key) ? JSON.parse(store.get(key)!) : undefined),
    set: async (key, value) => {
      writes.push(`set ${key} ${JSON.stringify(value)}`)
      store.set(key, JSON.stringify(value))
    },
    remove: async (key) => {
      writes.push(`remove ${key}`)
      store.delete(key)
    },
    scan: async ({ prefix }) => ({
      entries: [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, value: JSON.parse(store.get(key)!) })),
    }),
  }
  return { storage, store, writes }
}

test("the stores write a child's roster entry, reverse key and report state under the keys older copies read, and no group key", async () => {
  const { storage, store, writes } = loggingStorage()
  const children = childStore(storage)
  await children.record({
    sessionID: "ses_child",
    parentID: "ses_parent",
    title: "Child",
    directory: "/repo",
    isolated: false,
    createdAt: 1,
    reports: "status",
    model: "mock/small#high",
  })
  await children.prompted("ses_child", 10)
  await children.progressed("ses_child", 20)
  await children.settled("ses_child", "report", 30, "done")
  await children.told("ses_child", 40)
  await children.stopped("ses_child", 50)
  await children.nudged("ses_child", 55)
  await children.nudged("ses_child", 55, "msg_n")
  await children.settled("ses_child", "failed", 60, undefined, 600_060)
  await children.restarted("ses_child", 70)
  await children.restarted("ses_child", 70, "msg_s")

  expect(writes).toEqual([
    'set roster/ses_parent/ses_child {"sessionID":"ses_child","parentID":"ses_parent","title":"Child","directory":"/repo","isolated":false,"createdAt":1,"reports":"status","model":"mock/small#high"}',
    'set roster-by-child/ses_child {"ancestors":["ses_parent"]}',
    'set report/ses_child/prompt {"at":10}',
    'set report/ses_child/progress {"at":20}',
    'set report/ses_child/settled {"at":30,"by":"report","status":"done"}',
    'set report/ses_child/told {"at":40}',
    'set report/ses_child/stopped {"at":50}',
    'set report/ses_child/nudged {"at":55}',
    'set report/ses_child/nudged {"at":55,"inboxID":"msg_n"}',
    'set report/ses_child/settled {"at":60,"by":"failed","resumesAt":600060}',
    'set report/ses_child/restarted {"at":70}',
    'set report/ses_child/restarted {"at":70,"inboxID":"msg_s"}',
  ])
  expect(await children.nudgeOf("ses_child")).toEqual({ at: 55, inboxID: "msg_n" })
  expect(await children.restartOf("ses_child")).toEqual({ at: 70, inboxID: "msg_s" })
  expect(await children.reported()).toEqual(
    new Map([["ses_child", ["report/ses_child/nudged", "report/ses_child/progress", "report/ses_child/prompt", "report/ses_child/restarted", "report/ses_child/settled", "report/ses_child/stopped", "report/ses_child/told"]]]),
  )
  const notes = await children.allNotes()
  expect([...notes.keys()]).toEqual(["ses_child"])
  expect(notes.get("ses_child")).toEqual(await children.notes("ses_child", ["prompt", "settled", "progress", "told", "stopped", "nudged", "restarted"]))
  await children.unrestarted("ses_child", 69)
  expect((await children.restartOf("ses_child")).at).toBe(70)
  writes.length = 0
  await children.unrestarted("ses_child", 70)
  expect(writes).toEqual(["remove report/ses_child/restarted"])
  await children.restarted("ses_child", 70, "msg_s")

  writes.length = 0
  await forgetChild(storage, "ses_parent", "ses_child")
  expect(writes).toEqual([
    "remove roster/ses_parent/ses_child",
    "remove roster-by-child/ses_child",
    "remove report/ses_child/prompt",
    "remove report/ses_child/settled",
    "remove report/ses_child/progress",
    "remove report/ses_child/told",
    "remove report/ses_child/stopped",
    "remove report/ses_child/nudged",
    "remove report/ses_child/restarted",
    "remove report/ses_child/withheld",
  ])
  expect([...store.keys()]).toEqual([])
})

test("a group/ entry in storage is not read and not removed", async () => {
  const { storage, store, writes } = loggingStorage()
  const reads: string[] = []
  const watched: RosterStorage = {
    ...storage,
    get: async (key) => (reads.push(key), storage.get(key)),
    scan: async (input) => (reads.push(input.prefix), storage.scan(input)),
  }
  const held = JSON.stringify({ title: "Child", joinedAt: 5, report: { at: 30, status: "done", message: "all done" } })
  const out = JSON.stringify({ title: "Other", joinedAt: 6 })
  store.set("group/ses_parent/pair/ses_child", held)
  store.set("group/ses_parent/pair/ses_other", out)
  const children = childStore(watched)
  const entry = { parentID: "ses_parent", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" as const, group: "pair" }
  await children.record({ ...entry, sessionID: "ses_child", title: "Child" })
  await children.record({ ...entry, sessionID: "ses_other", title: "Other" })
  await children.record({ ...entry, sessionID: "ses_old", title: "Old", createdAt: 1 })
  await children.prompted("ses_child", 10)
  await children.settled("ses_child", "report", 30, "done")

  expect(await standingRows(watched, "ses_parent", Date.now())).toHaveLength(2)
  await pruneExpired(watched, Date.now(), () => false)
  const ports = { session: withInstructions(), storage: watched, worktree: { remove: async () => {} }, projectID: "prj", inspect: async () => undefined, now: Date.now }
  expect(await cleanup(ports, "ses_parent", { sessionID: "ses_other" })).toEqual({ sessionID: "ses_other", directory: "/repo", outcome: "forgotten" })
  await forgetChild(watched, "ses_parent", "ses_child")

  expect(reads.filter((key) => key.startsWith("group"))).toEqual([])
  expect(writes.filter((write) => write.includes(" group/"))).toEqual([])
  expect([...store]).toEqual([
    ["group/ses_parent/pair/ses_child", held],
    ["group/ses_parent/pair/ses_other", out],
  ])
})

test("a typed row is kept under typed/<sessionID>/<inboxID> and goes with the child's other rows", async () => {
  const { storage, store, writes } = loggingStorage()
  const children = childStore(storage)
  await children.record({ sessionID: "ses_child", parentID: "ses_parent", title: "Child", directory: "/repo", isolated: false, createdAt: 1, reports: "status" })
  writes.length = 0
  await children.typed("ses_child", "msg_1", 10, "typed words")
  await children.typed("ses_child", "msg_2", 11, "more")
  expect(writes).toEqual(['set typed/ses_child/msg_1 {"at":10,"text":"typed words"}', 'set typed/ses_child/msg_2 {"at":11,"text":"more"}'])
  expect(await children.typedOf("ses_child", "msg_1")).toEqual({ at: 10, text: "typed words" })
  expect(await children.typedOf("ses_child", "msg_9")).toBeUndefined()
  expect(await children.typedSessions()).toEqual(new Set(["ses_child"]))

  await children.forgetTyped("ses_child", "msg_1")
  expect(store.has("typed/ses_child/msg_1")).toBe(false)
  expect(store.has("typed/ses_child/msg_2")).toBe(true)

  await forgetChild(storage, "ses_parent", "ses_child")
  expect(await children.typedSessions()).toEqual(new Set())
})

test("the load sweep drops the typed rows of sessions with no roster entry", async () => {
  const { storage, store } = loggingStorage()
  const children = childStore(storage)
  await children.record({ sessionID: "ses_child", parentID: "ses_parent", title: "Child", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" })
  await children.typed("ses_child", "msg_1", 10, "kept")
  await children.typed("ses_gone", "msg_2", 10, "dropped")

  await pruneExpired(storage, Date.now(), () => true)

  expect(store.has("typed/ses_child/msg_1")).toBe(true)
  expect(store.has("typed/ses_gone/msg_2")).toBe(false)
})

test("the lines told of text typed after the tree finished are kept under report/<sessionID>/withheld, malformed ones are dropped, and they go with the child's other rows", async () => {
  const { storage, store, writes } = loggingStorage()
  const children = childStore(storage)
  await children.record({ sessionID: "ses_child", parentID: "ses_parent", title: "Child", directory: "/repo", isolated: false, createdAt: 1, reports: "status" })
  expect(await children.withheldOf("ses_child")).toEqual([])
  writes.length = 0
  await children.withheld("ses_child", [{ to: "ses_parent", id: "msg_a", at: 20 }, { to: "ses_root", id: "msg_b", at: 30 }])
  expect(writes).toEqual(['set report/ses_child/withheld {"lines":[{"to":"ses_parent","id":"msg_a","at":20},{"to":"ses_root","id":"msg_b","at":30}]}'])
  expect(await children.withheldOf("ses_child")).toEqual([{ to: "ses_parent", id: "msg_a", at: 20 }, { to: "ses_root", id: "msg_b", at: 30 }])
  expect((await children.allNotes()).get("ses_child")?.prompt.at).toBeUndefined()

  await storage.set("report/ses_child/withheld", { lines: [{ to: "ses_parent", id: "msg_a", at: 20 }, { to: "ses_root", id: 7, at: 30 }, { to: "ses_root", id: "msg_c" }, "x"] })
  expect(await children.withheldOf("ses_child")).toEqual([{ to: "ses_parent", id: "msg_a", at: 20 }])
  await storage.set("report/ses_child/withheld", { lines: "none" })
  expect(await children.withheldOf("ses_child")).toEqual([])

  await children.withheld("ses_child", [{ to: "ses_parent", id: "msg_a", at: 20 }])
  await forgetChild(storage, "ses_parent", "ses_child")
  expect([...store.keys()]).toEqual([])

  await children.withheld("ses_gone", [{ to: "ses_parent", id: "msg_a", at: 20 }])
  await pruneExpired(storage, Date.now(), () => true)
  expect([...store.keys()]).toEqual([])
})

test("passed text is kept under passed/<sessionID>/<inboxID>, read back in the order it was delivered, and outlives the child's roster entry and its other rows", async () => {
  const { storage, store, writes } = loggingStorage()
  const children = childStore(storage)
  await children.record({ sessionID: "ses_child", parentID: "ses_parent", title: "Child", directory: "/repo", isolated: false, createdAt: 1, reports: "status" })
  writes.length = 0
  await children.passed("ses_child", { inboxID: "msg_2", at: 11, text: "more", to: ["ses_parent"], delivered: 30 })
  await children.passed("ses_child", { inboxID: "msg_1", at: 10, text: "typed words", to: ["ses_parent", "ses_root"], delivered: 20 })
  expect(writes).toEqual([
    'set passed/ses_child/msg_2 {"at":11,"text":"more","to":["ses_parent"],"delivered":30}',
    'set passed/ses_child/msg_1 {"at":10,"text":"typed words","to":["ses_parent","ses_root"],"delivered":20}',
  ])
  await storage.set("passed/ses_child/msg_3", { at: 12, text: "no recipients" })
  expect(await children.passedOf("ses_child")).toEqual([
    { inboxID: "msg_1", at: 10, text: "typed words", to: ["ses_parent", "ses_root"], delivered: 20 },
    { inboxID: "msg_2", at: 11, text: "more", to: ["ses_parent"], delivered: 30 },
  ])
  expect(await children.passedOf("ses_other")).toEqual([])
  expect(await children.passedSessions()).toEqual(new Set(["ses_child"]))
  await children.passed("ses_ids", { inboxID: "msg_1", at: 10, text: "words", to: ["ses_parent", "ses_root"], ids: ["msg_a", "msg_b"], delivered: 20 })
  expect(writes.at(-1)).toBe('set passed/ses_ids/msg_1 {"at":10,"text":"words","to":["ses_parent","ses_root"],"ids":["msg_a","msg_b"],"delivered":20}')
  await storage.set("passed/ses_ids/msg_2", { at: 11, text: "one id short", to: ["ses_parent", "ses_root"], ids: ["msg_a"], delivered: 30 })
  await storage.set("passed/ses_ids/msg_3", { at: 12, text: "no strings", to: ["ses_parent"], ids: [7], delivered: 40 })
  expect(await children.passedOf("ses_ids")).toEqual([
    { inboxID: "msg_1", at: 10, text: "words", to: ["ses_parent", "ses_root"], ids: ["msg_a", "msg_b"], delivered: 20 },
    { inboxID: "msg_2", at: 11, text: "one id short", to: ["ses_parent", "ses_root"], delivered: 30 },
    { inboxID: "msg_3", at: 12, text: "no strings", to: ["ses_parent"], delivered: 40 },
  ])
  await children.forgetPassed("ses_ids")
  expect(await children.typedSessions()).toEqual(new Set())

  await children.forgetPassed("ses_child", ["msg_1"])
  expect(store.has("passed/ses_child/msg_1")).toBe(false)
  expect(store.has("passed/ses_child/msg_2")).toBe(true)

  await children.typed("ses_child", "msg_4", 13, "waiting")
  await children.forgetTyped("ses_child", "msg_4")
  expect(store.has("passed/ses_child/msg_2")).toBe(true)

  await children.typed("ses_child", "msg_5", 14, "waiting")
  await children.prompted("ses_child", 15)
  await forgetChild(storage, "ses_parent", "ses_child")
  expect([...store.keys()]).toEqual(["passed/ses_child/msg_2", "passed/ses_child/msg_3"])
  await children.forgetReport("ses_child")
  await children.forgetTyped("ses_child")
  expect([...store.keys()]).toEqual(["passed/ses_child/msg_2", "passed/ses_child/msg_3"])

  await children.forgetPassed("ses_child")
  expect([...store.keys()]).toEqual([])
  expect(await children.passedSessions()).toEqual(new Set())
})

test("the load sweep drops passed text only of a session that no longer exists, with a roster entry or without one", async () => {
  const { storage, store } = loggingStorage()
  const children = childStore(storage)
  const fresh = { parentID: "ses_parent", directory: "/repo", isolated: false, createdAt: Date.now(), reports: "status" as const }
  await children.record({ ...fresh, sessionID: "ses_child", title: "Child" })
  await children.record({ ...fresh, sessionID: "ses_deleted_child", title: "Deleted child" })
  const sessions = ["ses_child", "ses_deleted_child", "ses_cleaned_up", "ses_deleted", "ses_unreadable", "ses_elsewhere"]
  for (const sessionID of sessions) await children.passed(sessionID, { inboxID: "msg_1", at: 10, text: "words", to: ["ses_parent"], delivered: 20 })
  const asked: string[] = []
  const errors: Record<string, unknown> = {
    ses_deleted_child: { _tag: "Session.NotFoundError", sessionID: "ses_deleted_child" },
    ses_deleted: { _tag: "SessionNotFoundError" },
    ses_unreadable: new Error("down"),
    ses_elsewhere: { _tag: "LocationNotFoundError" },
  }
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      asked.push(sessionID)
      if (sessionID in errors) throw errors[sessionID]
      return {}
    },
  }
  const passedRows = () => [...store.keys()].filter((key) => key.startsWith("passed/"))

  await pruneExpired(storage, Date.now(), () => true)
  expect(passedRows()).toHaveLength(sessions.length)

  await pruneExpired(storage, Date.now(), () => true, session as never)

  expect(asked.sort()).toEqual([...sessions].sort())
  expect(passedRows()).toEqual(["ses_child", "ses_cleaned_up", "ses_unreadable", "ses_elsewhere"].map((sessionID) => `passed/${sessionID}/msg_1`))
  expect(store.has("roster/ses_parent/ses_deleted_child")).toBe(true)
})

test("the wake store keeps a watched message under wake/<sessionID>/<inboxID>, without its key's ids, and reads back what it wrote", async () => {
  const { storage, writes } = loggingStorage()
  const wakes = wakeStore(storage)
  await wakes.put({ sessionID: "ses_parent", inboxID: "msg_1", at: 10, text: "report", description: "Message from ses_child", running: false, idleAt: 10 })
  await wakes.put({ sessionID: "ses_parent", inboxID: "msg_1", at: 10, text: "report", running: false, idleAt: 10, rewoken: 40, stalled: 70 })
  await wakes.put({ sessionID: "ses_other", inboxID: "msg_2", at: 20, text: "notice", running: true })
  expect(writes).toEqual([
    'set wake/ses_parent/msg_1 {"at":10,"text":"report","description":"Message from ses_child","running":false,"idleAt":10}',
    'set wake/ses_parent/msg_1 {"at":10,"text":"report","running":false,"idleAt":10,"rewoken":40,"stalled":70}',
    'set wake/ses_other/msg_2 {"at":20,"text":"notice","running":true}',
  ])
  expect(await wakes.of("ses_parent")).toEqual([
    { sessionID: "ses_parent", inboxID: "msg_1", at: 10, text: "report", running: false, idleAt: 10, rewoken: 40, stalled: 70 },
  ])
  expect((await wakes.all()).map((wake) => wake.inboxID)).toEqual(["msg_2", "msg_1"])
  writes.length = 0
  await wakes.remove("ses_parent", "msg_1")
  expect(writes).toEqual(["remove wake/ses_parent/msg_1"])
})
