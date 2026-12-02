import type { Plugin as EffectPlugin } from "@opencode/plugin/effect"
import { Deferred, Effect, Exit, Fiber } from "effect"
import type { Elsewhere, Outcome, Question, QuestionPorts } from "./types.js"
import { answeredText, questionNotice, questionSettledNotice, UNATTENDED_QUESTION } from "../text.js"
import { watchUnattended } from "../presence.js"
import { lineage } from "../../tree/index.js"
import { closeUnattended, forget, tell, tellCutOff } from "./answer.js"
import { closingSoon } from "./lifecycle.js"
import { isDismissal, promptsOf, settledIn, type CallExit, type Execute } from "./pure.js"
import { background, within } from "./runtime.js"
import { anyLoaded, keyOf, QUESTION_TOOL, shared, storedOf } from "./shared.js"

function tellLater(ports: QuestionPorts, question: Question) {
  const tellNow = Effect.suspend(() => {
    const later = anyLoaded()
    if (!later || question.call || shared.questions.get(question.requestID) !== question) return Effect.void
    return Effect.promise(() =>
      tellCutOff(later, question, "restarted").catch((error: unknown) =>
        later.log(`courier question: could not tell ${question.top} about ${question.requestID}: ${String(error)}`),
      ),
    )
  })
  void background(Effect.andThen(Effect.sleep(ports.timing.closingGraceMs), tellNow), (error) =>
    ports.log(`courier question: could not tell ${question.top} about ${question.requestID}: ${String(error)}`),
  )
}

async function relay(ports: QuestionPorts, question: Question) {
  shared.questions.set(question.requestID, question)
  try {
    await ports.storage.set(keyOf(question.requestID), storedOf(question) as never)
    await tell(ports, question, questionNotice(question), { asks: "question", request: question.requestID })
    return true
  } catch (error) {
    ports.log(`courier question: could not tell ${question.top} about ${question.requestID}: ${String(error)}`)
    return false
  }
}

const settle = (ports: QuestionPorts, question: Question, exit: CallExit, loaded: () => boolean) =>
  Effect.gen(function* () {
    const unloaded = !loaded()
    const dismissed = Exit.isFailure(exit) && isDismissal(exit.cause)
    const held = dismissed && !unloaded ? yield* Effect.forkChild(closingSoon(ports, loaded, question.directory), { startImmediately: true }) : undefined
    const told = (yield* within(question.relaying, ports.timing.relayWaitMs)) === true
    if (Exit.isSuccess(exit) && exit.value.by === "courier") {
      if (shared.questions.get(question.requestID) === question) shared.questions.delete(question.requestID)
      return yield* Effect.promise(() => forget(ports, question))
    }
    if (shared.questions.get(question.requestID) !== question) {
      return yield* Effect.promise(() => forget(ports, question))
    }
    const closing = unloaded || !loaded() || (held !== undefined && (yield* Fiber.join(held)))
    if (Exit.isFailure(exit) && (closing || (!dismissed && Exit.hasInterrupts(exit))))
      return closing ? tellLater(ports, question) : yield* Effect.promise(() => tellCutOff(ports, question, "stopped"))
    yield* Effect.promise(() => settledElsewhere(ports, question, settledIn(exit), told))
  })

async function settledElsewhere(ports: QuestionPorts, question: Question, how: Elsewhere, told: boolean) {
  await forget(ports, question)
  shared.questions.delete(question.requestID)
  if (!told) return
  const answered = how.by === "child" ? "elsewhere" : how.by
  await tell(ports, question, questionSettledNotice(question, how), { answered, request: question.requestID }, { settled: true, wakes: how.by !== "child" })
}

function startSettling(ports: QuestionPorts, question: Question, exit: CallExit, loaded: () => boolean) {
  question.settling = background(settle(ports, question, exit, loaded), (error) =>
    ports.log(`courier question: could not settle ${question.requestID}: ${String(error)}`),
  ).finally(() => {
    question.settling = undefined
  })
}

function watch(ports: QuestionPorts, question: Question) {
  return watchUnattended(ports.presence, ports.now, { id: question.requestID, top: question.top, since: ports.now() }, () => {
    closeUnattended(ports, question).catch((error: unknown) =>
      ports.log(`courier question: could not close ${question.requestID}, which nobody answered: ${String(error)}`),
    )
  })
}

function asking(ports: () => QuestionPorts | undefined, directory: string, original: Execute): Execute {
  return (input, context) =>
    Effect.gen(function* () {
      const current = ports()
      const chain = current ? yield* Effect.promise(() => lineage(current.storage, context.sessionID).catch(() => [])) : []
      if (!current || !chain.length) return yield* original(input, context)
      const byCourier = Deferred.makeUnsafe<Outcome>()
      const accepted = Deferred.makeUnsafe<boolean>()
      let acceptancePromise: Promise<boolean> | undefined
      const acceptance = () => (acceptancePromise ??= Effect.runPromise(Deferred.await(accepted)))
      let handed = false
      let unwatch = () => {}
      const question: Question = {
        requestID: current.newID(),
        sessionID: context.sessionID,
        top: chain.at(-1)!.parentID,
        title: chain[0]!.title,
        ...(chain.length > 1 ? { startedBy: chain[0]!.parentID } : {}),
        questions: promptsOf(input),
        askedAt: current.now(),
        directory,
        call: (outcome) => {
          if (handed) return acceptance().then(() => false)
          handed = true
          Deferred.doneUnsafe(byCourier, Exit.succeed(outcome))
          return acceptance()
        },
      }
      const key = `${context.sessionID} ${context.id}`
      const loaded = () => ports() === current
      const shown = Deferred.makeUnsafe<void>()
      shared.shown.set(key, () => Deferred.doneUnsafe(shown, Exit.void))
      const throughCourier = Effect.gen(function* () {
        yield* Deferred.await(shown)
        question.relaying = relay(current, question)
        unwatch = watch(current, question)
        return { by: "courier" as const, outcome: yield* Deferred.await(byCourier) }
      })
      const ended = yield* Effect.raceFirst(
        original(input, context).pipe(Effect.map((result) => ({ by: "child" as const, result }))),
        throughCourier,
      ).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            shared.shown.delete(key)
            unwatch()
            const byCourierNow = Exit.isSuccess(exit) && exit.value.by === "courier"
            if (!byCourierNow) question.call = undefined
            startSettling(current, question, exit, loaded)
            Deferred.doneUnsafe(accepted, Exit.succeed(byCourierNow))
          }),
        ),
      )
      if (ended.by === "child") return ended.result
      const outcome = ended.outcome
      if ("unattended" in outcome)
        return {
          output: { answers: question.questions.map(() => []) },
          content: UNATTENDED_QUESTION,
          metadata: { answers: question.questions.map(() => []), relayed: question.requestID, unattended: true },
        }
      return {
        output: { answers: outcome.answers },
        content: answeredText(question.questions, outcome.answers),
        metadata: { answers: outcome.answers, relayed: question.requestID, answeredIn: question.top },
      }
    }) as ReturnType<Execute>
}

export function relayQuestions(host: Pick<EffectPlugin.Context, "tool" | "location">, ports: () => QuestionPorts | undefined) {
  const { directory } = host.location
  return host.tool.transform((editor) => {
    editor.update(QUESTION_TOOL, (tool) => {
      tool.execute = asking(ports, directory, tool.execute)
    })
  })
}
