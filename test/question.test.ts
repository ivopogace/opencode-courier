import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  answerForPerson,
  answerQuestion,
  joinRelay,
  formShown,
  locationClosing,
  eventsFollowed,
  eventsLeft,
  MAX_STORED,
  noticeCutOff,
  pendingQuestions,
  relayQuestions,
  type Asked,
  type QuestionPorts,
  type QuestionTiming,
} from "../src/person/question/index.js"
import { hub, openInProcess, type Member } from "../src/platform/hub.js"
import { resetHub } from "./fixtures/reset.js"
import { anyLoaded, shared as relayState } from "../src/person/question/shared.js"
import { background, run, stopRelay, useClock } from "../src/person/question/runtime.js"
import { answeredText, questionNotice, questionSettledNotice as settledNotice, UNATTENDED_QUESTION } from "../src/person/text.js"
import { closeUnattended, tell } from "../src/person/question/answer.js"
import { createPresence, terminalSeen, UNATTENDED_MS } from "../src/person/presence.js"
import { RETENTION_MS } from "../src/tree/roster.js"
import { childStore } from "../src/tree/store.js"

const { join } = openInProcess([])

let showForms = true
const formShownOff = () => {
  showForms = false
  return { restore: () => void (showForms = true) }
}
afterEach(async () => {
  await stopRelay()
  resetHub()
  showForms = true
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

function questionTool() {
  const forms = new Map<string, { sessionID: string; answer: (answers: string[][]) => void; dismiss: () => void; fail: (message: string) => void }>()
  const cancelled: string[] = []
  const refused = new Set<string>()
  const execute = (input: any, context: any) =>
    Effect.gen(function* () {
      if (refused.has(context.sessionID)) return yield* Effect.fail({ _tag: "Tool.Error", message: "Permission denied: question" })
      const state = yield* Effect.callback<{ answers: string[][] } | { dismissed: true }>((resume) => {
        forms.set(context.id, {
          sessionID: context.sessionID,
          answer: (answers) => resume(Effect.succeed({ answers })),
          dismiss: () => resume(Effect.succeed({ dismissed: true as const })),
          fail: (message) => {
            forms.delete(context.id)
            resume(Effect.die(new Error(message)))
          },
        })
        if (showForms) formShown({ data: { form: { sessionID: context.sessionID, metadata: { kind: "question", tool: { messageID: "msg", id: context.id } } } } })
      })
      forms.delete(context.id)
      if ("dismissed" in state)
        return yield* Effect.die(Object.assign(new Error("The user dismissed this question"), { _tag: "QuestionTool.CancelledError" }))
      return { output: { answers: state.answers }, content: answeredText(input.questions, state.answers), metadata: { answers: state.answers } }
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (forms.delete(context.id)) cancelled.push(context.id)
        }),
      ),
    )
  return { execute, forms, cancelled, refused }
}

let calls = 0
async function setUp(timings: Partial<QuestionTiming> = {}) {
  const clock = Effect.runSync(Effect.scoped(TestClock.make()))
  await Effect.runPromise(clock.setTime(1_000_000))
  useClock(clock)
  const timing: QuestionTiming = { closingGraceMs: 30_000, passingWaitMs: 30_000, relayWaitMs: 30_000, dismissalGraceMs: 0, ...timings }
  const store = new Map<string, unknown>()
  const told: any[] = []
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
  const ports: QuestionPorts = {
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    } as unknown as QuestionPorts["storage"],
    session: { synthetic: async (input: any) => (told.push(input), { id: `msg_${told.length}` }) } as unknown as QuestionPorts["session"],
    directory: "/repo",
    now: () => clock.currentTimeMillisUnsafe(),
    timing,
    newID: () => `question_${++ids}`,
    presence,
    log: () => undefined,
  }
  await childStore(ports.storage).record({ sessionID: "ses_child", parentID: "ses_parent", title: "Fix the bug", directory: "/repo", isolated: false, createdAt: 1 })
  const tool = questionTool()
  const wrapped: { execute: any } = { execute: tool.execute }
  const host = {
    location: { directory: "/repo" },
    tool: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback({ update: (id: string, update: (tool: any) => void) => id === "question" && update(wrapped) })
          return { dispose: Effect.void }
        }),
    },
  }
  let loaded = true
  await Effect.runPromise(relayQuestions(host as any, () => (loaded ? ports : undefined)) as any)
  const ask = (sessionID: string, questions: unknown = greeting) =>
    Effect.runFork(
      wrapped.execute({ questions }, { sessionID, agent: "build", messageID: "msg", id: `call_${++calls}`, progress: () => Effect.void }),
    ) as Fiber.Fiber<any, any>
  const shutDown = (directory?: string) => locationClosing(clock.currentTimeMillisUnsafe(), directory)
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
  return { ports, advance, store, told, tool, ask, shutDown, presence, watched: () => timers.length, unload: () => void (loaded = false) }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const exitOf = (fiber: Fiber.Fiber<any, any>) => Effect.runPromise(Fiber.await(fiber))
const formOf = (tool: ReturnType<typeof questionTool>, sessionID: string) => [...tool.forms.values()].find((form) => form.sessionID === sessionID)!
const notices = (told: any[], attribute: string) => told.filter((item) => item.text.includes(` ${attribute}=`))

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

describe("the question tool of a spawned session", () => {
  test("a session not started with courier_spawn asks as before, and nobody is told", async () => {
    const { tool, told, ask } = await setUp()

    const fiber = ask("ses_other")
    await settle()
    formOf(tool, "ses_other").answer([["Hi"]])

    const exit = await exitOf(fiber)
    expect(Exit.isSuccess(exit) && exit.value.content).toContain('"Which greeting?"="Hi"')
    expect(told).toEqual([])
  })

  test("a call refused before its form is shown is not relayed", async () => {
    const { tool, told, ask } = await setUp()
    tool.refused.add("ses_child")

    const exit = await exitOf(ask("ses_child"))
    await settle()

    expect(Exit.isFailure(exit)).toBe(true)
    expect(told).toEqual([])
  })

  test("the parent is told, and its courier_answer ends the child's call and withdraws the child's form", async () => {
    const { ports, store, told, tool, ask } = await setUp()

    const fiber = ask("ses_child")
    await settle()
    expect(told).toHaveLength(1)
    expect(told[0].sessionID).toBe("ses_parent")
    expect(told[0].delivery).toBe("steer")
    expect(told[0].resume).toBe(false)
    expect(told[0].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", asks: "question", request: "question_1", resume: false })
    expect(told[0].description).toBe("Fix the bug asks a question")
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_1">')
    expect(store.get("question/question_1")).toMatchObject({ sessionID: "ses_child", top: "ses_parent", questions: greeting })
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])

    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    expect(answered).toEqual({ sessionID: "ses_child", requestID: "question_1", answered: true, by: "result", answers: [["Hi"]] })
    const exit = await exitOf(fiber)
    expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
      output: { answers: [["Hi"]] },
      content: 'User has answered your questions: "Which greeting?"="Hi". You can now continue with the user\'s answers in mind.',
    })
    expect(tool.cancelled).toHaveLength(1)
    await settle()
    expect(store.has("question/question_1")).toBe(false)
    expect(told).toHaveLength(1)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect((await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })).answered).toBe(false)
  })

  test("courier_answer checks the caller and the answers", async () => {
    const { ports, ask } = await setUp()
    ask("ses_child", [...greeting, ...toppings])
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

  test("the top session's own question tool call is its own: asking what a child asks links nothing and passes nothing on", async () => {
    const { told, tool, ask } = await setUp()
    const child = ask("ses_child")
    await settle()

    const parent = ask("ses_parent")
    await settle()
    formOf(tool, "ses_parent").answer([["Hi"]])

    const parentExit = await exitOf(parent)
    expect(Exit.isSuccess(parentExit) && parentExit.value).toEqual({
      output: { answers: [["Hi"]] },
      content: answeredText(greeting, [["Hi"]]),
      metadata: { answers: [["Hi"]] },
    })
    expect(formOf(tool, "ses_child")).toBeDefined()
    expect(tool.cancelled).toEqual([])
    expect(told).toHaveLength(1)
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("answered in the child's own session: the parent is told it is settled, without a wake", async () => {
    const { told, tool, ask, store } = await setUp()
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").answer([["Hey"]])
    await exitOf(child)
    await settle()

    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('<courier from="ses_child" answered="elsewhere" request="question_1">')
    expect(settled[0]).toMatchObject({ sessionID: "ses_parent", delivery: "steer", resume: false, description: "Fix the bug no longer asks a question" })
    expect(settled[0].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", answered: "elsewhere", request: "question_1", resume: false })
    expect(store.has("question/question_1")).toBe(false)
  })

  test("dismissed in the child's own session: the child's turn ends as OpenCode's does, and the parent is told and woken", async () => {
    const { told, tool, ask } = await setUp()
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").dismiss()
    const exit = await exitOf(child)
    await settle()

    expect(Exit.isFailure(exit)).toBe(true)
    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(notices(told, "answered")[0]).toMatchObject({ delivery: "steer", metadata: { answered: "dismissed" } })
    expect(notices(told, "answered")[0]).not.toHaveProperty("resume")
    expect(notices(told, "answered")[0]!.metadata).not.toHaveProperty("resume")
  })

  test("a child's question call that fails: the parent is told, and woken, since the child's turn ended", async () => {
    const { told, tool, ask, store, presence } = await setUp()
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").fail("form lost")

    expect(Exit.isFailure(await exitOf(child))).toBe(true)
    await settle()
    const settled = notices(told, "answered")
    expect(settled).toHaveLength(1)
    expect(settled[0].text).toContain('answered="failed" request="question_1"')
    expect(settled[0].text).toContain("was ended without an answer: its question call failed (Error: form lost)")
    expect(settled[0]).toMatchObject({ delivery: "steer", metadata: { answered: "failed" } })
    expect(settled[0]).not.toHaveProperty("resume")
    expect(store.has("question/question_1")).toBe(false)
    expect(presence.watches.size).toBe(0)
  })

  test("a child stopped while the parent cannot be told: that is logged", async () => {
    const { ports, told, ask } = await setUp()
    const logged: string[] = []
    ;(ports as any).log = (message: string) => logged.push(message)
    const child = ask("ses_child")
    await settle()
    let attempts = 0
    ;(ports.session as any).synthetic = async () => {
      attempts++
      throw new Error("server busy")
    }

    await Effect.runPromise(Fiber.interrupt(child))
    await settle()

    expect(attempts).toBe(1)
    expect(told).toHaveLength(1)
    expect(logged).toEqual(["courier question: could not settle question_1: Error: server busy"])
  })

  test("a child whose turn is stopped while it asks: the question stays, the parent is told, and the answer goes as a message", async () => {
    const { ports, store, told, tool, ask } = await setUp()
    const child = ask("ses_child")
    await settle()

    await Effect.runPromise(Fiber.interrupt(child))
    await settle()

    expect(tool.cancelled).toHaveLength(1)
    expect(store.has("question/question_1")).toBe(true)
    const stopped = notices(told, "stopped")
    expect(stopped).toHaveLength(1)
    expect(stopped[0].text).toContain('<courier from="ses_child" asks="question" request="question_1" stopped="true">')
    expect(stopped[0]).toMatchObject({ sessionID: "ses_parent", delivery: "steer", resume: false, metadata: { stopped: "true", resume: false } })
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])

    await noticeCutOff(ports)
    expect(told).toHaveLength(2)

    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    expect(answered).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1)).toMatchObject({ sessionID: "ses_child", delivery: "steer" })
    expect(told.at(-1).resume).toBeUndefined()
    expect(told.at(-1).metadata).toEqual({ source: "courier", from: "ses_parent", answers: "question_1" })
    expect(told.at(-1).text).toContain('<courier from="ses_parent" answers="question_1">\nYour question question_1 was cut off before it was answered')
    expect(told.at(-1).text).toContain('"Which greeting?"="Hi"')
    expect(store.has("question/question_1")).toBe(false)
  })

  test("a location closing withdraws the form as if dismissed: the question is kept, and the next load tells the parent", async () => {
    const { ports, store, told, tool, ask, unload } = await setUp()
    const child = ask("ses_child")
    await settle()

    unload()
    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await settle()

    expect(told).toHaveLength(1)
    expect(store.has("question/question_1")).toBe(true)
    await noticeCutOff(ports)
    expect(told.at(-1).text).toContain('asks="question" request="question_1" restarted="true"')
    expect(told.at(-1)).toMatchObject({ delivery: "steer", resume: false, metadata: { restarted: "true", resume: false } })
  })

  test("a location closing withdraws the form first and reports its shutdown right after: the question is kept, and the next load tells the parent", async () => {
    const { advance, ports, store, told, tool, ask, unload, shutDown } = await setUp({ dismissalGraceMs: 200 })
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").dismiss()
    await settle()
    shutDown("/repo")
    unload()
    expect(Exit.isFailure(await exitOf(child))).toBe(true)
    await settle()
    expect(relayState.closingWaiters.size).toBe(0)
    await advance(30_000)

    expect(told).toHaveLength(1)
    expect(store.has("question/question_1")).toBe(true)
    await noticeCutOff(ports)
    expect(told.at(-1).text).toContain('asks="question" request="question_1" restarted="true"')
  })

  test("a location's shutdown reported within the grace, before or after the dismissal, makes it a cut-off; another location's does not", async () => {
    const { advance, store, told, tool, ask, shutDown } = await setUp({ dismissalGraceMs: 100 })
    const first = ask("ses_child")
    await settle()
    shutDown("/repo")
    formOf(tool, "ses_child").dismiss()
    await exitOf(first)
    await settle()
    expect(notices(told, "answered")).toEqual([])
    expect(store.has("question/question_1")).toBe(true)

    resetHub()
    const second = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(second)
    await settle()
    shutDown("/elsewhere")
    await advance(150)
    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_2"')
    expect(store.has("question/question_2")).toBe(false)

    const third = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(third)
    await settle()
    shutDown("/repo")
    await advance(150)
    expect(notices(told, "answered")).toHaveLength(1)
    expect(store.has("question/question_3")).toBe(true)
  })

  test("a dismissal that no shutdown follows within the grace is the person's", async () => {
    const { advance, told, tool, ask, store } = await setUp({ dismissalGraceMs: 50 })
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await settle()
    expect(notices(told, "answered")).toEqual([])
    expect(relayState.closingWaiters.size).toBe(1)
    await advance(49)
    expect(notices(told, "answered")).toEqual([])
    await advance(1)

    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(store.has("question/question_1")).toBe(false)
    expect(relayState.closingWaiters.size).toBe(0)
  })

  test("a shutdown is judged by the clock in the relay's ports: one reported longer than the grace before a dismissal does not count, one within it does", async () => {
    const { advance, store, told, tool, ask, shutDown } = await setUp({ dismissalGraceMs: 50 })
    shutDown("/repo")
    await advance(51)
    const first = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(first)
    await advance(80)
    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(store.has("question/question_1")).toBe(false)

    shutDown("/repo")
    await advance(50)
    const second = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(second)
    await advance(80)
    expect(notices(told, "answered")).toHaveLength(1)
    expect(store.has("question/question_2")).toBe(true)
  })

  test("a shutdown reported without a location counts for every location", async () => {
    const { advance, store, told, tool, ask, shutDown } = await setUp({ dismissalGraceMs: 100 })
    const child = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await settle()
    shutDown()
    await advance(150)

    expect(notices(told, "answered")).toEqual([])
    expect(store.has("question/question_1")).toBe(true)
  })

  test("the location a dismissal is judged by is the one the call runs in, not the one recorded for the session", async () => {
    const { advance, ports, store, told, tool, ask, shutDown } = await setUp({ dismissalGraceMs: 100 })
    await childStore(ports.storage).record({ sessionID: "ses_child", parentID: "ses_parent", title: "Fix the bug", directory: "/worktree", isolated: true, createdAt: 1 })
    const first = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(first)
    await settle()
    shutDown("/worktree")
    await advance(150)
    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(store.has("question/question_1")).toBe(false)

    const second = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(second)
    await settle()
    shutDown("/repo")
    await advance(150)
    expect(notices(told, "answered")).toHaveLength(1)
    expect(store.has("question/question_2")).toBe(true)
  })

  test("an unload after the grace, while the notice to the top session hangs, still makes the dismissal a cut-off", async () => {
    const { advance, ports, store, told, tool, ask, unload } = await setUp({ dismissalGraceMs: 30, relayWaitMs: 200 })
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = () => new Promise(() => undefined)
    const child = ask("ses_child")
    await settle()
    expect(store.has("question/question_1")).toBe(true)

    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await advance(60)
    unload()
    await advance(250)

    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(true)
    ;(ports.session as any).synthetic = synthetic
  })

  test("a location loading again within the grace forgets its shutdown: a dismissal there is the person's", async () => {
    const { advance, ports, store, told, tool, ask, shutDown } = await setUp({ dismissalGraceMs: 100 })
    shutDown("/repo")
    const leave = joinRelay(ports)
    const child = ask("ses_child")
    await settle()
    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await advance(150)

    expect(notices(told, "answered")[0].text).toContain('answered="dismissed" request="question_1"')
    expect(store.has("question/question_1")).toBe(false)
    leave()
  })

  test("a location closing while OpenCode keeps running: an instance still loaded tells the parent a little later", async () => {
    const { advance, ports, told, tool, ask, unload } = await setUp({ closingGraceMs: 30 })
    const elsewhere: any[] = []
    const leave = joinRelay({ ...ports, session: { synthetic: async (input: any) => (elsewhere.push(input), { id: "msg" }) } as any })
    const child = ask("ses_child")
    await settle()

    unload()
    formOf(tool, "ses_child").dismiss()
    await exitOf(child)
    await advance(80)

    expect(told).toHaveLength(1)
    expect(elsewhere).toHaveLength(1)
    expect(elsewhere[0]).toMatchObject({ sessionID: "ses_parent" })
    expect(elsewhere[0].text).toContain('request="question_1" restarted="true"')
    leave()
  })

  test("the top session's answer that arrives as the child's turn is stopped still reaches it", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()

    const stopping = Effect.runPromise(Fiber.interrupt(child))
    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    await stopping
    const exit = await exitOf(child)
    await settle()

    expect(answered).toMatchObject({ answered: true })
    if (answered.answered && answered.by === "result") expect(Exit.isSuccess(exit) && exit.value.output).toEqual({ answers: [["Hi"]] })
    else {
      expect(Exit.isFailure(exit)).toBe(true)
      expect(told.filter((item) => item.sessionID === "ses_child").map((item) => item.text)).toEqual([
        expect.stringContaining('"Which greeting?"="Hi"'),
      ])
    }
  })

  test("on load, a cut-off question this process knows is dropped once its child is off the roster", async () => {
    const { ports, store, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    store.delete("roster/ses_parent/ses_child")

    await noticeCutOff(ports)

    expect(store.has("question/question_1")).toBe(false)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect(told).toHaveLength(2)
  })

  test("an answer sent whose stored question could not be dropped is not sent again", async () => {
    const { ports, store, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    ;(ports.storage as any).remove = async () => {
      throw new Error("disk full")
    }
    const input = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }

    expect(await answerQuestion(ports, "ses_parent", input)).toMatchObject({ answered: true, by: "message" })
    expect(store.has("question/question_1")).toBe(true)
    expect(await answerQuestion(ports, "ses_parent", input)).toMatchObject({ answered: false })
    expect(told.filter((item) => item.sessionID === "ses_child")).toHaveLength(1)
  })

  test("answered in the child's session while the parent is being told: the notices keep their order and nothing is left stored", async () => {
    const { ports, store, told, tool, ask } = await setUp()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async (input: any) => {
      if (input.text.includes(' asks="question"')) await held
      return synthetic(input)
    }
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").answer([["Hi"]])
    await settle()
    expect(told).toEqual([])
    release()
    await exitOf(child)
    await settle()

    expect(told.map((item) => (item.text.includes(' asks="question"') ? "asks" : "answered"))).toEqual(["asks", "answered"])
    expect(store.has("question/question_1")).toBe(false)
  })

  test("a cut-off question answered twice at once is passed on once", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const input = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }

    const both = await Promise.all([answerQuestion(ports, "ses_parent", input), answerQuestion(ports, "ses_parent", input)])

    expect(both.map((result) => result.answered).sort()).toEqual([false, true])
    expect(told.filter((item) => item.sessionID === "ses_child")).toHaveLength(1)
  })

  test("a second answer to a cut-off question waits for the first, and goes on when the first could not be sent", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const synthetic = ports.session.synthetic
    let fail!: () => void
    ;(ports.session as any).synthetic = (input: any) =>
      new Promise((_, reject) => (fail = () => reject(new Error("server busy")))).finally(() => ((ports.session as any).synthetic = synthetic)) as any
    const input = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }

    const first = answerQuestion(ports, "ses_parent", input)
    await settle()
    const second = answerQuestion(ports, "ses_parent", { ...input, answers: ["Hey"] })
    await settle()
    fail()

    await expect(first).rejects.toThrow("server busy")
    expect(await second).toMatchObject({ answered: true, by: "message" })
    expect(told.filter((item) => item.sessionID === "ses_child").map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hey"')])
  })

  test("an answer waits for one that another copy of the plugin passes on, and is not passed on again when that one went through", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    let passed!: () => void
    relayState.passing.set("question_1", new Promise<void>((resolve) => (passed = resolve)))
    let answered: unknown
    void answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
      .then((result) => (answered = result))
      .catch((error) => (answered = error))
    await settle()
    expect(answered).toBeUndefined()

    relayState.answered.add("question_1")
    relayState.passing.delete("question_1")
    passed()
    await settle()

    expect(answered).toMatchObject({ answered: false })
    expect(told.filter((item) => item.sessionID === "ses_child")).toEqual([])
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("an answer gives up after the wait behind one that another copy passes on and that hangs", async () => {
    const { ports, ask, advance } = await setUp({ passingWaitMs: 30 })
    const child = ask("ses_child")
    await settle()
    relayState.passing.set("question_1", new Promise(() => undefined))
    let failed: unknown
    void answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }).catch((error) => (failed = error))
    await advance(29)
    expect(failed).toBeUndefined()

    await advance(1)
    expect(String(failed)).toBe("Error: another answer to question_1 is still being passed on; try again in a while.")
    relayState.passing.delete("question_1")
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("an answer does not wait for ever behind one that hangs", async () => {
    const { ports, told, ask, advance } = await setUp({ passingWaitMs: 30 })
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = () => {
      ;(ports.session as any).synthetic = synthetic
      return new Promise(() => undefined)
    }
    const input = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }

    void answerQuestion(ports, "ses_parent", input).catch(() => undefined)
    await advance(5)
    const second = answerQuestion(ports, "ses_parent", { ...input, answers: ["Hey"] })
    await advance(25)
    expect(await second).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1).text).toContain('"Which greeting?"="Hey"')
  })

  test("a question whose parent could not be told is still listed, and an answer still reaches it", async () => {
    const { ports, store, told, ask } = await setUp()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => {
      throw new Error("server busy")
    }
    const child = ask("ses_child")
    await settle()
    ;(ports.session as any).synthetic = synthetic

    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting }])
    expect(await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })).toMatchObject({
      answered: true,
      by: "result",
    })
    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.output).toEqual({ answers: [["Hi"]] })
  })

  test("on load, a stored question whose answer already went out in this process is dropped, not told about", async () => {
    const { ports, store, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const remove = ports.storage.remove
    ;(ports.storage as any).remove = async () => {
      throw new Error("disk full")
    }
    const set = ports.storage.set
    ;(ports.storage as any).set = async () => {
      throw new Error("disk full")
    }
    await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    ;(ports.storage as any).remove = remove
    ;(ports.storage as any).set = set
    const before = told.length

    await noticeCutOff(ports)

    expect(store.has("question/question_1")).toBe(false)
    expect(told).toHaveLength(before)
  })

  test("a call whose form.created was missed while no event stream was up is relayed once one is back", async () => {
    const { told, ask } = await setUp()
    expect(eventsFollowed()).toBe(false)
    const other = eventsFollowed()
    eventsLeft()
    formShownOff()
    const child = ask("ses_child")
    await settle()
    expect(eventsFollowed()).toBe(false)
    eventsLeft()
    eventsLeft()
    expect(told).toEqual([])

    expect(eventsFollowed()).toBe(true)
    await settle()

    expect(other).toBe(false)
    expect(told[0].text).toContain('asks="question"')
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("an answer to a cut-off question that could not be sent can be passed on again", async () => {
    const { ports, store, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => {
      throw new Error("server busy")
    }
    const input = { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] }

    await expect(answerQuestion(ports, "ses_parent", input)).rejects.toThrow("server busy")
    expect(store.has("question/question_1")).toBe(true)
    ;(ports.session as any).synthetic = synthetic
    expect(await answerQuestion(ports, "ses_parent", input)).toMatchObject({ answered: true, by: "message" })
    expect(told.at(-1).sessionID).toBe("ses_child")
  })

  test("the top session's answer reaches the call while the notice to the parent hangs, and the record goes once that gives way", async () => {
    const { advance, ports, store, tool, ask } = await setUp({ relayWaitMs: 30 })
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = () => new Promise(() => undefined)
    const child = ask("ses_child")
    await settle()
    expect(store.has("question/question_1")).toBe(true)

    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })

    expect(answered).toMatchObject({ answered: true, by: "result" })
    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.output).toEqual({ answers: [["Hi"]] })
    expect(tool.cancelled).toHaveLength(1)
    await advance(60)
    expect(store.has("question/question_1")).toBe(false)
    ;(ports.session as any).synthetic = synthetic
  })

  test("a question whose record could not be stored is answered all the same after its call was cut off", async () => {
    const { ports, store, told, ask } = await setUp()
    const set = ports.storage.set
    ;(ports.storage as any).set = async (key: string, value: unknown) => {
      if (key.startsWith("question/")) throw new Error("disk full")
      return set.call(ports.storage, key, value as never)
    }
    const child = ask("ses_child")
    await settle()
    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(false)

    await Effect.runPromise(Fiber.interrupt(child))
    await settle()

    expect(notices(told, "stopped")).toHaveLength(1)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    expect(answered).toMatchObject({ answered: true, by: "message" })
    expect(told.filter((item) => item.sessionID === "ses_child").map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hi"')])
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
  })

  test("a question the parent could not be told about is not reported settled to it", async () => {
    const { ports, store, told, tool, ask } = await setUp()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => {
      throw new Error("server busy")
    }
    const child = ask("ses_child")
    await settle()
    ;(ports.session as any).synthetic = synthetic

    formOf(tool, "ses_child").answer([["Hey"]])
    await exitOf(child)
    await settle()

    expect(told).toEqual([])
    expect(store.has("question/question_1")).toBe(false)
  })

  test("a question whose answer is being passed on is not listed", async () => {
    const { ports, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    const synthetic = ports.session.synthetic
    let release!: () => void
    ;(ports.session as any).synthetic = () => new Promise<void>((resolve) => (release = resolve)).then(() => ({ id: "msg" }))

    const answering = answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })
    await settle()

    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    release()
    expect(await answering).toMatchObject({ answered: true, by: "message" })
    ;(ports.session as any).synthetic = synthetic
  })

  test("a cut-off notice that could not be sent is sent on the next load", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => {
      throw new Error("server busy")
    }
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    ;(ports.session as any).synthetic = synthetic
    expect(notices(told, "stopped")).toHaveLength(0)

    await noticeCutOff(ports)

    expect(notices(told, "restarted")).toHaveLength(1)
  })

  test("an answer arriving as the child answers in its own session is not sent on while the record is being dropped", async () => {
    const { ports, store, told, tool, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    const remove = ports.storage.remove
    ;(ports.storage as any).remove = (key: string) =>
      new Promise((resolve) => setTimeout(resolve, 30)).then(() => remove.call(ports.storage, key))
    formOf(tool, "ses_child").answer([["Hey"]])
    await exitOf(child)

    const answered = await answerQuestion(ports, "ses_parent", { sessionID: "ses_child", requestID: "question_1", answers: ["Hi"] })

    expect(answered).toMatchObject({ answered: false })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(store.has("question/question_1")).toBe(false)
    expect(told.filter((item) => item.sessionID === "ses_child")).toEqual([])
  })

  test("a question of a child's child goes to the session at the top, which alone answers it", async () => {
    const { ports, told, ask } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_grandchild", parentID: "ses_child", title: "Sub task", directory: "/repo", isolated: false, createdAt: 2 })
    const grandchild = ask("ses_grandchild")
    await settle()

    expect(told[0].sessionID).toBe("ses_parent")
    expect(told[0].text).toContain('"Sub task", which ses_child started with courier_spawn, a session started from yours')
    await expect(
      answerQuestion(ports, "ses_child", { sessionID: "ses_grandchild", requestID: "question_1", answers: ["Hi"] }),
    ).rejects.toThrow("ses_grandchild's questions go to ses_parent")
    const middle = ask("ses_child")
    await settle()
    expect(told.filter((item) => item.text.includes(' asks="question"')).map((item) => item.sessionID)).toEqual(["ses_parent", "ses_parent"])

    expect(await answerQuestion(ports, "ses_parent", { sessionID: "ses_grandchild", requestID: "question_1", answers: ["Hey"] })).toMatchObject({ answered: true, by: "result" })
    const grandchildExit = await exitOf(grandchild)
    expect(Exit.isSuccess(grandchildExit) && grandchildExit.value.output).toEqual({ answers: [["Hey"]] })
    await Effect.runPromise(Fiber.interrupt(middle))
  })
})

describe("the question of a roster entry with native: true, as 1.1.0 wrote it", () => {
  const stored = (ports: QuestionPorts, sessionID = "ses_child", parentID = "ses_parent") =>
    childStore(ports.storage).record({ sessionID, parentID, title: "Fix the bug", directory: "/repo", isolated: false, createdAt: 1, native: true })

  test("is relayed like any child's: the top is told the person answers it, and their answer reaches the child's call", async () => {
    const { ports, store, told, ask } = await setUp()
    await stored(ports)
    const child = ask("ses_child")
    await settle()

    expect(told).toHaveLength(1)
    expect(told[0].text).toContain('<courier from="ses_child" asks="question" request="question_1">')
    expect(told[0].text).toContain("The person answers it themselves, in their terminal, where the question opens by itself")
    expect(store.get("question/question_1")).not.toHaveProperty("native")

    expect(await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).toMatchObject({ answered: true, by: "result" })
    const childExit = await exitOf(child)
    expect(Exit.isSuccess(childExit) && childExit.value.output).toEqual({ answers: [["Hi"]] })
    await settle()
    expect(store.has("question/question_1")).toBe(false)
  })

  test("answered in its own session, the parent is told it was answered there", async () => {
    const { ports, told, tool, ask } = await setUp()
    await stored(ports)
    const child = ask("ses_child")
    await settle()

    formOf(tool, "ses_child").answer([["Hey"]])
    const childExit = await exitOf(child)
    expect(Exit.isSuccess(childExit) && childExit.value.output).toEqual({ answers: [["Hey"]] })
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

describe("a question answered by the person in the TUI's asks inbox", () => {
  const input = { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] }

  test("ends the child's call, and the parent, told about it, is told once that it is settled", async () => {
    const { ports, told, tool, ask, store } = await setUp()
    const child = ask("ses_child")
    await settle()

    expect(await answerForPerson(ports, input)).toEqual({ ...input, answered: true, by: "result" })

    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.output).toEqual({ answers: [["Hi"]] })
    expect(tool.cancelled).toHaveLength(1)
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
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    expect(notices(told, "stopped")).toHaveLength(1)

    expect(await answerForPerson(ports, input)).toEqual({ ...input, answered: true, by: "message" })
    await settle()

    expect(told.filter((item) => item.sessionID === "ses_child").map((item) => item.text)).toEqual([expect.stringContaining('"Which greeting?"="Hi"')])
    expect(notices(told, "answered")).toHaveLength(1)
    expect(notices(told, "answered")[0].resume).toBe(false)
  })

  test("a parent never told about the question is not told it is settled", async () => {
    const { ports, told, ask } = await setUp()
    const synthetic = ports.session.synthetic
    let failing = true
    ;(ports.session as { synthetic: unknown }).synthetic = async (input: any) => {
      if (!failing) return synthetic(input)
      failing = false
      throw new Error("closed")
    }
    ask("ses_child")
    await settle()

    expect((await answerForPerson(ports, input)).answered).toBe(true)
    await settle()
    expect(told).toEqual([])
  })

  test("a question that no longer waits, or another session's, is not answered, and answers that do not fit are refused", async () => {
    const { ports, told, ask } = await setUp()
    expect(await answerForPerson(ports, input)).toEqual({ sessionID: "ses_child", requestID: "question_1", answered: false })
    ask("ses_child")
    await settle()

    expect((await answerForPerson(ports, { ...input, sessionID: "ses_other" })).answered).toBe(false)
    await expect(answerForPerson(ports, { ...input, answers: [["Hi", "Hey"]] })).rejects.toThrow('question 1 ("Greeting") takes one answer, not 2.')
    expect(told).toHaveLength(1)
  })
})

describe("a question nobody answers", () => {
  test("is closed after a minute with no terminal seen on its tree: the child's call returns without answers, and the parent is told once, without a wake", async () => {
    const { advance, ports, store, told, tool, ask, presence, watched } = await setUp()
    const child = ask("ses_child", [...greeting, ...toppings])
    await settle()
    expect(watched()).toBe(1)

    await advance(UNATTENDED_MS - 1)
    expect(tool.forms.size).toBe(1)
    await advance(1)

    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value).toEqual({
      output: { answers: [[], []] },
      content: UNATTENDED_QUESTION,
      metadata: { answers: [[], []], relayed: "question_1", unattended: true },
    })
    expect(UNATTENDED_QUESTION).toBe(
      "Courier closed this question without an answer: nobody answered it, and no terminal had a session of this tree open for a minute. Carry on without the answers, or report back with courier_send to the session that started you why you cannot.",
    )
    expect(tool.cancelled).toHaveLength(1)
    await settle()
    expect(told.map((item) => item.sessionID)).toEqual(["ses_parent", "ses_parent"])
    expect(told[1]).toMatchObject({ delivery: "steer", resume: false, description: "Fix the bug no longer asks a question" })
    expect(told[1].metadata).toEqual({ source: "courier", from: "ses_child", requestID: "question_1", answered: "unattended", request: "question_1", resume: false })
    expect(told[1].text).toStartWith('<courier from="ses_child" answered="unattended" request="question_1">')
    expect(told[1].text).toContain("was closed by courier without an answer: nobody answered it, and no terminal had a session of this tree open for a minute")
    expect(store.has("question/question_1")).toBe(false)
    expect(relayState.questions.size).toBe(0)
    expect(presence.watches.size).toBe(0)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([])
    expect((await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"], []] })).answered).toBe(false)
    await advance(10 * UNATTENDED_MS)
    expect(told).toHaveLength(2)
  })

  test("waits as long as a terminal is seen on its tree, and is closed a minute after the last time one was", async () => {
    const { advance, ports, told, tool, ask, presence } = await setUp()
    const child = ask("ses_child")
    await settle()

    for (let seen = 0; seen < 12; seen++) {
      await advance(15_000)
      terminalSeen(presence, "ses_parent", ports.now())
    }
    expect(tool.forms.size).toBe(1)
    expect(notices(told, "answered")).toEqual([])
    terminalSeen(presence, "ses_elsewhere", ports.now() + 30_000)

    await advance(UNATTENDED_MS - 1)
    expect(tool.forms.size).toBe(1)
    await advance(1)

    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.content).toBe(UNATTENDED_QUESTION)
    await settle()
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["unattended"])
  })

  test("a question of a child's child is kept by a terminal on the session at the top", async () => {
    const { advance, ports, tool, ask, presence } = await setUp()
    await childStore(ports.storage).record({ sessionID: "ses_grandchild", parentID: "ses_child", title: "Sub task", directory: "/repo", isolated: false, createdAt: 2 })
    const grandchild = ask("ses_grandchild")
    await settle()

    await advance(50_000)
    terminalSeen(presence, "ses_child", ports.now())
    terminalSeen(presence, "ses_parent", ports.now())
    await advance(59_999)
    expect(tool.forms.size).toBe(1)
    await advance(1)

    expect(Exit.isSuccess(await exitOf(grandchild))).toBe(true)
  })

  test("answered first, by the person or in its own session, it is not closed", async () => {
    const { advance, ports, told, tool, ask, presence, watched } = await setUp()
    const first = ask("ses_child")
    await settle()
    await advance(30_000)
    expect((await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).answered).toBe(true)
    const firstExit = await exitOf(first)
    expect(Exit.isSuccess(firstExit) && firstExit.value.output).toEqual({ answers: [["Hi"]] })
    expect(watched()).toBe(0)

    const second = ask("ses_child")
    await settle()
    expect(watched()).toBe(1)
    formOf(tool, "ses_child").answer([["Hey"]])
    await exitOf(second)
    await settle()
    expect(watched()).toBe(0)
    expect(presence.watches.size).toBe(0)

    await advance(10 * UNATTENDED_MS)
    expect(notices(told, "answered").map((item) => item.metadata.answered)).toEqual(["elsewhere", "elsewhere"])
  })

  test("a question whose call was cut off is not closed: it stays answerable, and no message wakes the child", async () => {
    const { advance, ports, store, told, ask, presence, watched } = await setUp()
    const child = ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!
    await Effect.runPromise(Fiber.interrupt(child))
    await settle()
    expect(watched()).toBe(0)
    expect(presence.watches.size).toBe(0)

    await advance(10 * UNATTENDED_MS)
    expect(await closeUnattended(ports, question)).toBe(false)

    expect(told.filter((item) => item.sessionID === "ses_child")).toEqual([])
    expect(notices(told, "answered")).toEqual([])
    expect(store.has("question/question_1")).toBe(true)
    expect(await pendingQuestions(ports.storage, "ses_child")).toEqual([{ type: "question", requestID: "question_1", questions: greeting, stopped: true }])
    expect(await answerForPerson(ports, { sessionID: "ses_child", requestID: "question_1", answers: [["Hi"]] })).toMatchObject({ answered: true, by: "message" })
  })

  test("a call cut off as the minute is up is not answered by a message, and the parent is not told it was closed", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!
    const call = question.call!
    question.call = async () => false

    expect(await closeUnattended(ports, question)).toBe(false)

    expect(told.filter((item) => item.sessionID === "ses_child")).toEqual([])
    expect(notices(told, "answered")).toEqual([])
    expect(relayState.answered.has("question_1")).toBe(false)
    question.call = call
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("a question already answered is not closed, and closing one twice tells the parent once", async () => {
    const { ports, told, ask } = await setUp()
    const child = ask("ses_child")
    await settle()
    const question = relayState.questions.get("question_1")!

    expect(await Promise.all([closeUnattended(ports, question), closeUnattended(ports, question)])).toEqual([true, false])
    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.metadata).toMatchObject({ unattended: true })
    await settle()
    expect(await closeUnattended(ports, question)).toBe(false)

    expect(notices(told, "answered")).toHaveLength(1)
  })

  test("a parent never told about the question is not told it was closed, and a close that fails is logged", async () => {
    const { advance, ports, told, ask } = await setUp()
    const logged: string[] = []
    ;(ports as any).log = (message: string) => logged.push(message)
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => {
      throw new Error("server busy")
    }
    const child = ask("ses_child")
    await settle()
    ;(ports.session as any).synthetic = synthetic

    await advance(UNATTENDED_MS)

    const exit = await exitOf(child)
    expect(Exit.isSuccess(exit) && exit.value.content).toBe(UNATTENDED_QUESTION)
    await settle()
    expect(told).toEqual([])
    expect(logged).toEqual(["courier question: could not tell ses_parent about question_1: Error: server busy"])

    const second = ask("ses_child")
    await settle()
    relayState.questions.get("question_2")!.call = () => Promise.reject(new Error("call lost"))
    await advance(UNATTENDED_MS)
    expect(logged.at(-1)).toBe("courier question: could not close question_2, which nobody answered: Error: call lost")
    await Effect.runPromise(Fiber.interrupt(second))
  })

  test("a question whose form was never shown is not watched", async () => {
    const { ask, watched } = await setUp()
    formShownOff()
    const child = ask("ses_child")
    await settle()

    expect(watched()).toBe(0)
    await Effect.runPromise(Fiber.interrupt(child))
  })

  test("a question of a session courier_spawn did not start is not watched", async () => {
    const { advance, tool, ask, watched } = await setUp()
    const other = ask("ses_other")
    await settle()

    expect(watched()).toBe(0)
    await advance(10 * UNATTENDED_MS)
    expect(tool.forms.size).toBe(1)
    await Effect.runPromise(Fiber.interrupt(other))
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
