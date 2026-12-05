import type { Question, QuestionForm, QuestionPorts } from "./types.js"
import { questionNotice } from "../text.js"
import { watchUnattended } from "../presence.js"
import { allEntries, busy, lineage } from "../../tree/index.js"
import { closeUnattended, cutOff, reconcile, settledElsewhere, showQuestion, tell, tellCutOff, tellLater, withdrawCutOff } from "./answer.js"
import { answersOf, callOf, endedBy, promptsOf, type CallError } from "./pure.js"
import { callKey, detach, heldByWrap, keyOf, QUESTION_FORM, shared, storedOf } from "./shared.js"

async function relay(ports: QuestionPorts, question: Question) {
  try {
    await ports.storage.set(keyOf(question.requestID), storedOf(question) as never)
    await tell(ports, question, questionNotice(question), { asks: "question", request: question.requestID })
    return true
  } catch (error) {
    ports.log(`courier question: could not tell ${question.top} about ${question.requestID}: ${String(error)}`)
    return false
  }
}

function watch(ports: QuestionPorts, question: Question) {
  question.unwatch = watchUnattended(ports.presence, ports.now, { id: question.requestID, top: question.top, since: ports.now() }, () => {
    closeUnattended(ports, question).catch((error: unknown) => {
      ports.log(`courier question: could not close ${question.requestID}, which nobody answered: ${String(error)}`)
      if (question.formID !== undefined && shared.questions.get(question.requestID) === question) watch(ports, question)
    })
  })
}

const wrapHolds = (sessionID: string) => [...shared.questions.values()].some((question) => question.sessionID === sessionID && heldByWrap(question))

export const isQuestionForm = (form: { readonly metadata?: unknown }) => (form.metadata as { kind?: unknown } | undefined)?.kind === QUESTION_FORM

export async function questionAsked(ports: QuestionPorts, form: QuestionForm) {
  if (shared.forms.has(form.id) || wrapHolds(form.sessionID)) return
  const requestID = ports.newID()
  shared.forms.set(form.id, requestID)
  const chain = await lineage(ports.storage, form.sessionID).catch(() => [])
  if (shared.forms.get(form.id) !== requestID) return
  if (!chain.length) {
    shared.forms.delete(form.id)
    return
  }
  const tool = callOf(form)
  const question: Question = {
    requestID,
    sessionID: form.sessionID,
    top: chain.at(-1)!.parentID,
    title: chain[0]!.title,
    ...(chain.length > 1 ? { startedBy: chain[0]!.parentID } : {}),
    questions: promptsOf(form),
    askedAt: ports.now(),
    formID: form.id,
    ...(tool === undefined ? {} : { tool }),
  }
  shared.questions.set(requestID, question)
  if (tool !== undefined) shared.calls.set(callKey(form.sessionID, tool), requestID)
  question.relaying = relay(ports, question)
  watch(ports, question)
  await Promise.all([question.relaying, showQuestion(ports, question), withdrawCutOff(ports, question)])
}

async function unsettled(requestID: string | undefined) {
  const question = requestID === undefined ? undefined : shared.questions.get(requestID)
  if (!question) return undefined
  await shared.passing.get(question.requestID)?.catch(() => undefined)
  return shared.questions.get(question.requestID) === question ? question : undefined
}

async function ofForm(formID: string) {
  const requestID = shared.forms.get(formID)
  const question = await unsettled(requestID)
  if (!question && shared.forms.get(formID) === requestID) shared.forms.delete(formID)
  return question?.formID === formID ? question : undefined
}

export async function questionReplied(ports: QuestionPorts, replied: { readonly id: string; readonly answer?: Readonly<Record<string, unknown>> }) {
  const question = await ofForm(replied.id)
  if (question) await settledElsewhere(ports, question, { by: "child", answers: answersOf(question.questions, replied.answer) })
}

export async function questionCancelled(ports: QuestionPorts, cancelled: { readonly id: string }) {
  const question = await ofForm(cancelled.id)
  if (question) cutOff(ports, question)
}

export async function questionCallFailed(ports: QuestionPorts, failed: { readonly sessionID: string; readonly id: string; readonly error: CallError }) {
  const key = callKey(failed.sessionID, failed.id)
  const question = await unsettled(shared.calls.get(key))
  if (!question || shared.calls.get(key) !== question.requestID) return
  shared.calls.delete(key)
  const open = question.formID !== undefined
  detach(question)
  const ended = endedBy(failed.error)
  if (ended.by === "closing") return open ? tellLater(ports, question) : undefined
  if (ended.by === "stopped") return tellCutOff(ports, question, "stopped")
  await settledElsewhere(ports, question, ended)
}

export async function relayOpenQuestions(ports: QuestionPorts) {
  await Promise.all([...shared.questions.values()].map((question) => reconcile(ports, question)))
  const asking = async (sessionID: string) => {
    const session = await ports.session.get({ sessionID })
    if (!busy(session.time)) return
    const forms = await ports.session.form.list({ sessionID })
    await Promise.all(forms.filter(isQuestionForm).map((form) => questionAsked(ports, form)))
  }
  const sessions = new Set((await allEntries(ports.storage)).map((entry) => entry.sessionID))
  await Promise.all([...sessions].map((sessionID) => asking(sessionID).catch(() => undefined)))
}
