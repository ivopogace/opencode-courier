import { END_TURN } from "../kernel/protocol.js"
import type {
  Answers,
  Asked,
  Elsewhere,
  Form,
  FormField,
  PermissionAnswered,
  PermissionRequest,
  Prompt,
  QuestionAnswered,
  Reply,
} from "./ports.js"

export type AnswerResult = PermissionAnswered | QuestionAnswered

export function answerText(result: AnswerResult) {
  if (!result.answered && "reply" in result)
    return (
      `Nothing was passed on: no request ${result.requestID} of ${result.sessionID} is pending in this OpenCode server. ` +
      "It was answered some other way, or the session stopped waiting, or it waits in another OpenCode server on the " +
      "same data directory, which this one cannot reach; only the person can see which. Tell them: \"Your answer was " +
      "not passed on. If the session still waits, its request is in another OpenCode server: answer it there, in that " +
      `session." Do not message the session about it or answer it again from here. ${END_TURN}`
    )
  if (!result.answered)
    return (
      `${result.sessionID} no longer waits on question ${result.requestID}: it was answered some other way, or the ` +
      "session stopped waiting. Nothing was passed on; tell the person their answer is not needed."
    )
  if ("reply" in result && result.reply === "reject")
    return `Passed on reject for request ${result.requestID} of ${result.sessionID}; its call fails and it carries on, and reports back with courier_send. ${END_TURN}`
  if ("reply" in result)
    return `Allowed in your session, by the person in OpenCode's prompt or by your rules, and passed on ${result.reply} for request ${result.requestID} of ${result.sessionID}, which carries on and reports back with courier_send. ${END_TURN}`
  const how = result.by === "message" ? " as a message, since its question had been cut off" : ""
  return `Passed the answers to question ${result.requestID} on to ${result.sessionID}${how}; it carries on and reports back with courier_send. ${END_TURN}`
}

export const REJECTED = "Refused by the person or the top session of the tree. Do without it, or report back why you cannot."

const NOBODY = "nobody answered it in ten minutes, and no terminal had a session of this tree open"

export const UNATTENDED = `Refused by courier: ${NOBODY}. Do without it, or report back why you cannot.`

export const UNATTENDED_QUESTION = `Courier closed this question without an answer: ${NOBODY}. Carry on without the answers, or report back with courier_send to the session that started you why you cannot.`

export function refusedText(sessionID: string, requestID: string, reason: string) {
  return `not allowed in your session (${reason}). The refusal was passed on with that reason to request ${requestID} of ${sessionID}, so its call fails and it carries on; it reports back with courier_send. Tell the person, and do not propose it again unless they ask.`
}

const MAX_RESOURCES = 20
const MAX_RESOURCE_LENGTH = 300

const clip = (text: string) => (text.length > MAX_RESOURCE_LENGTH ? `${text.slice(0, MAX_RESOURCE_LENGTH - 3)}...` : text)

export const origin = (startedBy?: string) =>
  startedBy ? `which ${startedBy} started with courier_spawn, a session started from yours,` : "which you started with courier_spawn,"

export const STAYS_QUIET =
  "and then it does not report back on its own: if it stays quiet, message it with courier_send to have it carry on."

const theirs = (what: string) =>
  `The person answers it themselves: the ${what} opens by itself in their terminal, and OpenCode shows it to them as a form in your session. You are told when it is settled. There is nothing for you to do now`

export function permissionNotice(title: string, request: PermissionRequest, startedBy?: string) {
  const resources = request.resources.slice(0, MAX_RESOURCES).map((resource) => `- ${clip(resource)}`)
  if (request.resources.length > MAX_RESOURCES) resources.push(`- and ${request.resources.length - MAX_RESOURCES} more`)
  return [
    `This session, "${title}", ${origin(startedBy)} asks the person you are working with for permission and does nothing until it is answered.`,
    `It asks for: ${request.action}`,
    ...(resources.length ? ["On:", ...resources] : []),
    ...(request.message ? [`Note: ${request.message}`] : []),
    "",
    `${theirs("request")}: do not ask them about it, and do not answer for them.`,
    `Call courier_answer with sessionID "${request.sessionID}", requestID "${request.id}" in two cases only: the request plainly goes against what the person asked of you (reply reject, message set to the reason), or the person tells you their answer in this conversation (reply once or reject; with once, OpenCode has them confirm it in your session, under your permission rules).`,
    "If nobody answers it in ten minutes while no terminal has this tree of sessions open, courier refuses the request with a reason, and the session carries on without it.",
  ].join("\n")
}

export function permissionSettledNotice(title: string, requestID: string, reply: Reply | "unattended") {
  if (reply === "unattended")
    return [
      `The permission request ${requestID} of this session, "${title}", was refused by courier: ${NOBODY}.`,
      "Its call fails with that reason, and the session carries on and reports back with courier_send. When you next reply to the person, tell them; they can allow the action up front in OpenCode's permissions, or keep a terminal on this tree.",
    ].join("\n")
  return [
    `The permission request ${requestID} of this session, "${title}", has been answered (${reply}) without courier_answer, so it no longer waits.`,
    reply === "reject"
      ? `Refused with a reason, the session's call fails and it carries on. A refusal without a reason ends the session's turn, ${STAYS_QUIET}`
      : "The session carries on and reports back with courier_send; there is nothing for you to do.",
  ].join("\n")
}

export const WEBSEARCH_FORM = "websearch.provider"

export const kindOf = (form: Form) => {
  const kind = form.metadata?.kind
  return typeof kind === "string" && /^[\w.-]{1,60}$/.test(kind) ? kind : undefined
}

function fieldLines(field: FormField) {
  const label = [field.title, field.description].filter(Boolean).join(": ") || field.key
  const options = (field.options ?? []).slice(0, MAX_RESOURCES).map((option) => `  - ${clip(option.label)}`)
  if ((field.options?.length ?? 0) > MAX_RESOURCES) options.push(`  - and ${field.options!.length - MAX_RESOURCES} more`)
  let kind = ` (${field.type})`
  if (field.type === "external" && field.url) kind = `, opens ${clip(field.url)}`
  else if (field.options?.length) kind = ""
  const when = field.when?.length ? " (only for some earlier answers)" : ""
  return [`- ${clip(label)}${kind}${when}`, ...options]
}

function formLines(fields: ReadonlyArray<FormField>) {
  const shown = fields.filter((field) => !field.hidden)
  const lines = shown.slice(0, MAX_RESOURCES).flatMap(fieldLines)
  if (shown.length > MAX_RESOURCES) lines.push(`- and ${shown.length - MAX_RESOURCES} more fields`)
  return lines
}

const WEBSEARCH_NOTE = [
  "This is OpenCode asking whether to search the web, and through which provider.",
  'It waits at most a minute; then the session\'s search fails with "Web search cancelled" and it carries on without it.',
  "The choice is kept for every session: once it is made, in any session, no session is asked again.",
  'Besides answering the form, the person can make it by running a web search in their own session, or under OpenCode\'s "Third-party search" setting.',
]

export function formNotice(title: string, form: Form, startedBy?: string) {
  return [
    `This session, "${title}", ${origin(startedBy)} shows a form, "${clip(form.title)}", and waits until it is answered.`,
    ...formLines(form.fields),
    ...(kindOf(form) === WEBSEARCH_FORM ? ["", ...WEBSEARCH_NOTE] : []),
    "",
    `Neither you nor courier_answer can answer it: only the person you are working with can, in session ${form.sessionID} itself.`,
    "Do not choose for them. Tell them that session shows this form and waits on them, then carry on.",
  ].join("\n")
}

export function formSettledNotice(title: string, formID: string, settled: "answered" | "cancelled") {
  return [
    settled === "answered"
      ? `The form ${formID} of this session, "${title}", has been answered, so it no longer waits on it.`
      : `The form ${formID} of this session, "${title}", has been withdrawn unanswered: dismissed, given up on or cut off, so it no longer waits on it.`,
    "If you told someone about it, tell them it is settled; there is nothing to pass on.",
  ].join("\n")
}

export function answeredText(questions: ReadonlyArray<Prompt>, answers: ReadonlyArray<ReadonlyArray<string>>) {
  const formatted = questions
    .map((prompt, index) => `"${prompt.question}"="${answers[index]?.length ? answers[index].join(", ") : "Unanswered"}"`)
    .join(", ")
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
}

const describeOption = (option: Prompt["options"][number]) =>
  option.description ? `   - ${option.label}: ${option.description}` : `   - ${option.label}`

const describeQuestions = (questions: ReadonlyArray<Prompt>) =>
  questions.flatMap((prompt, index) => [
    `${index + 1}. ${prompt.header}: ${prompt.question} (${prompt.multiple ? "any of" : "one of"}, or an answer of their own:)`,
    ...prompt.options.map(describeOption),
  ])

const CUT_OFF = {
  stopped: "its turn was stopped (interrupted, or ended by OpenCode after an hour without activity)",
  restarted: "OpenCode restarted, or closed the session's project",
}

export type CutOff = keyof typeof CUT_OFF

export function questionNotice(asked: Asked, cutOff?: CutOff) {
  return [
    cutOff
      ? `This session, "${asked.title}", ${origin(asked.startedBy)} was asking the person you are working with the question below when ${CUT_OFF[cutOff]}. The session does nothing until it gets the answer, which reaches it as a message and wakes it.`
      : `This session, "${asked.title}", ${origin(asked.startedBy)} asks the person you are working with the question below and waits for the answer.`,
    ...describeQuestions(asked.questions),
    "",
    `${theirs("question")}: do not answer it yourself, and do not ask them again with your question tool.`,
    `Only if the person tells you their answer in this conversation, pass it on: call courier_answer with sessionID "${asked.sessionID}", requestID "${asked.requestID}" and answers, one entry per question, in order, each the label they chose or the text they gave (a list of labels where a question allows several).`,
    ...(cutOff ? [] : ["If nobody answers it in ten minutes while no terminal has this tree of sessions open, courier closes the question without an answer, and the session carries on."]),
  ].join("\n")
}

function settledHow(asked: Asked, how: Elsewhere) {
  const where = how.by === "child" && how.via === "inbox" ? "by the person" : "in its own session"
  if (how.by === "child") return `answered ${where} (${answeredText(asked.questions, how.answers)})`
  if (how.by === "dismissed") return `dismissed ${where}, without an answer`
  if (how.by === "unattended") return `closed by courier without an answer: ${NOBODY}`
  return `ended without an answer: its question call failed (${how.error})`
}

function settledThen(how: Elsewhere) {
  if (how.by === "child") return "The session carries on with the answer and reports back with courier_send; there is nothing for you to do."
  if (how.by === "unattended")
    return "The session carries on without the answers and reports back with courier_send. When you next reply to the person, tell them; they can keep a terminal on this tree."
  return `That ends the session's turn, ${STAYS_QUIET}`
}

export function questionSettledNotice(asked: Asked, how: Elsewhere) {
  return [`The question ${asked.requestID} of this session, "${asked.title}", was ${settledHow(asked, how)}, so it no longer waits.`, settledThen(how)].join("\n")
}

export function cutOffAnswer(asked: Asked, answers: Answers) {
  return `Your question ${asked.requestID} was cut off before it was answered; here is the answer. ${answeredText(asked.questions, answers)}`
}
