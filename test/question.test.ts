import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import {
  answerForPerson,
  answerQuestion,
  joinRelay,
  MAX_STORED,
  noticeCutOff,
  pendingQuestions,
  questionAsked,
  questionCallFailed,
  questionCancelled,
  questionReplied,
  relayOpenQuestions,
  type Asked,
  type QuestionPorts,
  type QuestionTiming,
} from "../src/person/question/index.js"
import { personEvents } from "../src/person/events.js"
import { hub, openInProcess, type Member } from "../src/platform/hub.js"
import { resetHub } from "./fixtures/reset.js"
import { anyLoaded, portsThrough, shared as relayState } from "../src/person/question/shared.js"
import { background, run, stopRelay, useClock } from "../src/person/question/runtime.js"
import { questionNotice, questionSettledNotice as settledNotice, UNATTENDED_QUESTION } from "../src/person/text.js"
import { answerForm, closeUnattended, tell } from "../src/person/question/answer.js"
import { answersOf, DISMISSED, endedBy, formAnswer, LOCATION_CLOSED, promptsOf } from "../src/person/question/pure.js"
import { createPresence, terminalSeen, UNATTENDED_MS } from "../src/person/presence.js"
import { RETENTION_MS } from "../src/tree/roster.js"
import { childStore } from "../src/tree/store.js"

const { join } = openInProcess([])

afterEach(async () => {
  await stopRelay()
  resetHub()
})

const greeting = [
  {
    question: "Which greeting?",
    header: "Greeting",
    options: ["Hello", "Hi", "Hey"].map((label) => ({ label, description: `Say ${label}` })),
  },
]
const toppings = [
  { question: "Which toppings?", header: "Toppings", options: [{ label: "Ham", description: "" }, { label: "Egg", description: "" }], multiple: true },
]

type FormState = { status: "pending" } | { status: "answered"; answer: Record<string, unknown> } | { status: "cancelled"; message?: string }

const STOPPED = { type: "aborted", message: "Tool execution interrupted" }

const fieldOf = (prompt: (typeof toppings)[number] | (typeof greeting)[number], index: number) => ({
  key: `q${index}`,
  title: prompt.header,
  description: prompt.question,
  type: "multiple" in prompt ? "multiselect" : "string",
  options: prompt.options.map((option) => ({ value: option.label, label: option.label, description: option.description })),
  custom: true,
})

function openCode(ports: () => QuestionPorts) {
  const forms = new Map<string, { info: any; state: FormState; call: string }>()
  const resting = new Set<string>()
  const listed: string[] = []
  const errors: string[] = []
  const events = { reach: true }
  let made = 0
  const emit = (handle: () => Promise<unknown>) => {
    if (events.reach) void handle().catch((error: unknown) => errors.push(String(error)))
  }
  const owned = (sessionID: string, formID: string) => {
    const form = forms.get(formID)
    if (form?.info.sessionID !== sessionID) throw Object.assign(new Error(`Form not found: ${formID}`), { _tag: "Form.NotFoundError" })
    return form
  }
  const pending = (sessionID: string, formID: string) => {
    const form = owned(sessionID, formID)
    if (form.state.status !== "pending") throw Object.assign(new Error(`Form already settled: ${formID}`), { _tag: "Form.AlreadySettledError" })
    return form
  }
  const failed = (formID: string, error: { type: string; message: string }) => {
    const form = forms.get(formID)!
    emit(() => questionCallFailed(ports(), { sessionID: form.info.sessionID, id: form.call, error }))
  }
  const cancelled = (formID: string, message?: string) => {
    forms.get(formID)!.state = { status: "cancelled", ...(message === undefined ? {} : { message }) }
    emit(() => questionCancelled(ports(), { id: formID }))
  }
  const form = {
    list: async ({ sessionID }: { sessionID: string }) => {
      listed.push(sessionID)
      return [...forms.values()].filter((one) => one.state.status === "pending" && one.info.sessionID === sessionID).map((one) => one.info)
    },
    get: async ({ sessionID, formID }: { sessionID: string; formID: string }) => {
      const found = owned(sessionID, formID)
      return { ...found.info, state: found.state }
    },
    reply: async ({ sessionID, formID, answer }: { sessionID: string; formID: string; answer: Record<string, unknown> }) => {
      pending(sessionID, formID).state = { status: "answered", answer }
      emit(() => questionReplied(ports(), { id: formID, answer }))
    },
    cancel: async ({ sessionID, formID, message }: { sessionID: string; formID: string; message?: string }) => {
      pending(sessionID, formID)
      cancelled(formID, message)
      if (message !== undefined) failed(formID, { type: "tool.execution", message })
    },
  }
  const show = (sessionID: string, info: object) => {
    const id = `frm_${++made}`
    const shown = { id, sessionID, ...info }
    forms.set(id, { info: shown, state: { status: "pending" }, call: `call_${made}` })
    return shown
  }
  const ask = (sessionID: string, questions: ReadonlyArray<(typeof toppings)[number] | (typeof greeting)[number]> = greeting) => {
    const shown = show(sessionID, { title: "Questions", metadata: { kind: "question", tool: { messageID: "msg", id: `call_${made + 1}` } }, fields: questions.map(fieldOf) })
    emit(() => questionAsked(ports(), shown as never))
    return shown.id
  }
  const abort = (formID: string, message: string) => {
    cancelled(formID)
    failed(formID, { type: "aborted", message })
  }
  return {
    forms,
    resting,
    listed,
    errors,
    events,
    form,
    ask,
    show,
    failed,
    cancelled,
    stateOf: (formID: string) => forms.get(formID)!.state,
    answer: (formID: string, answer: Record<string, unknown>) => form.reply({ sessionID: forms.get(formID)!.info.sessionID, formID, answer }),
    dismiss: (formID: string) => abort(formID, DISMISSED),
    stop: (formID: string) => abort(formID, STOPPED.message),
    close: (formID: string) => abort(formID, LOCATION_CLOSED),
    timeOf: (sessionID: string) => (resting.has(sessionID) ? { updated: 3, busy: 2, idle: 3 } : { updated: 3, busy: 2 }),
  }
}

async function setUp(timings: Partial<QuestionTiming> = {}) {
  const clock = Effect.runSync(Effect.scoped(TestClock.make()))
  await Effect.runPromise(clock.setTime(1_000_000))
  useClock(clock)
  const timing: QuestionTiming = { closingGraceMs: 30_000, passingWaitMs: 30_000, relayWaitMs: 30_000, ...timings }
  const store = new Map<string, unknown>()
  const told: any[] = []
  const logged: string[] = []
  let ids = 0
  let timers: { readonly at: number; readonly run: () => void }[] = []
  const presence = createPresence(
    {
      after: (ms, run) => {
        const timer = { at: clock.currentTimeMillisUnsafe() + ms, run }
        timers.push(timer)
        return () => {
          timers = timers.filter((one) => one !== timer)
        }
      },
    },
    new Map(),
  )
  const host = openCode(() => ports)
  const ports: QuestionPorts = {
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    } as unknown as QuestionPorts["storage"],
    session: {
      synthetic: async (input: any) => (told.push(input), { id: `msg_${told.length}` }),
      form: host.form,
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: host.timeOf(sessionID) }),
    } as unknown as QuestionPorts["session"],
    now: () => clock.currentTimeMillisUnsafe(),
    timing,
    newID: () => `question_${++ids}`,
    presence,
    log: (message) => void logged.push(message),
  }
  await childStore(ports.storage).record({ sessionID: "ses_child", parentID: "ses_parent", title: "Fix the bug", directory: "/repo", isolated: false, createdAt: 1 })
  const advance = async (ms: number) => {
    await Effect.runPromise(clock.adjust(ms))
    for (;;) {
      const now = clock.currentTimeMillisUnsafe()
      const due = timers.filter((timer) => timer.at <= now)
      if (!due.length) break
      timers = timers.filter((timer) => !due.includes(timer))
      for (const timer of due) timer.run()
    }
    await settle()
  }
  return { ports, advance, store, told, logged, host, presence, watched: () => timers.length }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const notices = (told: any[], attribute: string) => told.filter((item) => item.text.includes(` ${attribute}=`))
const toChild = (told: any[]) => told.filter((item) => item.sessionID === "ses_child")
const hi = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }
const failing = (ports: QuestionPorts, message = "server busy") => {
  const synthetic = ports.session.synthetic
  ;(ports.session as any).synthetic = async () => {
    throw new Error(message)
  }
  return () => void ((ports.session as any).synthetic = synthetic)
}

describe("questionNotice", () => {
  const asked: Asked = { requestID: "question_1", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions: greeting, askedAt: 1 }

  test("lists the questions, says the person answers them in their terminal, and when the top passes an answer on itself", () => {
    const notice = questionNotice(asked)

    expect(notice).toContain('This session, "Fix the bug", which you started with courier_spawn, asks the person you are working with the question below and waits')
    expect(notice).toContain("1. Greeting: Which greeting? (one of, or an answer of their own:)\n   - Hello: Say Hello\n")
    expect(notice).toContain("The person answers it themselves, in their terminal, where the question opens by itself, and you are told when it is settled.")
    expect(notice).toContain("There is nothing for you to do now: do not answer it yourself, and do not ask them again with your question tool.")
    expect(notice).not.toContain(JSON.stringify({ questions: greeting }))
    expect(notice).toContain('Only if the person tells you their answer in this conversation, pass it on: call courier_answer with sessionID "ses_child", requestID "question_1" and answers')
    expect(notice).toContain("With no terminal open on this tree of sessions for a minute, courier closes the question without an answer, and the session carries on.")
  })

  test("says when the question was cut off, names the session that started a child's child, and does not say courier closes it", () => {
    const notice = questionNotice({ ...asked, startedBy: "ses_mid" }, "stopped")

    expect(notice).toContain(
      '"Fix the bug", which ses_mid started with courier_spawn, a session started from yours, was asking the person you are working with the question below when its turn was stopped',
    )
    expect(notice).toContain("ended by OpenCode after an hour without activity")
    expect(notice).toContain("The session does nothing until it gets the answer, which reaches it as a message and wakes it.")
    expect(notice).toContain("where the question opens by itself")
    expect(notice).not.toContain("courier closes the question")
  })

  test("a settled question says how, that a dismissal ends the session's turn, and when courier closed it because nobody answered", () => {
    const inSession = settledNotice(asked, { by: "child", answers: [["Hi"]] })
    expect(inSession).toContain('was answered in its own session (User has answered your questions: "Which greeting?"="Hi".')
    expect(inSession).toContain("so it no longer waits.\nThe session carries on with the answer and reports back with courier_send; there is nothing for you to do.")
    expect(settledNotice(asked, { by: "child", answers: [["Hi"]], via: "inbox" })).toContain('was answered by the person (User has answered your questions: "Which greeting?"="Hi".')
    const dismissed = settledNotice(asked, { by: "dismissed" })
    expect(dismissed).toContain("was dismissed in its own session, without an answer, so it no longer waits.")
    expect(dismissed).toContain("message it with courier_send to have it carry on")
    const unattended = settledNotice(asked, { by: "unattended" })
    expect(unattended).toContain(
      'The question question_1 of this session, "Fix the bug", was closed by courier without an answer: nobody answered it, and no terminal had a session of this tree open for a minute, so it no longer waits.',
    )
    expect(unattended).toContain("The session carries on without the answers and reports back with courier_send.")
    expect(unattended).not.toContain("ends the session's turn")
  })
})

describe("the question of a spawned session", () => {
  test("a session not started with courier_spawn asks as before, and nobody is told or watching", async () => {
    const { host, told, watched, advance } = await setUp()

    const form = host.ask("ses_other")
    await settle()
    await advance(10 * UNATTENDED_MS)

    expect(told).toEqual([])
    expect(watched()).toBe(0)
    expect(relayState.forms.size).toBe(0)
    expect(host.stateOf(form)).toEqual({ status: "pending" })
  })

  test("the parent is told, and its courier_answer answers the child's own form", async () => {
    const { ports, store, told, host } = await setUp()

    const form = host.ask("ses_child")
    await settle()
    expect(told).toHaveLength(1)
    expect(told[0].sessionID).toBe("ses_parent")
    expect(told[0].delivery).toBe("steer")
    expect(told[0].resume).toBe(false)
    expect(told[0].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", asks: "question", request: "question_1", resume: false })
    expect(told[0].description).toBe("Fix the bug asks a question")
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_1">')
    expect(store.get("question/question_1")).toEqual({ requestID: "question_1", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions: greeting, askedAt: 1_000_000 })
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])

    const answered = await answerQuestion(ports, "ses_parent", hi)
    expect(answered).toEqual({ sessionID: "ses_child", requestID: "question_1", answered: true, by: "result", answers: [["Hi"]] })
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    await settle()
    expect(store.has("question/question_1")).toBe(false)
    expect(told).toHaveLength(1)
    expect(relayState.questions.size + relayState.forms.size + relayState.calls.size).toBe(0)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect((await answerQuestion(ports, "ses_parent", hi)).answered).toBe(false)
  })

  test("an answer goes to the form as its fields take it: one label as text, several as a list, the person's own text as it is, none as no value", async () => {
    const { ports, host } = await setUp()
    const form = host.ask("ses_child", [...greeting, ...toppings, ...greeting, ...toppings])
    await settle()

    const answered = await answerQuestion(ports, "ses_parent", { ...hi, answers: ["Something else", ["Ham", "Egg"], [], []] })

    expect(answered.answered && answered.answers).toEqual([["Something else"], ["Ham", "Egg"], [], []])
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Something else", q1: ["Ham", "Egg"], q3: [] } })
    expect(formAnswer(greeting, [["Hi"]])).toEqual({ q0: "Hi" })
    expect(answersOf([...greeting, ...toppings, ...greeting], { q0: "Hi", q1: ["Ham"] })).toEqual([["Hi"], ["Ham"], []])
    expect(answersOf(greeting, undefined)).toEqual([[]])
  })

  test("the questions are read from the form's fields", () => {
    const fields = [...greeting, ...toppings].map(fieldOf)
    expect(promptsOf({ fields } as never)).toEqual([...greeting, ...toppings])
    expect(promptsOf({ fields: [{ key: "q0", type: "string" }] } as never)).toEqual([{ question: "", header: "q0", options: [] }])
  })

  test("courier_answer checks the caller and the answers", async () => {
    const { ports, host } = await setUp()
    host.ask("ses_child", [...greeting, ...toppings])
    await settle()
    const input = { sessionID: "ses_child", requestID: "question_1" }

    await expect(answerQuestion(ports, "ses_x", { ...input, answers: ["Hi", []] })).rejects.toThrow(
      "ses_child's questions go to ses_parent, the session at the top",
    )
    await expect(answerQuestion(ports, "ses_parent", { ...input, answers: ["Hi"] })).rejects.toThrow(
      "answers needs one entry per question, 2 in all, not 1.",
    )
    await expect(answerQuestion(ports, "ses_parent", { ...input, answers: [["Hi", "Hey"], []] })).rejects.toThrow(
      'question 1 ("Greeting") takes one answer, not 2.',
    )
    await expect(answerQuestion(ports, "ses_parent", { sessionID: "ses_other", requestID: "question_1", answers: [] })).rejects.toThrow(
      "ses_other was not started with courier_spawn",
    )
    const answered = await answerQuestion(ports, "ses_parent", { ...input, answers: ["Something else", ["Ham", "Egg"]] })
    expect(answered.answered && answered.answers).toEqual([["Something else"], ["Ham", "Egg"]])
  })

  test("the top session's own question is its own: asking what a child asks links nothing and passes nothing on", async () => {
    const { told, host } = await setUp()
    const child = host.ask("ses_child")
    await settle()

    const parent = host.ask("ses_parent")
    await settle()
    await host.answer(parent, { q0: "Hi" })
    await settle()

    expect(host.stateOf(child)).toEqual({ status: "pending" })
    expect(told).toHaveLength(1)
  })

  test("answered in the child's own session: the parent is told it is settled, without a wake", async () => {
    const { told, host, store, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    await host.answer(form, { q0: "Hey" })
    await settle()

    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('<courier from="ses_child" answered="elsewhere" request="question_1">')
    expect(settled[0].text).toContain('was answered in its own session (User has answered your questions: "Which greeting?"="Hey".')
    expect(settled[0]).toMatchObject({ sessionID: "ses_parent", delivery: "steer", resume: false, description: "Fix the bug no longer asks a question" })
    expect(settled[0].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", answered: "elsewhere", request: "question_1", resume: false })
    expect(store.has("question/question_1")).toBe(false)
    expect(watched()).toBe(0)
    expect(relayState.questions.size + relayState.forms.size + relayState.calls.size).toBe(0)
  })

  test("dismissed in the child's own session: the parent is told and woken, since that ends the child's turn", async () => {
    const { ports, told, host, store } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    host.dismiss(form)
    await settle()

    expect(notices(told, "answered")).toHaveLength(1)
    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(notices(told, "answered")[0]).toMatchObject({ delivery: "steer", metadata: { answered: "dismissed" } })
    expect(notices(told, "answered")[0]).not.toHaveProperty("resume")
    expect(notices(told, "answered")[0]!.metadata).not.toHaveProperty("resume")
    expect(notices(told, "stopped")).toEqual([])
    expect(store.has("question/question_1")).toBe(false)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
  })

  test("a form someone else cancels with a reason fails the child's call: the parent is told, and woken", async () => {
    const { told, host, store, presence } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    await host.form.cancel({ sessionID: "ses_child", formID: form, message: "no terminal attached" })
    await settle()

    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('answered="failed" request="question_1"')
    expect(settled[0].text).toContain("was ended without an answer: its question call failed (no terminal attached)")
    expect(settled[0]).toMatchObject({ delivery: "steer", metadata: { answered: "failed" } })
    expect(settled[0]).not.toHaveProperty("resume")
    expect(store.has("question/question_1")).toBe(false)
    expect(presence.watches.size).toBe(0)
  })

  test("how a question's call ended is read from its failure", () => {
    expect(endedBy({ type: "aborted", message: DISMISSED })).toEqual({ by: "dismissed" })
    expect(endedBy({ type: "aborted", message: LOCATION_CLOSED })).toEqual({ by: "closing" })
    expect(endedBy(STOPPED)).toEqual({ by: "stopped" })
    expect(endedBy({ type: "aborted", message: "anything else" })).toEqual({ by: "stopped" })
    expect(endedBy({ type: "tool.execution", message: DISMISSED })).toEqual({ by: "failed", error: DISMISSED })
    expect(DISMISSED).toBe("The user dismissed this question")
    expect(LOCATION_CLOSED).toBe("Interaction cancelled because the location shut down")
  })

  test("a child stopped while the parent cannot be told: the event's handling fails, and the next load tells the parent", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const restore = failing(ports)

    host.stop(form)
    await settle()
    restore()

    expect(host.errors).toEqual(["Error: server busy"])
    expect(told).toHaveLength(1)
    await noticeCutOff(ports)
    expect(notices(told, "restarted")).toHaveLength(1)
  })

  test("a child whose turn is stopped while it asks: the question stays, the parent is told, and the answer goes as a message", async () => {
    const { ports, store, told, host, watched, advance } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    host.stop(form)
    await settle()

    expect(host.stateOf(form)).toEqual({ status: "cancelled" })
    expect(store.has("question/question_1")).toBe(true)
    expect(watched()).toBe(0)
    const stopped = notices(told, "stopped")
    expect(stopped).toHaveLength(1)
    expect(stopped[0].text).toContain('<courier from="ses_child" asks="question" request="question_1" stopped="true">')
    expect(stopped[0]).toMatchObject({ sessionID: "ses_parent", delivery: "steer", resume: false, metadata: { stopped: "true", resume: false } })
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])

    await noticeCutOff(ports)
    await advance(60_000)
    expect(told).toHaveLength(2)

    const answered = await answerQuestion(ports, "ses_parent", hi)
    expect(answered).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1)).toMatchObject({ sessionID: "ses_child", delivery: "steer" })
    expect(told.at(-1).resume).toBeUndefined()
    expect(told.at(-1).metadata).toEqual({ source: "courier", from: "ses_parent", answers: "question_1" })
    expect(told.at(-1).text).toContain('<courier from="ses_parent" answers="question_1">\nYour question question_1 was cut off before it was answered')
    expect(told.at(-1).text).toContain('"Which greeting?"="Hi"')
    expect(store.has("question/question_1")).toBe(false)
    expect(relayState.questions.size + relayState.calls.size).toBe(0)
  })

  test("the call's failure reaching the relay before the form's cancel settles the question all the same, once", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    host.cancelled(form)

    await Promise.all([
      questionCallFailed(ports, { sessionID: "ses_child", id: "call_1", error: STOPPED }),
      questionCallFailed(ports, { sessionID: "ses_child", id: "call_1", error: STOPPED }),
    ])
    await questionCancelled(ports, { id: form })
    await questionCallFailed(ports, { sessionID: "ses_child", id: "call_1", error: STOPPED })

    expect(notices(told, "stopped")).toHaveLength(1)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
  })

  test("a dismissal both subscriptions bring at once settles the question once", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    host.cancelled(form)
    const dismissed = { sessionID: "ses_child", id: "call_1", error: { type: "aborted", message: DISMISSED } }

    await Promise.all([questionCancelled(ports, { id: form }), questionCancelled(ports, { id: form })])
    await Promise.all([questionCallFailed(ports, dismissed), questionCallFailed(ports, dismissed)])

    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["dismissed"])
  })

  test("an answer in the child's session both subscriptions bring at once settles the question once", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    await host.answer(form, { q0: "Hey" })

    await Promise.all([questionReplied(ports, { id: form, answer: { q0: "Hey" } }), questionReplied(ports, { id: form, answer: { q0: "Hey" } }), relayOpenQuestions(ports)])

    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["elsewhere"])
  })

  test("a failed call that is no question's, or of a question already settled, is left alone", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    await questionCallFailed(ports, { sessionID: "ses_child", id: "call_other", error: STOPPED })
    await questionCallFailed(ports, { sessionID: "ses_other", id: "call_1", error: STOPPED })
    await questionReplied(ports, { id: "frm_unknown", answer: { q0: "Hi" } })
    await questionCancelled(ports, { id: "frm_unknown" })
    expect(told).toHaveLength(1)

    await answerQuestion(ports, "ses_parent", hi)
    await questionCallFailed(ports, { sessionID: "ses_child", id: "call_1", error: STOPPED })
    await questionCancelled(ports, { id: form })
    expect(told).toHaveLength(1)
  })

  test("a location closing cancels the form and fails the call as shut down: the question is kept, and the next load tells the parent", async () => {
    const { ports, store, told, host, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    host.close(form)
    await settle()

    expect(told).toHaveLength(1)
    expect(watched()).toBe(0)
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
    await noticeCutOff(ports)
    expect(told.at(-1).text).toContain('asks="question" request="question_1" restarted="true"')
  })

  test("a location closing while OpenCode keeps running: an instance still loaded tells the parent a little later, once", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const elsewhere: any[] = []
    const leave = joinRelay({ ...ports, session: { ...ports.session, synthetic: async (input: any) => (elsewhere.push(input), { id: "msg" }) } as any })
    const form = host.ask("ses_child")
    await settle()

    host.close(form)
    await advance(29)
    expect(elsewhere).toEqual([])
    await advance(51)

    expect(told).toHaveLength(1)
    expect(elsewhere).toHaveLength(1)
    expect(elsewhere[0]).toMatchObject({ sessionID: "ses_parent" })
    expect(elsewhere[0].text).toContain('request="question_1" restarted="true"')
    leave()
  })

  test("with no instance loaded any more, a closed location's question is told about by the next load only", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const form = host.ask("ses_child")
    await settle()

    host.close(form)
    await advance(80)
    expect(told).toHaveLength(1)

    await noticeCutOff(ports)
    expect(notices(told, "restarted")).toHaveLength(1)
  })

  test("a form cancelled with no failure of its call following is told as cut off a little later; a failure that still comes settles it", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const leave = joinRelay(ports)
    const quiet = host.ask("ses_child")
    await settle()

    host.cancelled(quiet)
    await advance(80)
    expect(notices(told, "restarted").map((item) => item.metadata.request)).toEqual(["question_1"])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])

    host.failed(quiet, { type: "aborted", message: DISMISSED })
    await settle()
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["dismissed"])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    leave()
  })

  test("a stopped question is not told about a second time once the wait for its call's failure is over", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const leave = joinRelay(ports)
    const form = host.ask("ses_child")
    await settle()

    host.stop(form)
    await advance(80)

    expect(told.map((item) => (item.text.includes(' stopped="true"') ? "stopped" : item.text.includes(' restarted="true"') ? "restarted" : "asks"))).toEqual(["asks", "stopped"])
    leave()
  })
})

describe("an answer that meets a form already settled", () => {
  test("answered in the child's session with the event not yet in: nothing is passed on, and the parent is told where it was answered", async () => {
    const { ports, told, host, store } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    await host.answer(form, { q0: "Hey" })

    expect(await answerQuestion(ports, "ses_parent", hi)).toEqual({ sessionID: "ses_child", requestID: "question_1", answered: false })

    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hey" } })
    expect(notices(told, "answered").map((item) => item.text)).toEqual([expect.stringContaining('was answered in its own session (User has answered your questions: "Which greeting?"="Hey"')])
    expect(toChild(told)).toEqual([])
    expect(store.has("question/question_1")).toBe(false)
    await questionReplied(ports, { id: form, answer: { q0: "Hey" } })
    expect(notices(told, "answered")).toHaveLength(1)
  })

  test("cancelled or gone with the event not yet in: nothing is passed on, and the question is kept as cut off", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const leave = joinRelay(ports)
    const cancelled = host.ask("ses_child")
    const gone = host.ask("ses_child")
    await settle()
    host.events.reach = false
    host.cancelled(cancelled)
    host.forms.delete(gone)

    expect((await answerQuestion(ports, "ses_parent", hi)).answered).toBe(false)
    expect((await answerQuestion(ports, "ses_parent", { ...hi, requestID: "question_2" })).answered).toBe(false)

    expect(toChild(told)).toEqual([])
    expect((await pendingQuestions(ports.storage, "ses_child")).map((pending) => pending.stopped)).toEqual([true, true])
    await advance(80)
    expect(notices(told, "restarted").map((item) => item.metadata.request).sort()).toEqual(["question_1", "question_2"])
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "message" })
    leave()
  })

  test("cancelled with a reason with the event not yet in: the parent is told the call failed", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    host.cancelled(form, "no terminal attached")

    expect((await answerQuestion(ports, "ses_parent", hi)).answered).toBe(false)

    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["failed"])
    expect(notices(told, "answered")[0].text).toContain("its question call failed (no terminal attached)")
  })

  test("a reply that fails while the form still waits is the caller's to see: the question stays the person's to answer, and is still closed when nobody is there", async () => {
    const { advance, ports, store, told, host, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const reply = host.form.reply
    host.form.reply = async () => {
      throw new Error("Unknown form field: q7")
    }

    await expect(answerQuestion(ports, "ses_parent", hi)).rejects.toThrow("Unknown form field: q7")
    await expect(answerForPerson(ports, { ...hi, answers: [["Hi"]] })).rejects.toThrow("Unknown form field: q7")

    expect(host.stateOf(form)).toEqual({ status: "pending" })
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])
    expect(watched()).toBe(1)
    expect(told).toHaveLength(1)
    host.form.reply = reply
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "result" })
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    await advance(10 * UNATTENDED_MS)
    expect(told).toHaveLength(1)
  })

  test("a form whose state cannot be read is taken to wait still: the reply's failure is the caller's to see, and the question keeps its form", async () => {
    const { ports, told, host, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.events.reach = false
    await host.answer(form, { q0: "Hey" })
    const get = host.form.get
    host.form.get = async () => {
      throw new Error("location busy")
    }

    await expect(answerQuestion(ports, "ses_parent", hi)).rejects.toThrow("Form already settled: frm_1")
    await relayOpenQuestions(ports)

    expect(watched()).toBe(1)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])
    host.form.get = get
    await relayOpenQuestions(ports)
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["elsewhere"])
  })

  test("a form is answered in one place, by its id: a reply, or a cancel with courier's reason when nobody answered", async () => {
    const { ports, host } = await setUp()
    host.events.reach = false
    const replied = host.ask("ses_child", [...greeting, ...toppings])
    const closed = host.ask("ses_child")
    const question = { sessionID: "ses_child", questions: [...greeting, ...toppings] }

    expect(await answerForm(ports, question, replied, { answers: [["Hi"], ["Egg"]] })).toBe(true)
    expect(await answerForm(ports, question, closed, { unattended: true })).toBe(true)
    expect(await answerForm(ports, question, closed, { unattended: true })).toBe(false)
    expect(await answerForm(ports, question, "frm_unknown", { answers: [["Hi"], []] })).toBe(false)
    await expect(answerForm(ports, { ...question, sessionID: "ses_other" }, replied, { answers: [["Hi"], []] })).resolves.toBe(false)

    expect(host.stateOf(replied)).toEqual({ status: "answered", answer: { q0: "Hi", q1: ["Egg"] } })
    expect(host.stateOf(closed)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
  })
})

describe("a question's record and answers that cross", () => {
  const cutOff = async (set: Awaited<ReturnType<typeof setUp>>) => {
    const form = set.host.ask("ses_child")
    await settle()
    set.host.stop(form)
    await settle()
    return form
  }

  test("on load, a cut-off question this process knows is dropped once its child is off the roster", async () => {
    const set = await setUp()
    const { ports, store, told } = set
    await cutOff(set)
    store.delete("roster/ses_parent/ses_child")

    await noticeCutOff(ports)

    expect(store.has("question/question_1")).toBe(false)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect(told).toHaveLength(2)
  })

  test("an answer sent whose stored question could not be dropped is not sent again", async () => {
    const set = await setUp()
    const { ports, store, told } = set
    await cutOff(set)
    ;(ports.storage as any).remove = async () => {
      throw new Error("disk full")
    }

    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "message" })
    expect(store.has("question/question_1")).toBe(true)
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: false })
    expect(toChild(told)).toHaveLength(1)
  })

  test("answered in the child's session while the parent is being told: the notices keep their order and nothing is left stored", async () => {
    const { ports, store, told, host } = await setUp()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async (input: any) => {
      if (input.text.includes(' asks="question"')) await held
      return synthetic(input)
    }
    const form = host.ask("ses_child")
    await settle()

    await host.answer(form, { q0: "Hi" })
    await settle()
    expect(told).toEqual([])
    release()
    await settle()

    expect(told.map((item) => (item.text.includes(' asks="question"') ? "asks" : "answered"))).toEqual(["asks", "answered"])
    expect(store.has("question/question_1")).toBe(false)
  })

  test("a cut-off question answered twice at once is passed on once", async () => {
    const set = await setUp()
    const { ports, told } = set
    await cutOff(set)

    const both = await Promise.all([answerQuestion(ports, "ses_parent", hi), answerQuestion(ports, "ses_parent", hi)])

    expect(both.map((result) => result.answered).sort()).toEqual([false, true])
    expect(toChild(told)).toHaveLength(1)
  })

  test("a waiting question answered twice at once gets one reply", async () => {
    const { ports, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    let replies = 0
    const reply = host.form.reply
    host.form.reply = async (input) => {
      replies++
      return reply(input)
    }

    const both = await Promise.all([answerQuestion(ports, "ses_parent", hi), answerQuestion(ports, "ses_parent", { ...hi, answers: ["Hey"] })])

    expect(both.map((result) => result.answered).sort()).toEqual([false, true])
    expect(replies).toBe(1)
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
  })

  test("a second answer to a cut-off question waits for the first, and goes on when the first could not be sent", async () => {
    const set = await setUp()
    const { ports, told } = set
    await cutOff(set)
    const synthetic = ports.session.synthetic
    let fail!: () => void
    ;(ports.session as any).synthetic = () =>
      new Promise((_, reject) => (fail = () => reject(new Error("server busy")))).finally(() => ((ports.session as any).synthetic = synthetic)) as any

    const first = answerQuestion(ports, "ses_parent", hi)
    await settle()
    const second = answerQuestion(ports, "ses_parent", { ...hi, answers: ["Hey"] })
    await settle()
    fail()

    await expect(first).rejects.toThrow("server busy")
    expect(await second).toMatchObject({ answered: true, by: "message" })
    expect(toChild(told).map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hey"')])
  })

  test("an answer waits for one that another copy of the plugin passes on, and is not passed on again when that one went through", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    let passed!: () => void
    relayState.passing.set("question_1", new Promise<void>((resolve) => (passed = resolve)))
    let answered: unknown
    void answerQuestion(ports, "ses_parent", hi)
      .then((result) => (answered = result))
      .catch((error) => (answered = error))
    await settle()
    expect(answered).toBeUndefined()

    relayState.answered.add("question_1")
    relayState.passing.delete("question_1")
    passed()
    await settle()

    expect(answered).toMatchObject({ answered: false })
    expect(toChild(told)).toEqual([])
    expect(host.stateOf(form)).toEqual({ status: "pending" })
  })

  test("an answer gives up after the wait behind one that another copy passes on and that hangs", async () => {
    const { ports, host, advance } = await setUp({ passingWaitMs: 30 })
    host.ask("ses_child")
    await settle()
    relayState.passing.set("question_1", new Promise(() => undefined))
    let failed: unknown
    void answerQuestion(ports, "ses_parent", hi).catch((error) => (failed = error))
    await advance(29)
    expect(failed).toBeUndefined()

    await advance(1)
    expect(String(failed)).toBe("Error: another answer to question_1 is still being passed on; try again in a while.")
    relayState.passing.delete("question_1")
  })

  test("an answer does not wait for ever behind one that hangs", async () => {
    const set = await setUp({ passingWaitMs: 30 })
    const { ports, told, advance } = set
    await cutOff(set)
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = () => {
      ;(ports.session as any).synthetic = synthetic
      return new Promise(() => undefined)
    }

    void answerQuestion(ports, "ses_parent", hi).catch(() => undefined)
    await advance(5)
    const second = answerQuestion(ports, "ses_parent", { ...hi, answers: ["Hey"] })
    await advance(25)
    expect(await second).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1).text).toContain('"Which greeting?"="Hey"')
  })

  test("a question whose parent could not be told is still listed, and an answer still reaches its form", async () => {
    const { ports, store, told, logged, host } = await setUp()
    const restore = failing(ports)
    const form = host.ask("ses_child")
    await settle()
    restore()

    expect(told).toEqual([])
    expect(logged).toEqual(["courier question: could not tell ses_parent about question_1: Error: server busy"])
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "result" })
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
  })

  test("on load, a stored question whose answer already went out in this process is dropped, not told about", async () => {
    const set = await setUp()
    const { ports, store, told } = set
    await cutOff(set)
    const { remove, set: write } = ports.storage
    ;(ports.storage as any).remove = async () => {
      throw new Error("disk full")
    }
    ;(ports.storage as any).set = async () => {
      throw new Error("disk full")
    }
    await answerQuestion(ports, "ses_parent", hi)
    ;(ports.storage as any).remove = remove
    ;(ports.storage as any).set = write
    const before = told.length

    await noticeCutOff(ports)

    expect(store.has("question/question_1")).toBe(false)
    expect(told).toHaveLength(before)
  })

  test("an answer to a cut-off question that could not be sent can be passed on again", async () => {
    const set = await setUp()
    const { ports, store, told } = set
    await cutOff(set)
    const restore = failing(ports)

    await expect(answerQuestion(ports, "ses_parent", hi)).rejects.toThrow("server busy")
    expect(store.has("question/question_1")).toBe(true)
    restore()
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1).sessionID).toBe("ses_child")
  })

  test("the top session's answer reaches the form while the notice to the parent hangs, and the record goes with it", async () => {
    const { ports, store, host } = await setUp()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = () => new Promise(() => undefined)
    const form = host.ask("ses_child")
    await settle()
    expect(store.has("question/question_1")).toBe(true)

    const answered = await answerQuestion(ports, "ses_parent", hi)

    expect(answered).toMatchObject({ answered: true, by: "result" })
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    expect(store.has("question/question_1")).toBe(false)
    ;(ports.session as any).synthetic = synthetic
  })

  test("a question whose record could not be stored is answered all the same after its call was cut off", async () => {
    const { ports, store, told, host } = await setUp()
    const write = ports.storage.set
    ;(ports.storage as any).set = async (key: string, value: unknown) => {
      if (key.startsWith("question/")) throw new Error("disk full")
      return write.call(ports.storage, key, value as never)
    }
    const form = host.ask("ses_child")
    await settle()
    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(false)

    host.stop(form)
    await settle()

    expect(notices(told, "stopped")).toHaveLength(1)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "message" })
    expect(toChild(told).map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hi"')])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
  })

  test("a question the parent could not be told about is not reported settled to it", async () => {
    const { ports, store, told, host } = await setUp()
    const restore = failing(ports)
    const form = host.ask("ses_child")
    await settle()
    restore()

    await host.answer(form, { q0: "Hey" })
    await settle()

    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(false)
  })

  test("a question whose answer is being passed on is not listed", async () => {
    const set = await setUp()
    const { ports } = set
    await cutOff(set)
    const synthetic = ports.session.synthetic
    let release!: () => void
    ;(ports.session as any).synthetic = () => new Promise<void>((resolve) => (release = resolve)).then(() => ({ id: "msg" }))

    const answering = answerQuestion(ports, "ses_parent", hi)
    await settle()

    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    release()
    expect(await answering).toMatchObject({ answered: true, by: "message" })
    ;(ports.session as any).synthetic = synthetic
  })

  test("a cut-off notice that could not be sent is sent on the next load", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const restore = failing(ports)
    host.stop(form)
    await settle()
    restore()
    expect(notices(told, "stopped")).toHaveLength(0)

    await noticeCutOff(ports)

    expect(notices(told, "restarted")).toHaveLength(1)
  })

  test("an answer arriving as the child answers in its own session is not sent on while the record is being dropped", async () => {
    const { ports, store, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const remove = ports.storage.remove
    ;(ports.storage as any).remove = (key: string) =>
      new Promise((resolve) => setTimeout(resolve, 30)).then(() => remove.call(ports.storage, key))
    await host.answer(form, { q0: "Hey" })

    const answered = await answerQuestion(ports, "ses_parent", hi)

    expect(answered).toMatchObject({ answered: false })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(store.has("question/question_1")).toBe(false)
    expect(toChild(told)).toEqual([])
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hey" } })
  })

  test("a question of a child's child goes to the session at the top, which alone answers it", async () => {
    const { ports, told, host } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_grandchild", parentID: "ses_child", title: "Sub task", directory: "/repo", isolated: false, createdAt: 2 })
    const grandchild = host.ask("ses_grandchild")
    await settle()

    expect(told[0].sessionID).toBe("ses_parent")
    expect(told[0].text).toContain('"Sub task", which ses_child started with courier_spawn, a session started from yours')
    await expect(
      answerQuestion(ports, "ses_child", { sessionID: "ses_grandchild", requestID: "question_1", answers: ["Hi"] }),
    ).rejects.toThrow("ses_grandchild's questions go to ses_parent")
    host.ask("ses_child")
    await settle()
    expect(notices(told, "asks").map((item) => item.sessionID)).toEqual(["ses_parent", "ses_parent"])

    expect(await answerQuestion(ports, "ses_parent", { sessionID: "ses_grandchild", requestID: "question_1", answers: ["Hey"] })).toMatchObject({ answered: true, by: "result" })
    expect(host.stateOf(grandchild)).toEqual({ status: "answered", answer: { q0: "Hey" } })
  })
})

describe("questions the event stream did not bring", () => {
  test("a form whose form.created was missed is relayed when the events are followed again, from the forms of the roster's running sessions", async () => {
    const { ports, told, host, watched } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_resting", parentID: "ses_parent", title: "Done", directory: "/repo", isolated: false, createdAt: 2 })
    host.resting.add("ses_resting")
    host.events.reach = false
    host.ask("ses_child")
    host.ask("ses_other")
    host.show("ses_child", { title: "Web Search", metadata: { kind: "websearch.provider" }, fields: [{ key: "choice", type: "string" }] })
    await settle()
    expect(told).toEqual([])

    await Promise.all([relayOpenQuestions(ports), relayOpenQuestions(ports)])
    await relayOpenQuestions(ports)

    expect(host.listed.sort()).toEqual(["ses_child", "ses_child", "ses_child"])
    expect(notices(told, "asks").map((item) => item.metadata.request)).toEqual(["question_1"])
    expect(watched()).toBe(1)
    expect(await answerQuestion(ports, "ses_parent", hi)).toMatchObject({ answered: true, by: "result" })
  })

  test("a form created as it is listed is relayed once", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")

    await Promise.all([relayOpenQuestions(ports), questionAsked(ports, host.forms.get(form)!.info)])
    await settle()

    expect(notices(told, "asks")).toHaveLength(1)
    expect(relayState.questions.size).toBe(1)
  })

  test("a question whose form was settled while no event came is settled when the events are followed again", async () => {
    const { advance, ports, told, host } = await setUp({ closingGraceMs: 30 })
    const leave = joinRelay(ports)
    const answered = host.ask("ses_child")
    const stopped = host.ask("ses_child")
    const waiting = host.ask("ses_child")
    await settle()
    host.events.reach = false
    await host.answer(answered, { q0: "Hey" })
    host.cancelled(stopped)

    await relayOpenQuestions(ports)
    await advance(80)

    expect(notices(told, "answered").map((item) => item.metadata.request)).toEqual(["question_1"])
    expect(notices(told, "restarted").map((item) => item.metadata.request)).toEqual(["question_2"])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([
      { type: "question", requestID: "question_2", questions: greeting, stopped: true },
      { type: "question", requestID: "question_3", questions: greeting },
    ])
    expect(host.stateOf(waiting)).toEqual({ status: "pending" })
    leave()
  })

  test("a form settled while its session's place in the tree is read is not relayed", async () => {
    const { ports, told, host, store, watched } = await setUp()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const scan = ports.storage.scan
    ;(ports.storage as any).scan = async (input: never) => {
      await held
      return scan.call(ports.storage, input)
    }
    const get = ports.storage.get
    ;(ports.storage as any).get = async (key: string) => {
      await held
      return get.call(ports.storage, key)
    }
    const form = host.ask("ses_child")
    await settle()

    await host.answer(form, { q0: "Hey" })
    release()
    await settle()

    expect(told).toEqual([])
    expect(watched()).toBe(0)
    expect(store.has("question/question_1")).toBe(false)
    expect(relayState.questions.size + relayState.forms.size).toBe(0)
  })

  test("a session whose forms cannot be listed does not keep the others from being relayed", async () => {
    const { ports, told, host } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_broken", parentID: "ses_parent", title: "Broken", directory: "/gone", isolated: false, createdAt: 2 })
    host.events.reach = false
    host.ask("ses_child")
    const list = host.form.list
    host.form.list = async (input) => {
      if (input.sessionID === "ses_broken") throw new Error("location gone")
      return list(input)
    }

    await relayOpenQuestions(ports)

    expect(notices(told, "asks")).toHaveLength(1)
  })
})

describe("a question an older copy of the plugin holds through its wrap of the question tool", () => {
  const held = (calls: unknown[], accepts = true) => {
    relayState.questions.set("question_old", {
      requestID: "question_old",
      sessionID: "ses_child",
      top: "ses_parent",
      title: "Fix the bug",
      questions: greeting,
      askedAt: 1_000_000,
      call: async (outcome) => (calls.push(outcome), accepts),
    })
  }
  const old = { sessionID: "ses_child", requestID: "question_old", answers: ["Hi"] }

  test("is answered and closed through that copy's call, and its form is not relayed a second time", async () => {
    const { ports, told, host } = await setUp()
    const calls: unknown[] = []
    held(calls)

    const form = host.ask("ses_child")
    await settle()
    await relayOpenQuestions(ports)
    expect(told).toEqual([])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_old", questions: greeting }])

    expect(await answerQuestion(ports, "ses_parent", old)).toMatchObject({ answered: true, by: "result" })
    expect(calls).toEqual([{ answers: [["Hi"]] }])
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    expect(relayState.questions.size).toBe(0)

    relayState.answered.clear()
    held(calls)
    expect(await closeUnattended(ports, relayState.questions.get("question_old")!)).toBe(true)
    expect(calls.at(-1)).toEqual({ unattended: true })
  })

  test("an answer that copy's call no longer takes goes as a message once that copy has kept the question as cut off, and nowhere once it settled it", async () => {
    const { ports, told } = await setUp()
    held([], false)
    relayState.questions.get("question_old")!.settling = Promise.resolve()

    expect(await answerQuestion(ports, "ses_parent", old)).toMatchObject({ answered: true, by: "message" })
    expect(toChild(told)).toHaveLength(1)

    held([], false)
    relayState.questions.get("question_old")!.settling = Promise.resolve().then(() => void relayState.questions.delete("question_old"))
    relayState.answered.clear()
    expect(await answerQuestion(ports, "ses_parent", old)).toMatchObject({ answered: false })
    expect(toChild(told)).toHaveLength(1)
  })
})

describe("the question of a roster entry with native: true, as 1.1.0 wrote it", () => {
  const stored = (ports: QuestionPorts, sessionID = "ses_child", parentID = "ses_parent") =>
    childStore(ports.storage).record({ sessionID, parentID, title: "Fix the bug", directory: "/repo", isolated: false, createdAt: 1, native: true })

  test("is relayed like any child's: the top is told the person answers it, and their answer reaches the child's form", async () => {
    const { ports, store, told, host } = await setUp()
    await stored(ports)
    const form = host.ask("ses_child")
    await settle()

    expect(told).toHaveLength(1)
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_1">')
    expect(told[0].text).toContain("The person answers it themselves, in their terminal, where the question opens by itself")
    expect(store.get("question/question_1")).not.toHaveProperty("native")

    expect(await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).toMatchObject({ answered: true, by: "result" })
    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    await settle()
    expect(store.has("question/question_1")).toBe(false)
  })

  test("answered in its own session, the parent is told it was answered there", async () => {
    const { ports, told, host } = await setUp()
    await stored(ports)
    const form = host.ask("ses_child")
    await settle()

    await host.answer(form, { q0: "Hey" })
    await settle()
    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('<courier from="ses_child" answered="elsewhere" request="question_1">')
    expect(settled[0].text).toContain("was answered in its own session (")
  })

  test("a question 1.1.0 stored with native: true reads after a restart: the parent is told, and its answer reaches the child as a message", async () => {
    const { ports, store, told } = await setUp()
    await stored(ports)
    store.set("question/question_a", { requestID: "question_a", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions: greeting, askedAt: 1_000_000, native: true })

    await noticeCutOff(ports)

    expect(told).toHaveLength(1)
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_a" restarted="true">')
    expect(told[0].text).toContain("which reaches it as a message and wakes it")
    expect(await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_a", answers: [["Hi"]] })).toMatchObject({ answered: true, by: "message" })
  })
})

describe("noticeCutOff", () => {
  test("tells the parent about a question a restart cut off, once, and drops stale ones", async () => {
    const { ports, store, told } = await setUp()
    const asked = (requestID: string, extra: Partial<Asked> = {}): Asked => ({
      requestID,
      sessionID: "ses_child",
      top: "ses_parent",
      title: "Fix the bug",
      questions: greeting,
      askedAt: 1_000_000,
      ...extra,
    })
    store.set("question/question_a", asked("question_a"))
    store.set("question/question_old", asked("question_old", { askedAt: 1_000_000 - RETENTION_MS - 1 }))
    store.set("question/question_gone", asked("question_gone", { sessionID: "ses_unknown" }))

    await noticeCutOff(ports)
    await noticeCutOff(ports)

    expect(told).toHaveLength(1)
    expect(told[0].sessionID).toBe("ses_parent")
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_a" restarted="true">')
    expect(told[0].text).toContain("when OpenCode restarted, or closed the session's project")
    expect([...store.keys()].filter((key) => key.startsWith("question/"))).toEqual(["question/question_a"])
    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_a", answers: [["Hi"]] })
    expect(answered).toMatchObject({ answered: true, by: "message" })
  })

  test("a notice slow to go out does not hold up the others", async () => {
    const { ports, store, told } = await setUp()
    const stored = (requestID: string, askedAt: number) => ({ requestID, sessionID: "ses_child", top: "ses_parent", title: "t", questions: greeting, askedAt })
    store.set("question/question_new", stored("question_new", 1_000_000))
    store.set("question/question_older", stored("question_older", 999_999))
    let olderSent: () => void = () => undefined
    const older = new Promise<void>((resolve) => (olderSent = resolve))
    ;(ports.session as any).synthetic = async (input: any) => {
      if (input.text.includes('request="question_new"')) await Promise.race([older, new Promise((resolve) => setTimeout(resolve, 200))])
      told.push(input)
      if (input.text.includes('request="question_older"')) olderSent()
      return { id: `msg_${told.length}` }
    }

    await noticeCutOff(ports)

    expect(told.map((item) => /request="(\w+)"/.exec(item.text)?.[1])).toEqual(["question_older", "question_new"])
  })

  test(`keeps at most ${MAX_STORED} questions, the newest`, async () => {
    const { ports, store } = await setUp()
    for (let i = 0; i < MAX_STORED + 5; i++)
      store.set(`question/question_${i}x`, { requestID: `question_${i}x`, sessionID: "ses_child", top: "ses_parent", title: "t", questions: greeting, askedAt: 1_000_000 - i })

    await noticeCutOff(ports)

    const kept = [...store.keys()].filter((key) => key.startsWith("question/"))
    expect(kept).toHaveLength(MAX_STORED)
    expect(kept).not.toContain(`question/question_${MAX_STORED}x`)
  })
})

describe("the relay's runtime", () => {
  test("run settles as the effect ends, by the system clock unless a test sets another", async () => {
    const started = Date.now()
    expect(await run(Effect.as(Effect.sleep(5), "slept"))).toBe("slept")
    expect(Date.now() - started).toBeGreaterThanOrEqual(4)
    expect(await run(Effect.as(Effect.sleep(0), "at once"))).toBe("at once")
    await expect(run(Effect.fail(new Error("failed")))).rejects.toThrow("failed")
  })

  test("background reports a failure, and not an interruption by stopRelay", async () => {
    const failed: unknown[] = []
    await background(Effect.fail(new Error("failed")), (error) => failed.push(error))
    const pending = background(Effect.never, (error) => failed.push(error))
    await stopRelay()
    await pending
    expect(failed.map(String)).toEqual(["Error: failed"])
  })

  test("a sleep longer than a timer takes starts without building every part first, and is not cut short at once", async () => {
    const failed: unknown[] = []
    let woke = false
    const pending = background(Effect.andThen(Effect.sleep(1e15), Effect.sync(() => (woke = true))), (error) => failed.push(error))
    await settle()
    await stopRelay()
    await pending
    expect({ woke, failed }).toEqual({ woke: false, failed: [] })
  })
})

test("a cut-off question is told through a member of this copy's hub first, else through any copy's loaded instance", () => {
  const subscribe = hub.subscribe
  hub.subscribe = undefined
  const elsewhere = { directory: "/old" } as never
  relayState.loaded.add(elsewhere)
  expect(anyLoaded()).toBe(elsewhere)
  const questions = { directory: "/a" } as never
  const later = { storage: { get: async () => undefined, set: async () => {}, scan: async () => ({ entries: [] }) }, now: () => 0, log: () => {} }
  const leave = join({ directory: "/a", permission: {}, later, watch: {}, questions, log: () => {} } as unknown as Member)
  expect(anyLoaded()).toBe(questions)
  void leave()
  relayState.loaded.delete(elsewhere)
  hub.subscribe = subscribe
})

test("a cut-off question is told through a member of this copy's hub first, else through any copy's loaded instance", () => {
  const subscribe = hub.subscribe
  hub.subscribe = undefined
  const elsewhere = { directory: "/old" } as never
  relayState.loaded.add(elsewhere)
  expect(anyLoaded()).toBe(elsewhere)
  const questions = { directory: "/a" } as never
  const later = { storage: { get: async () => undefined, set: async () => {}, scan: async () => ({ entries: [] }) }, now: () => 0, log: () => {} }
  const leave = join({ directory: "/a", permission: {}, later, watch: {}, questions, log: () => {} } as unknown as Member)
  expect(anyLoaded()).toBe(questions)
  void leave()
  relayState.loaded.delete(elsewhere)
  hub.subscribe = subscribe
})

describe("a question answered by the person in the TUI's asks inbox", () => {
  const input = { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] }

  test("answers the child's form, and the parent, told about it, is told once that it is settled", async () => {
    const { ports, told, host, store } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    expect(await answerForPerson(ports, input)).toEqual({ ...input, answered: true, by: "result" })

    expect(host.stateOf(form)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    await settle()
    expect(store.has("question/question_1")).toBe(false)
    expect(told.map((item) => item.sessionID)).toEqual(["ses_parent", "ses_parent"])
    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('<courier from="ses_child" answered="elsewhere" request="question_1">')
    expect(settled[0].text).toContain('"Which greeting?"="Hi"')
    expect(settled[0].text).toContain('The question question_1 of this session, "Fix the bug", was answered by the person (')
    expect(settled[0].text).not.toContain("in its own session")
    expect(settled[0].text).toContain("so it no longer waits.")
    expect(settled[0]).toMatchObject({ delivery: "steer", resume: false, description: "Fix the bug no longer asks a question", metadata: { answered: "elsewhere", resume: false } })
    expect(relayState.questions.size).toBe(0)
    expect((await answerQuestion(ports, "ses_parent", { ...input, answers: ["Hey"] })).answered).toBe(false)
    expect(told).toHaveLength(2)
  })

  test("a cut-off question gets the answer as a message, and the parent one notice", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    host.stop(form)
    await settle()
    expect(notices(told, "stopped")).toHaveLength(1)

    expect(await answerForPerson(ports, input)).toEqual({ ...input, answered: true, by: "message" })
    await settle()

    expect(toChild(told).map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hi"')])
    expect(notices(told, "answered")).toHaveLength(1)
    expect(notices(told, "answered")[0].resume).toBe(false)
  })

  test("a parent never told about the question is not told it is settled", async () => {
    const { ports, told, host } = await setUp()
    const restore = failing(ports, "closed")
    host.ask("ses_child")
    await settle()
    restore()

    expect((await answerForPerson(ports, input)).answered).toBe(true)
    await settle()
    expect(told).toEqual([])
  })

  test("a question that no longer waits, or another session's, is not answered, and answers that do not fit are refused", async () => {
    const { ports, told, host } = await setUp()
    expect(await answerForPerson(ports, input)).toEqual({ sessionID: "ses_child", requestID: "question_1", answered: false })
    host.ask("ses_child")
    await settle()

    expect((await answerForPerson(ports, { ...input, sessionID: "ses_other" })).answered).toBe(false)
    await expect(answerForPerson(ports, { ...input, answers: [["Hi", "Hey"]] })).rejects.toThrow('question 1 ("Greeting") takes one answer, not 2.')
    expect(told).toHaveLength(1)
  })
})

describe("a question nobody answers", () => {
  test("is closed after a minute with no terminal seen on its tree: the child's form is cancelled with courier's reason, and the parent is told once, without a wake", async () => {
    const { advance, ports, store, told, host, presence, watched } = await setUp()
    const form = host.ask("ses_child", [...greeting, ...toppings])
    await settle()
    expect(watched()).toBe(1)

    await advance(UNATTENDED_MS - 1)
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    await advance(1)

    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    expect(UNATTENDED_QUESTION).toBe(
      "Courier closed this question without an answer: nobody answered it, and no terminal had a session of this tree open for a minute. Carry on without the answers, or report back with courier_send to the session that started you why you cannot.",
    )
    await settle()
    expect(told.map((item) => item.sessionID)).toEqual(["ses_parent", "ses_parent"])
    expect(told[1]).toMatchObject({ delivery: "steer", resume: false, description: "Fix the bug no longer asks a question" })
    expect(told[1].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", answered: "unattended", request: "question_1", resume: false })
    expect(told[1].text).toStartWith('<courier from="ses_child" answered="unattended" request="question_1">')
    expect(told[1].text).toContain("was closed by courier without an answer: nobody answered it, and no terminal had a session of this tree open for a minute")
    expect(store.has("question/question_1")).toBe(false)
    expect(relayState.questions.size + relayState.forms.size + relayState.calls.size).toBe(0)
    expect(presence.watches.size).toBe(0)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect((await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"], []] })).answered).toBe(false)
    await advance(10 * UNATTENDED_MS)
    expect(told).toHaveLength(2)
  })

  test("waits as long as a terminal is seen on its tree, and is closed a minute after the last time one was", async () => {
    const { advance, ports, told, host, presence } = await setUp()
    const form = host.ask("ses_child")
    await settle()

    for (let seen = 0; seen < 12; seen++) {
      await advance(15_000)
      terminalSeen(presence, "ses_parent", ports.now())
    }
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    expect(notices(told, "answered")).toEqual([])
    terminalSeen(presence, "ses_elsewhere", ports.now() + 30_000)

    await advance(UNATTENDED_MS - 1)
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    await advance(1)

    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    await settle()
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["unattended"])
  })

  test("a question of a child's child is kept by a terminal on the session at the top", async () => {
    const { advance, ports, host, presence } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_grandchild", parentID: "ses_child", title: "Sub task", directory: "/repo", isolated: false, createdAt: 2 })
    const form = host.ask("ses_grandchild")
    await settle()

    await advance(50_000)
    terminalSeen(presence, "ses_child", ports.now())
    terminalSeen(presence, "ses_parent", ports.now())
    await advance(59_999)
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    await advance(1)

    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
  })

  test("answered first, by the person or in its own session, it is not closed", async () => {
    const { advance, ports, told, host, presence, watched } = await setUp()
    const first = host.ask("ses_child")
    await settle()
    await advance(30_000)
    expect((await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).answered).toBe(true)
    expect(host.stateOf(first)).toEqual({ status: "answered", answer: { q0: "Hi" } })
    expect(watched()).toBe(0)

    const second = host.ask("ses_child")
    await settle()
    expect(watched()).toBe(1)
    await host.answer(second, { q0: "Hey" })
    await settle()
    expect(watched()).toBe(0)
    expect(presence.watches.size).toBe(0)

    await advance(10 * UNATTENDED_MS)
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["elsewhere", "elsewhere"])
  })

  test("a question whose call was cut off is not closed: it stays answerable, and no message wakes the child", async () => {
    const { advance, ports, store, told, host, presence, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!
    host.stop(form)
    await settle()
    expect(watched()).toBe(0)
    expect(presence.watches.size).toBe(0)

    await advance(10 * UNATTENDED_MS)
    expect(await closeUnattended(ports, question)).toBe(false)

    expect(toChild(told)).toEqual([])
    expect(notices(told, "answered")).toEqual([])
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
    expect(await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).toMatchObject({ answered: true, by: "message" })
  })

  test("a form cut off as the minute is up is not answered by a message, and the parent is not told it was closed", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!
    host.events.reach = false
    host.cancelled(form)

    expect(await closeUnattended(ports, question)).toBe(false)

    expect(toChild(told)).toEqual([])
    expect(notices(told, "answered")).toEqual([])
    expect(relayState.answered.has("question_1")).toBe(false)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
  })

  test("a question already answered is not closed, and closing one twice tells the parent once", async () => {
    const { ports, told, host } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!

    expect(await Promise.all([closeUnattended(ports, question), closeUnattended(ports, question)])).toEqual([true, false])
    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    await settle()
    expect(await closeUnattended(ports, question)).toBe(false)

    expect(notices(told, "answered")).toHaveLength(1)
  })

  test("a parent never told about the question is not told it was closed", async () => {
    const { advance, told, logged, ports, host } = await setUp()
    const restore = failing(ports)
    const form = host.ask("ses_child")
    await settle()
    restore()

    await advance(UNATTENDED_MS)

    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    await settle()
    expect(told).toEqual([])
    expect(logged).toEqual(["courier question: could not tell ses_parent about question_1: Error: server busy"])
  })

  test("a close that fails while the form still waits is logged and tried again a minute later, so the child's call is not left waiting", async () => {
    const { advance, told, logged, host, watched } = await setUp()
    const form = host.ask("ses_child")
    await settle()
    const cancel = host.form.cancel
    let attempts = 0
    host.form.cancel = async () => {
      attempts++
      throw new Error("location busy")
    }

    await advance(UNATTENDED_MS)
    expect(logged).toEqual(["courier question: could not close question_1, which nobody answered: Error: location busy"])
    expect(host.stateOf(form)).toEqual({ status: "pending" })
    expect(watched()).toBe(1)
    await advance(UNATTENDED_MS - 1)
    expect(attempts).toBe(1)

    host.form.cancel = cancel
    await advance(1)
    expect(host.stateOf(form)).toEqual({ status: "cancelled", message: UNATTENDED_QUESTION })
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["unattended"])
    expect(watched()).toBe(0)
  })
})

describe("the events a question's relay follows", () => {
  const joined = (ports: QuestionPorts) => {
    const subscribe = hub.subscribe
    hub.subscribe = undefined
    const later = { storage: { get: async () => undefined, set: async () => {}, scan: async () => ({ entries: [] }) }, now: () => 0, log: () => {} }
    const watch = { storage: ports.storage, session: ports.session, permissions: () => [], now: ports.now, log: ports.log } as never
    const leave = join({ directory: "/repo", permission: {}, later, watch, questions: ports, log: () => {} } as unknown as Member)
    return {
      watch,
      leave: () => {
        void leave()
        hub.subscribe = subscribe
      },
    }
  }
  const state = () => ({ ...hub.watched, forms: hub.forms, shown: new Map(), presence: createPresence(undefined, new Map()) })

  test("form.created, form.replied, form.cancelled and session.tool.failed, each handled once however many subscriptions bring it", async () => {
    const { ports, told, host } = await setUp()
    const { watch, leave } = joined(ports)
    const events = personEvents(state())
    host.events.reach = false
    const form = host.ask("ses_child")
    const twice = async (event: object) => {
      await events.handle!(watch, event as never)
      await events.handle!(watch, event as never)
    }

    expect(events.types).toEqual(["permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled", "session.tool.failed"])
    await twice({ id: "evt_1", type: "form.created", data: { form: host.forms.get(form)!.info } })
    expect(notices(told, "asks").map((item) => item.metadata.request)).toEqual(["question_1"])
    expect(hub.forms.told.size).toBe(0)

    host.cancelled(form)
    await twice({ id: "evt_2", type: "form.cancelled", data: { id: form, sessionID: "ses_child" } })
    await twice({ id: "evt_3", type: "session.tool.failed", data: { sessionID: "ses_child", assistantMessageID: "msg", id: "call_1", error: STOPPED, executed: false } })
    expect(notices(told, "stopped")).toHaveLength(1)

    const next = host.ask("ses_child")
    await twice({ id: "evt_4", type: "form.created", data: { form: host.forms.get(next)!.info } })
    await host.answer(next, { q0: "Hey" })
    await twice({ id: "evt_5", type: "form.replied", data: { id: next, sessionID: "ses_child", answer: { q0: "Hey" } } })
    expect(notices(told, "answered").map((item) => item.metadata.request)).toEqual(["question_2"])
    expect(await events.handle!(watch, { type: "session.created" } as never)).toBeUndefined()
    leave()
  })

  test("a subscription starting relays the questions that wait, and a failure doing so is logged", async () => {
    const { ports, told, logged, host } = await setUp()
    const { watch, leave } = joined(ports)
    const events = personEvents(state())
    host.events.reach = false
    host.ask("ses_child")

    await events.subscribed!(watch)
    expect(notices(told, "asks")).toHaveLength(1)

    ;(ports.storage as any).scan = async () => {
      throw new Error("disk gone")
    }
    await events.subscribed!(watch)
    expect(logged).toContain("courier watch: could not relay open questions: Error: disk gone")
    leave()
  })

  test("events reaching a copy with no instance loaded are left alone", async () => {
    const { ports, told, host } = await setUp()
    const events = personEvents(state())
    host.events.reach = false
    const form = host.ask("ses_child")
    const watch = { storage: ports.storage, session: ports.session, permissions: () => [], now: ports.now, log: ports.log } as never

    await events.handle!(watch, { id: "evt_1", type: "form.created", data: { form: host.forms.get(form)!.info } } as never)
    await events.handle!(watch, { id: "evt_2", type: "form.cancelled", data: { id: form, sessionID: "ses_child" } } as never)
    await events.handle!(watch, { id: "evt_3", type: "session.tool.failed", data: { sessionID: "ses_child", id: "call_1", error: STOPPED } } as never)
    await events.subscribed!(watch)

    expect(told).toEqual([])
  })

  test("the events of a member's subscription are handled with that member's question ports, else with any loaded instance's", async () => {
    const { ports } = await setUp()
    expect(portsThrough({})).toBeUndefined()
    const leaveRelay = joinRelay(ports)
    expect(portsThrough({})).toBe(ports)
    leaveRelay()
    const { watch, leave } = joined(ports)
    expect(portsThrough(watch)).toBe(ports)
    leave()
  })
})

describe("the line a question shows in the top session", () => {
  const line = async (title: string) => {
    const { ports, told } = await setUp()
    await tell(ports, { requestID: "question_1", sessionID: "ses_child", top: "ses_parent", title, questions: greeting, askedAt: 1 }, "text", { asks: "question" })
    return told[0].description
  }

  test("says when the question is settled", async () => {
    const { ports, told } = await setUp()
    await tell(ports, { requestID: "question_1", sessionID: "ses_child", top: "ses_parent", title: "Fix the bug", questions: greeting, askedAt: 1 }, "text", { answered: "elsewhere" }, { settled: true })
    expect(told[0].description).toBe("Fix the bug no longer asks a question")
    expect(told[0]).toMatchObject({ delivery: "steer", resume: false, metadata: { resume: false } })
  })

  test("names the session by its title, and by its id where there is none", async () => {
    expect(await line("Fix the bug")).toBe("Fix the bug asks a question")
    expect(await line("  Fix\n the   bug ")).toBe("Fix the bug asks a question")
    expect(await line("")).toBe("ses_child asks a question")
  })
})
