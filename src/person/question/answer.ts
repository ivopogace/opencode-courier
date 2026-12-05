import { Deferred, Effect, Semaphore } from "effect"
import type { Answers, Asked, Elsewhere, FormState, Outcome, Prompt, Question, QuestionPorts } from "./types.js"
import { envelope } from "../../kernel/protocol.js"
import { cutOffAnswer, questionNotice, questionSettledNotice, UNATTENDED_QUESTION, type CutOff } from "../text.js"
import { allEntries, answeringTop, lineageIn, nameOfSession, RETENTION_MS, type RosterStorage } from "../../tree/index.js"
import { isNotFound } from "../../platform/json.js"
import { scanAll } from "../../platform/storage.js"
import { background, within, run } from "./runtime.js"
import { answersOf, formAnswer, normalize, type QuestionAnswerInput } from "./pure.js"
import { anyLoaded, claim, detach, drop, isOpen, isPassing, keyOf, MAX_STORED, PREFIX, shared, storedOf, type Stored } from "./shared.js"
import { questionFields, showMirror, withdrawMirror, type MirrorAnswer } from "../mirror.js"

const asksAnew = (asked: Asked) => [...shared.questions.values()].some((other) => other.sessionID === asked.sessionID && other.requestID !== asked.requestID && isOpen(other))

export function withdrawCutOff(ports: QuestionPorts, asking: Asked) {
  const cut = [...shared.questions.values()].filter((other) => other.sessionID === asking.sessionID && other.requestID !== asking.requestID && !isOpen(other))
  return Promise.all(cut.map((other) => withdrawMirror(ports, other.requestID)))
}

export const showQuestion = (ports: QuestionPorts, asked: Asked, stopped = false) =>
  stopped && asksAnew(asked)
    ? Promise.resolve()
    : showMirror(ports, {
    id: asked.requestID,
    asks: "question",
    top: asked.top,
    sessionID: asked.sessionID,
        title: asked.title,
        fields: questionFields(asked, asked.questions),
        ...(stopped ? { stopped: true } : {}),
      })

export type QuestionAnswered =
  | { readonly sessionID: string; readonly requestID: string; readonly answered: false }
  | {
      readonly sessionID: string
      readonly requestID: string
      readonly answered: true
      readonly by: "result" | "message"
      readonly answers: Answers
    }

export interface Telling {
  readonly settled?: boolean
  readonly wakes?: boolean
}

export async function tell(ports: QuestionPorts, asked: Asked, text: string, attributes: Record<string, string>, { settled = false, wakes = false }: Telling = {}) {
  const metadata = { source: "courier", from: asked.sessionID, requestID: asked.requestID, ...attributes }
  await ports.session.synthetic({
    sessionID: asked.top,
    text: envelope(asked.sessionID, text, attributes),
    description: `${nameOfSession(asked.title, asked.sessionID)} ${settled ? "no longer asks" : "asks"} a question`,
    metadata: wakes ? metadata : { ...metadata, resume: false },
    delivery: "steer",
    ...(wakes ? {} : { resume: false }),
  })
}

export async function tellCutOff(ports: QuestionPorts, asked: Asked, cutOff: CutOff) {
  if (shared.noticed.has(asked.requestID) || isPassing(asked.requestID)) return
  claim(shared.noticed, asked.requestID)
  try {
    await tell(ports, asked, questionNotice(asked, cutOff), { asks: "question", request: asked.requestID, [cutOff]: "true" })
  } catch (error) {
    shared.noticed.delete(asked.requestID)
    throw error
  }
}

const busy = (id: string) => new Error(`another answer to ${id} is still being passed on; try again in a while.`)

const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>()

const holding = <A, E>(id: string, ms: number, effect: Effect.Effect<A, E>): Effect.Effect<A, E | Error> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = locks.get(id) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
      lock.users++
      locks.set(id, lock)
      return lock
    }),
    (lock) => {
      const taken = Deferred.makeUnsafe<void>()
      const late = Effect.andThen(
        Effect.sleep(ms),
        Effect.suspend(() => (Deferred.isDoneUnsafe(taken) ? Effect.never : Effect.fail(busy(id)))),
      )
      return Effect.raceFirst(lock.semaphore.withPermit(Effect.andThen(Deferred.succeed(taken, undefined), effect)), late)
    },
    (lock) =>
      Effect.sync(() => {
        if (--lock.users === 0) locks.delete(id)
      }),
  )

export const deliver = (ports: QuestionPorts, asked: Asked, outcome: Outcome): Effect.Effect<"result" | "message" | undefined, unknown> =>
  Effect.suspend(() => {
    const id = asked.requestID
    const wait = ports.timing.passingWaitMs
    const since = ports.now()
    const left = () => wait - (ports.now() - since)
    const turn = holding(
      id,
      wait,
      Effect.gen(function* () {
        for (let under = shared.passing.get(id); under; under = shared.passing.get(id)) {
          if (left() <= 0) return yield* Effect.fail(busy(id))
          yield* within(under, left())
        }
        if (shared.answered.has(id)) return undefined
        const passing = Promise.resolve().then(() => passOn(ports, asked, outcome))
        shared.passing.set(id, passing)
        yield* within(passing, wait).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (shared.passing.get(id) === passing) shared.passing.delete(id)
            }),
          ),
        )
        return passing
      }),
    )
    return Effect.flatMap(turn, (passing) =>
      passing ? Effect.tryPromise({ try: () => passing, catch: (error) => error }) : Effect.succeed(undefined),
    )
  })

const formState = (ports: QuestionPorts, sessionID: string, formID: string) =>
  ports.session.form.get({ sessionID, formID }).then(
    (form): FormState | "gone" => form.state,
    (error: unknown) => (isNotFound(error) ? ("gone" as const) : undefined),
  )

const stillWaits = (state: FormState | "gone" | undefined) => state === undefined || (state !== "gone" && state.status === "pending")

export async function answerForm(ports: QuestionPorts, question: Pick<Asked, "sessionID" | "questions">, formID: string, outcome: Outcome) {
  const form = { sessionID: question.sessionID, formID }
  try {
    if ("answers" in outcome) await ports.session.form.reply({ ...form, answer: formAnswer(question.questions, outcome.answers) })
    else await ports.session.form.cancel({ ...form, message: UNATTENDED_QUESTION })
    return true
  } catch (error) {
    if (stillWaits(await formState(ports, question.sessionID, formID))) throw error
    return false
  }
}

async function throughWrap(known: Question, outcome: Outcome) {
  if (await known.call!(outcome)) return true
  await known.settling
  return false
}

async function throughForm(ports: QuestionPorts, known: Question, formID: string, outcome: Outcome) {
  if (await answerForm(ports, known, formID, outcome)) {
    await forget(ports, known)
    return true
  }
  await reconcile(ports, known)
  return false
}

async function asMessage(ports: QuestionPorts, asked: Asked, answers: Answers, known: Question | undefined) {
  const id = asked.requestID
  let question = known
  if (question) {
    if (shared.questions.get(id) !== question) return undefined
  } else {
    const stored = (await ports.storage.get(keyOf(id))) as Stored | undefined
    if (!stored || stored.answered) return undefined
    question = { ...stored }
    shared.questions.set(id, question)
  }
  await sendAnswer(ports, asked, answers)
  claim(shared.answered, id)
  drop(question)
  await forget(ports, asked)
  return "message" as const
}

async function passOn(ports: QuestionPorts, asked: Asked, outcome: Outcome) {
  const known = shared.questions.get(asked.requestID)
  if (known && isOpen(known)) {
    const formID = known.formID
    const passed = formID === undefined ? await throughWrap(known, outcome) : await throughForm(ports, known, formID, outcome)
    if (passed) {
      claim(shared.answered, asked.requestID)
      drop(known)
      return "result" as const
    }
    if (formID !== undefined) return undefined
  }
  return "answers" in outcome ? asMessage(ports, asked, outcome.answers, known) : undefined
}

export async function forget(ports: QuestionPorts, asked: Asked) {
  try {
    await ports.storage.remove(keyOf(asked.requestID))
  } catch (error) {
    ports.log(`courier question: could not forget ${asked.requestID}: ${String(error)}`)
    const marked: Stored = { ...storedOf(asked), answered: true }
    await ports.storage.set(keyOf(asked.requestID), marked as never).catch(() => undefined)
  }
}

async function sendAnswer(ports: QuestionPorts, asked: Asked, answers: Answers) {
  await ports.session.synthetic({
    sessionID: asked.sessionID,
    text: envelope(asked.top, cutOffAnswer(asked, answers), { answers: asked.requestID }),
    description: `Answer from ${asked.top}`,
    metadata: { source: "courier", from: asked.top, answers: asked.requestID },
    delivery: "steer",
  })
}

export async function answerQuestion(ports: QuestionPorts, callerID: string, input: QuestionAnswerInput): Promise<QuestionAnswered> {
  const { sessionID, requestID } = input
  await answeringTop(ports.storage, sessionID, callerID, "questions")
  const asked: Stored | undefined = shared.questions.get(requestID) ?? ((await ports.storage.get(keyOf(requestID))) as Stored | undefined)
  if (asked?.sessionID !== sessionID || asked.answered) return { sessionID, requestID, answered: false }
  const answers = normalize(asked, input.answers)
  const by = await run(deliver(ports, asked, { answers }))
  return by ? { sessionID, requestID, answered: true, by, answers } : { sessionID, requestID, answered: false }
}

async function tellSettled(ports: QuestionPorts, asked: Asked, how: Elsewhere, relaying: Promise<boolean> | undefined) {
  const told = !relaying || (await run(within(relaying, ports.timing.relayWaitMs))) === true
  if (!told) return
  const answered = how.by === "child" ? "elsewhere" : how.by
  const wakes = how.by === "dismissed" || how.by === "failed"
  await tell(ports, asked, questionSettledNotice(asked, how), { answered, request: asked.requestID }, { settled: true, wakes }).catch((error: unknown) =>
    ports.log(`courier question: could not tell ${asked.top} that ${asked.requestID} is settled: ${String(error)}`),
  )
}

export async function settledElsewhere(ports: QuestionPorts, question: Question, how: Elsewhere) {
  if (!claim(shared.answered, question.requestID)) return
  drop(question)
  await forget(ports, question)
  await tellSettled(ports, question, how, question.relaying)
}

export function tellLater(ports: QuestionPorts, question: Question) {
  const failed = (error: unknown) => ports.log(`courier question: could not tell ${question.top} about ${question.requestID}: ${String(error)}`)
  const tellNow = Effect.suspend(() => {
    const later = anyLoaded()
    if (!later || isOpen(question) || shared.questions.get(question.requestID) !== question) return Effect.void
    return Effect.promise(() => tellCutOff(later, question, "restarted").catch(failed))
  })
  void background(Effect.andThen(Effect.sleep(ports.timing.closingGraceMs), tellNow), failed)
}

export function cutOff(ports: QuestionPorts, question: Question) {
  if (question.formID === undefined) return
  detach(question)
  tellLater(ports, question)
}

export async function reconcile(ports: QuestionPorts, question: Question) {
  const formID = question.formID
  if (formID === undefined) return
  const state = await formState(ports, question.sessionID, formID)
  if (stillWaits(state) || question.formID !== formID || shared.questions.get(question.requestID) !== question) return
  if (state !== "gone" && state?.status === "answered") return settledElsewhere(ports, question, { by: "child", answers: answersOf(question.questions, state.answer) })
  if (state !== "gone" && state?.status === "cancelled" && state.message !== undefined) return settledElsewhere(ports, question, { by: "failed", error: state.message })
  cutOff(ports, question)
}

export async function answerForPerson(ports: QuestionPorts, input: QuestionAnswerInput): Promise<QuestionAnswered> {
  const { sessionID, requestID } = input
  const known = shared.questions.get(requestID)
  const asked: Stored | undefined = known ?? ((await ports.storage.get(keyOf(requestID))) as Stored | undefined)
  if (asked?.sessionID !== sessionID || asked.answered) return { sessionID, requestID, answered: false }
  const answers = normalize(asked, input.answers)
  const by = await run(deliver(ports, asked, { answers }))
  if (!by) return { sessionID, requestID, answered: false }
  await tellSettled(ports, asked, { by: "child", answers, via: "inbox" }, known?.relaying)
  return { sessionID, requestID, answered: true, by, answers }
}

export async function answerFromForm(ports: QuestionPorts, input: { readonly sessionID: string; readonly requestID: string; readonly answer: MirrorAnswer }): Promise<QuestionAnswered> {
  const { sessionID, requestID } = input
  const asked: Stored | undefined = shared.questions.get(requestID) ?? ((await ports.storage.get(keyOf(requestID))) as Stored | undefined)
  if (asked?.sessionID !== sessionID || asked.answered) return { sessionID, requestID, answered: false }
  return answerForPerson(ports, { sessionID, requestID, answers: answersOf(asked.questions, input.answer) })
}

export async function closeUnattended(ports: QuestionPorts, question: Question) {
  if (!isOpen(question)) return false
  const by = await run(deliver(ports, question, { unattended: true }))
  if (!by) return false
  await tellSettled(ports, question, { by: "unattended" }, question.relaying)
  return true
}

export async function asksQuestion(ports: { readonly storage: RosterStorage }, sessionID: string) {
  return (await pendingQuestions(ports.storage, sessionID)).length > 0
}

export async function pendingQuestions(storage: RosterStorage, sessionID: string) {
  const found = new Map<string, { type: "question"; requestID: string; questions: Prompt[]; stopped?: true }>()
  const add = (asked: Asked, stopped: boolean) =>
    found.set(asked.requestID, {
      type: "question",
      requestID: asked.requestID,
      questions: [...asked.questions],
      ...(stopped ? { stopped: true as const } : {}),
    })
  for (const question of shared.questions.values())
    if (question.sessionID === sessionID && !isPassing(question.requestID)) add(question, !isOpen(question))
  for (const asked of await scanAll<Stored>(storage, PREFIX))
    if (asked.sessionID === sessionID && !asked.answered && !isPassing(asked.requestID) && !found.has(asked.requestID))
      add(asked, true)
  return [...found.values()]
}

export async function noticeCutOff(ports: QuestionPorts) {
  const stored = (await scanAll<Stored>(ports.storage, PREFIX)).sort((a, b) => b.askedAt - a.askedAt)
  if (!stored.length) return
  const roster = await allEntries(ports.storage)
  const now = ports.now()
  let kept = 0
  const work: Promise<unknown>[] = []
  for (const asked of stored) {
    const known = shared.questions.get(asked.requestID)
    if ((known && isOpen(known)) || shared.passing.has(asked.requestID)) {
      kept++
      continue
    }
    const current =
      !asked.answered &&
      !shared.answered.has(asked.requestID) &&
      kept < MAX_STORED &&
      now - asked.askedAt <= RETENTION_MS &&
      lineageIn(roster, asked.sessionID).length > 0
    if (!current) {
      shared.questions.delete(asked.requestID)
      work.push(withdrawMirror(ports, asked.requestID))
      work.push(
        ports.storage
          .remove(keyOf(asked.requestID))
          .catch((error: unknown) => ports.log(`courier question: could not drop ${asked.requestID}: ${String(error)}`)),
      )
      continue
    }
    if (!known) shared.questions.set(asked.requestID, { ...asked })
    kept++
    work.push(showQuestion(ports, known ?? asked, true))
    work.push(
      tellCutOff(ports, known ?? asked, "restarted").catch((error: unknown) =>
        ports.log(`courier question: could not tell ${asked.top} about ${asked.requestID}: ${String(error)}`),
      ),
    )
  }
  await Promise.all(work)
}
