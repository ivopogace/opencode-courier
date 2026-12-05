import { afterEach, describe, expect, test } from "bun:test"
import {
  decisionOf,
  isMirror,
  isMirrored,
  mirrorSettled,
  mirrorTitle,
  mirrors,
  permissionFields,
  questionFields,
  reconcileMirrors,
  showAgain,
  showMirror,
  withdrawMirror,
  WITHDRAWN,
  type MirrorAsk,
  type MirrorPorts,
} from "../src/person/mirror.js"
import { noticeCutOff, pendingQuestions } from "../src/person/question/answer.js"
import { stopRelay } from "../src/person/question/runtime.js"
import { shared } from "../src/person/question/shared.js"
import { UNATTENDED_MS } from "../src/person/presence.js"
import { UNATTENDED_QUESTION } from "../src/person/text.js"
import { formHost, question, questionForm, topForms } from "./fixtures/forms.js"
import { resetHub } from "./fixtures/reset.js"

afterEach(async () => {
  await stopRelay()
  resetHub()
})

const asker = { title: "Fix the bug", sessionID: "ses_child" }

describe("the form of a permission request", () => {
  test("is one question with Allow once and Reject, where the person's own answer rejects with their reason, and never offers always", () => {
    const fields = permissionFields(asker, { action: "shell", resources: ["git push", "git fetch"], message: "pushes to origin" })

    expect(fields).toEqual([
      {
        key: "decision",
        type: "string",
        title: "Permission",
        description: "Fix the bug asks permission: shell git push, git fetch (pushes to origin). Your own answer rejects it with that reason.",
        options: [
          { value: "once", label: "Allow once", description: "The session carries on with it" },
          { value: "reject", label: "Reject", description: "The session's call fails and it carries on" },
        ],
        custom: true,
        required: true,
      },
    ])
  })

  test("names a request without resources by its action, a child without a title by its id, and clips what is long", () => {
    const [field] = permissionFields({ title: "  ", sessionID: "ses_child" }, { action: "x".repeat(400), resources: [] })

    expect(field.description).toStartWith("ses_child asks permission: xxx")
    expect(field.description!.length).toBeLessThan(400)
    expect(mirrorTitle({ title: "", sessionID: "ses_child", asks: "permission" })).toBe("courier · ses_child asks permission")
    expect(mirrorTitle({ title: "Fix\n the  bug", sessionID: "ses_child", asks: "question" })).toBe("courier · Fix the bug asks")
  })

  test("reads the decision from the answer: once allows, anything else rejects, the person's own text as the reason", () => {
    expect(decisionOf({ decision: "once" })).toEqual({ decision: "once" })
    expect(decisionOf({ decision: " once " })).toEqual({ decision: "once" })
    expect(decisionOf({ decision: "reject" })).toEqual({ decision: "reject" })
    expect(decisionOf({ decision: "always" })).toEqual({ decision: "reject", message: "always" })
    expect(decisionOf({ decision: "not on main" })).toEqual({ decision: "reject", message: "not on main" })
    expect(decisionOf({ decision: 1 })).toEqual({ decision: "reject" })
    expect(decisionOf({})).toEqual({ decision: "reject" })
    expect(decisionOf(undefined)).toEqual({ decision: "reject" })
  })
})

describe("the form of a question", () => {
  test("asks each question as the child's own form does, named after the child, with the person's own answer allowed", () => {
    const fields = questionFields(asker, [
      ...question,
      { question: "Which toppings?", header: "Toppings", options: [{ label: "Ham", description: "" }, { label: "Egg", description: "" }], multiple: true },
    ])

    expect(fields).toEqual([
      {
        key: "q0",
        title: "Greeting",
        description: "Fix the bug asks: Which greeting?",
        custom: true,
        type: "string",
        options: [
          { value: "Hello", label: "Hello", description: "Say Hello" },
          { value: "Hi", label: "Hi", description: "Say Hi" },
        ],
      },
      {
        key: "q1",
        title: "Toppings",
        description: "Fix the bug asks: Which toppings?",
        custom: true,
        type: "multiselect",
        options: [
          { value: "Ham", label: "Ham" },
          { value: "Egg", label: "Egg" },
        ],
      },
    ])
  })
})

describe("which forms are courier's own", () => {
  test("a form with courier's source, the question kind and the request it stands for", () => {
    expect(isMirror({ metadata: { kind: "question", source: "courier", requestID: "per_1" } })).toBe(true)
    expect(isMirror({ metadata: { kind: "question", tool: { id: "call_1" } } })).toBe(false)
    expect(isMirror({ metadata: { kind: "websearch.provider", source: "courier", requestID: "per_1" } })).toBe(false)
    expect(isMirror({ metadata: { kind: "question", source: "courier" } })).toBe(false)
    expect(isMirror({})).toBe(false)
  })
})

describe("showing and withdrawing a form", () => {
  const ask: MirrorAsk = { id: "per_1", asks: "permission", top: "ses_top", sessionID: "ses_child", title: "Fix the bug", fields: permissionFields(asker, { action: "shell", resources: [] }) }

  function setUp() {
    const logged: string[] = []
    const host = formHost(() => undefined)
    const ports: MirrorPorts = { session: { form: host.form as never }, log: (message) => void logged.push(message) }
    return { host, ports, logged }
  }

  test("shows one form per ask in the top session, however often it is asked for", async () => {
    const { host, ports } = setUp()

    await Promise.all([showMirror(ports, ask), showMirror(ports, ask)])
    await showMirror(ports, ask)

    expect(host.calls).toEqual(["create ses_top"])
    expect(host.waitingIn("ses_top")[0]).toMatchObject({ title: "courier · Fix the bug asks permission", metadata: { kind: "question", source: "courier", asks: "permission", from: "ses_child", requestID: "per_1" } })
    expect(isMirrored("per_1")).toBe(true)
  })

  test("marks the form of a question whose call was cut off, so its phone notification is told apart", async () => {
    const { host, ports } = setUp()

    await showMirror(ports, { ...ask, id: "question_1", asks: "question", stopped: true })

    expect(host.waitingIn("ses_top")[0]!.metadata).toEqual({ kind: "question", source: "courier", asks: "question", from: "ses_child", requestID: "question_1", stopped: true })
  })

  test("a form that cannot be created is logged, and the ask is not counted as shown", async () => {
    const { host, ports, logged } = setUp()
    host.failing.create = new Error("location busy")

    await showMirror(ports, ask)

    expect(logged).toEqual(["courier form: could not show per_1 of ses_child in ses_top: Error: location busy"])
    expect(isMirrored("per_1")).toBe(false)
  })

  test("withdrawing cancels the form with courier's message, once, and forgets the ask", async () => {
    const { host, ports, logged } = setUp()
    await showMirror(ports, ask)

    await withdrawMirror(ports, "per_1")
    await withdrawMirror(ports, "per_1")
    await withdrawMirror(ports, "per_unknown")

    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(host.calls).toEqual(["create ses_top", "cancel frm_1"])
    expect(isMirrored("per_1")).toBe(false)
    expect(mirrors.asks.size).toBe(0)
    expect(mirrors.forms.size).toBe(0)
    expect(logged).toEqual([])
  })

  test("an ask settled while its form is still being created has the form cancelled as soon as it is there", async () => {
    const { host, ports } = setUp()

    const showing = showMirror(ports, ask)
    const withdrawing = withdrawMirror(ports, "per_1")
    await Promise.all([showing, withdrawing])

    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(mirrors.forms.size).toBe(0)
  })

  test("a form already settled or gone is withdrawn without a word, any other failure is logged, and no instance to cancel through only forgets it", async () => {
    const settled = setUp()
    await showMirror(settled.ports, ask)
    settled.host.settleQuietly("frm_1", { status: "answered", answer: {} })
    await withdrawMirror(settled.ports, "per_1")
    expect(settled.logged).toEqual([])

    const gone = setUp()
    await showMirror(gone.ports, ask)
    gone.host.lose("frm_1")
    await withdrawMirror(gone.ports, "per_1")
    expect(gone.logged).toEqual([])

    const broken = setUp()
    await showMirror(broken.ports, ask)
    broken.host.failing.cancel = new Error("location busy")
    await withdrawMirror(broken.ports, "per_1")
    expect(broken.logged).toEqual(["courier form: could not withdraw frm_1 from ses_top: Error: location busy"])

    const alone = setUp()
    await showMirror(alone.ports, ask)
    await withdrawMirror(undefined, "per_1")
    expect(alone.host.stateOf("frm_1")).toEqual({ status: "pending" })
    expect(isMirrored("per_1")).toBe(false)
  })

  test("a settled form is handed over once, to whoever saw its event, and an unknown form to nobody", async () => {
    const { ports } = setUp()
    const showing = showMirror(ports, ask)

    const [mirror, again] = await Promise.all([mirrorSettled("frm_1", "ses_top"), mirrorSettled("frm_1", "ses_top")])
    await showing

    expect(mirror?.ask).toBe(ask)
    expect(again).toBeUndefined()
    expect(await mirrorSettled("frm_other", "ses_top")).toBeUndefined()
    expect(isMirrored("per_1")).toBe(false)
    mirror!.dismissed = true
    expect(isMirrored("per_1")).toBe(true)
  })

  test("showing again makes a new form only for an ask that still waits and has none", async () => {
    const { host, ports } = setUp()
    await showMirror(ports, ask)
    const mirror = mirrors.asks.get("per_1")!

    await showAgain(ports, mirror)
    expect(host.calls).toEqual(["create ses_top"])

    await mirrorSettled("frm_1", "ses_top")
    mirror.dismissed = true
    await showAgain(ports, mirror)
    expect(host.calls).toEqual(["create ses_top", "create ses_top"])
    expect(mirror.dismissed).toBeUndefined()

    await withdrawMirror(ports, "per_1")
    await showAgain(ports, mirror)
    expect(host.calls).toEqual(["create ses_top", "create ses_top", "cancel frm_2"])
  })

  test("a look at every form again leaves a waiting or dismissed one, shows a lost one again, passes on a missed answer, and waits when the host cannot be read", async () => {
    const { host, ports, logged } = setUp()
    const answers: unknown[] = []
    const replied = async (_: unknown, answer: unknown) => void answers.push(answer)
    const of = (id: string): MirrorAsk => ({ ...ask, id })
    for (const id of ["per_waits", "per_dismissed", "per_lost", "per_cancelled", "per_answered", "per_failed"]) await showMirror(ports, of(id))
    const dismissed = (await mirrorSettled("frm_2", "ses_top"))!
    dismissed.dismissed = true
    host.settleQuietly("frm_2", { status: "cancelled" })
    host.lose("frm_3")
    host.settleQuietly("frm_4", { status: "cancelled" })
    host.settleQuietly("frm_5", { status: "answered", answer: { decision: "once" } })
    host.failing.create = new Error("location busy")
    await showMirror(ports, of("per_failed_first"))
    host.failing.create = undefined

    await reconcileMirrors(ports, replied)

    expect(host.waitingIn("ses_top").map((form) => form.metadata!.requestID).sort()).toEqual(["per_cancelled", "per_failed", "per_failed_first", "per_lost", "per_waits"])
    expect(answers).toEqual([{ decision: "once" }])
    expect(logged).toEqual(["courier form: could not show per_failed_first of ses_child in ses_top: Error: location busy"])

    host.failing.get = new Error("location busy")
    host.lose("frm_1")
    await reconcileMirrors(ports, replied)
    expect(mirrors.asks.get("per_waits")!.formID).toBe("frm_1")

    host.failing.get = undefined
    await reconcileMirrors(ports, async () => {
      throw new Error("no instance")
    })
    expect(mirrors.asks.get("per_waits")!.formID).not.toBe("frm_1")
  })

  test("a failure while looking at one form again is logged and leaves the others to be looked at", async () => {
    const { host, ports, logged } = setUp()
    await showMirror(ports, ask)
    await showMirror(ports, { ...ask, id: "per_2" })
    host.settleQuietly("frm_1", { status: "answered", answer: {} })
    host.lose("frm_2")

    await reconcileMirrors(ports, async () => {
      throw new Error("no instance")
    })

    expect(logged).toEqual(["courier form: could not look at the form of per_1 again: Error: no instance"])
    expect(host.waitingIn("ses_top").map((form) => form.metadata!.requestID)).toEqual(["per_2"])
  })
})

describe("a child's question in the top session", () => {
  const ask = async () => {
    const tree = await topForms([])
    const form = tree.host.show("ses_child", questionForm)
    await tree.flush()
    return { ...tree, form: form.id, mirror: () => tree.host.waitingIn("ses_parent")[0]! }
  }

  test("becomes a form there with the question's own fields, named after the child, and is not relayed as a question of the top session", async () => {
    const { host, mirror, sent } = await ask()

    expect(host.waitingIn("ses_parent")).toHaveLength(1)
    expect(mirror()).toMatchObject({
      title: "courier · Fix the bug asks",
      metadata: { kind: "question", source: "courier", asks: "question", from: "ses_child", requestID: "question_1" },
      fields: questionFields(asker, question),
    })
    expect(sent.map((notice: any) => notice.description)).toEqual(["Fix the bug asks a question"])
    expect(shared.questions.size).toBe(1)
    expect(isMirrored("question_1")).toBe(true)
  })

  test("an answer in the form is passed to the child's own form, and the top is told the person answered", async () => {
    const { host, mirror, form, sent, flush } = await ask()

    await host.form.reply({ sessionID: "ses_parent", formID: mirror().id, answer: { q0: "Hi" } })
    await flush()

    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('was answered by the person (User has answered your questions: "Which greeting?"="Hi".')
    expect(isMirrored("question_1")).toBe(false)
    expect(shared.questions.size).toBe(0)
  })

  test("a question answered in the child's session withdraws the form", async () => {
    const { host, mirror, form, flush } = await ask()
    const shown = mirror().id

    await host.form.reply({ sessionID: "ses_child", formID: form, answer: { q0: "Hello" } })
    await flush()

    expect(host.stateOf(shown)).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(isMirrored("question_1")).toBe(false)
  })

  test("a dismissal of the form leaves the question open in the child's session, and the form is not shown again", async () => {
    const { host, mirror, form, flush, events, ports, sent } = await ask()

    await host.form.cancel({ sessionID: "ses_parent", formID: mirror().id })
    await flush()
    await events.subscribed!(ports)
    await flush()

    expect(host.stateOf(form)).toEqual({ status: "pending" })
    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(sent).toHaveLength(1)
    expect(await pendingQuestions(ports.storage as never, "ses_child")).toHaveLength(1)
    expect(isMirrored("question_1")).toBe(true)
  })

  test("nobody answering for ten minutes with no terminal closes the question, and the form goes with it", async () => {
    const { host, mirror, form, flush, clock } = await ask()
    const shown = mirror().id

    clock.advance(UNATTENDED_MS - 1)
    await flush()
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    clock.advance(1)
    await flush()

    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    expect(host.stateOf(shown)).toEqual({ status: "cancelled", message: WITHDRAWN })
  })

  test("a question whose call was stopped keeps its form, and an answer there reaches the child as a message", async () => {
    const { host, mirror, form, flush, handle, sent } = await ask()
    host.settleQuietly(form, { status: "cancelled" })
    await handle({ id: "evt_c", type: "form.cancelled", data: { id: form, sessionID: "ses_child" } })
    await handle({ id: "evt_f", type: "session.tool.failed", data: { sessionID: "ses_child", id: "call_1", error: { type: "aborted", message: "Tool execution interrupted" } } })
    await flush()
    expect(host.waitingIn("ses_parent")).toHaveLength(1)

    await host.form.reply({ sessionID: "ses_parent", formID: mirror().id, answer: { q0: "Hi" } })
    await flush()

    const toChild = sent.filter((notice: any) => notice.sessionID === "ses_child")
    expect(toChild).toHaveLength(1)
    expect(toChild[0].text).toContain('"Which greeting?"="Hi"')
    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(isMirrored("question_1")).toBe(false)
  })

  test("a child that asks again, as one started again after a restart may, leaves the top session its new question alone: the form of its cut-off one is withdrawn, and not shown again", async () => {
    const { host, mirror, form, flush, handle, questions } = await ask()
    host.settleQuietly(form, { status: "cancelled" })
    await handle({ id: "evt_c", type: "form.cancelled", data: { id: form, sessionID: "ses_child" } })
    await handle({ id: "evt_f", type: "session.tool.failed", data: { sessionID: "ses_child", id: "call_1", error: { type: "aborted", message: "Tool execution interrupted" } } })
    await flush()
    const old = mirror().id

    host.show("ses_child", { ...questionForm, metadata: { kind: "question", tool: { messageID: "msg", id: "call_2" } } })
    await flush()

    expect(host.stateOf(old)).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(host.waitingIn("ses_parent").map((shown) => shown.metadata!.requestID)).toEqual(["question_2"])
    expect(shared.questions.size).toBe(2)

    await noticeCutOff(questions)
    await flush()
    expect(host.waitingIn("ses_parent").map((shown) => shown.metadata!.requestID)).toEqual(["question_2"])
  })

  test("a question stored before a restart is shown again when the plugin loads, marked as cut off, and one whose child is gone is not", async () => {
    const { host, questions, store, flush } = await topForms([])
    const stored = { requestID: "question_9", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions: question, askedAt: 1_000_000 }
    store.set("question/question_9", stored)
    store.set("question/question_8", { ...stored, requestID: "question_8", sessionID: "ses_gone" })

    await noticeCutOff(questions)
    await flush()

    expect(host.waitingIn("ses_parent").map((form) => form.metadata)).toEqual([
      { kind: "question", source: "courier", asks: "question", from: "ses_child", requestID: "question_9", stopped: true },
    ])
    expect(store.has("question/question_8")).toBe(false)
  })
})
