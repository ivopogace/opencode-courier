import { addBounded } from "../../platform/bounded.js"
import { hub, sharedState } from "../../platform/hub.js"
import type { Registry } from "../../platform/storage.js"
import { withdrawMirror } from "../mirror.js"
import type { Asked, Question, QuestionPorts, QuestionState } from "./types.js"

export const QUESTION_FORM = "question"

export const PREFIX = "question/"

export const MAX_STORED = 100

export type Stored = Asked & { readonly answered?: true }

export const storedOf = ({ formID: _formID, tool: _tool, call: _call, relaying: _relaying, settling: _settling, unwatch: _unwatch, ...asked }: Question): Asked =>
  asked

export const isPassing = (requestID: string) => shared.passing.has(requestID) || shared.answered.has(requestID)

export function questionState(registry?: Registry) {
  const state = sharedState<{ -readonly [K in keyof QuestionState]?: QuestionState[K] }>("questions", () => ({}), registry)
  state.questions ??= new Map()
  state.forms ??= new Map()
  state.calls ??= new Map()
  state.noticed ??= new Set()
  state.passing ??= new Map()
  state.answered ??= new Set()
  state.loaded ??= new Set()
  return state as QuestionState
}

export const shared = questionState()

const portsOf = (member: { readonly questions: unknown } | undefined) => member?.questions as QuestionPorts | undefined

export const anyLoaded = (): QuestionPorts | undefined => portsOf(hub.members.values().next().value) ?? shared.loaded.values().next().value

export function joinRelay(ports: QuestionPorts) {
  shared.loaded.add(ports)
  return () => {
    shared.loaded.delete(ports)
  }
}

export function portsThrough(watch: object): QuestionPorts | undefined {
  for (const member of hub.members) if (member.watch === watch) return portsOf(member)
  return anyLoaded()
}

export const keyOf = (requestID: string) => `${PREFIX}${requestID}`

export const callKey = (sessionID: string, tool: string) => `${sessionID} ${tool}`

export const isQuestion = (requestID: string) => requestID.startsWith("question_")

export const heldByWrap = (question: Question) => typeof question.call === "function"

export const isOpen = (question: Question) => question.formID !== undefined || heldByWrap(question)

export function detach(question: Question) {
  question.unwatch?.()
  question.unwatch = undefined
  if (question.formID !== undefined && shared.forms.get(question.formID) === question.requestID) shared.forms.delete(question.formID)
  question.formID = undefined
}

export function drop(question: Question) {
  detach(question)
  if (question.tool !== undefined && shared.calls.get(callKey(question.sessionID, question.tool)) === question.requestID)
    shared.calls.delete(callKey(question.sessionID, question.tool))
  if (shared.questions.get(question.requestID) === question) shared.questions.delete(question.requestID)
  void withdrawMirror(anyLoaded(), question.requestID)
}

const REMEMBERED = 1_000

export const claim = (set: Set<string>, value: string) => addBounded(set, value, REMEMBERED)
