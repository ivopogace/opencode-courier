import { envelope } from "../kernel/protocol.js"
import { claim } from "../platform/bounded.js"
import { undoOnFailure } from "../platform/undo.js"
import type { EventModule, EventType, HostEvent } from "../platform/events.js"
import { allEntries, lineage, nameOfSession } from "../tree/index.js"
import { reportForm, reportFormSettled, type FormCreated, type FormSettled } from "./form.js"
import { decisionOf, isMirror, mirrorCancelled, mirrorSettled, mirrorsOf, permissionFields, reconcileMirrors, showAgain, showMirror, withdrawMirror, type Mirror, type MirrorAnswer } from "./mirror.js"
import { listEverywhere, refuseUnattended, replyForPerson, type PermissionAsked, type PermissionReplied } from "./permission.js"
import { topOf, type PersonPorts, type PersonState } from "./ports.js"
import { refusedUnattended, stopWatching, watchUnattended } from "./presence.js"
import { answerFromForm, isQuestionForm, portsThrough, questionAsked, questionCallFailed, questionCancelled, questionReplied, relayOpenQuestions } from "./question/index.js"
import { permissionNotice, permissionSettledNotice } from "./text.js"

function watchRequest(ports: PersonPorts, state: PersonState, request: PermissionAsked["data"], top: string) {
  const { presence } = state
  watchUnattended(presence, ports.now, { id: request.id, top, since: ports.now() }, () => {
    refuseUnattended(ports, (requestID) => refusedUnattended(presence, requestID), request).then(
      (refused) => (refused ? undefined : withdrawMirror(portsThrough(ports), request.id)),
      (error: unknown) => {
        presence.refused.delete(request.id)
        ports.log(`courier watch: could not refuse ${request.id}, which nobody answered: ${String(error)}`)
      },
    )
  })
}

function showRequest(ports: PersonPorts, request: PermissionAsked["data"], top: string, title: string) {
  const forms = portsThrough(ports)
  if (!forms) return undefined
  const asker = { title, sessionID: request.sessionID }
  return showMirror(forms, { id: request.id, asks: "permission", top, ...asker, fields: permissionFields(asker, request) })
}

export async function reportAsked(ports: PersonPorts, state: PersonState, event: PermissionAsked) {
  if (!claim(state.seen, event.id)) return []
  const request = event.data
  const chain = await lineage(ports.storage, request.sessionID)
  if (!chain.length || state.answered.has(request.id)) return []
  watchRequest(ports, state, request, topOf(chain))
  const showing = showRequest(ports, request, topOf(chain), chain[0]!.title)
  if (!claim(state.waiting, request.id)) return []
  const startedBy = chain.length > 1 ? chain[0]!.parentID : undefined
  await undoOnFailure(
    async () => {
      await showing
      await ports.session.synthetic({
        sessionID: topOf(chain),
        text: envelope(request.sessionID, permissionNotice(chain[0]!.title, request, startedBy), { asks: "permission", request: request.id }),
        description: `${nameOfSession(chain[0]!.title, request.sessionID)} asks for permission`,
        metadata: { source: "courier", from: request.sessionID, asks: "permission", requestID: request.id, resume: false },
        delivery: "steer",
        resume: false,
      })
    },
    () => {
      state.waiting.delete(request.id)
      state.seen.delete(event.id)
    },
  )
  return [topOf(chain)]
}

export async function reportReplied(ports: PersonPorts, state: PersonState, event: PermissionReplied) {
  if (!claim(state.seen, event.id)) return []
  const { sessionID, requestID, reply } = event.data
  stopWatching(state.presence, requestID)
  await withdrawMirror(portsThrough(ports), requestID)
  const unattended = state.presence.refused.delete(requestID)
  if (!state.waiting.delete(requestID)) {
    claim(state.answered, requestID)
    return []
  }
  const chain = await lineage(ports.storage, sessionID)
  if (!chain.length) return []
  await ports.session.synthetic({
    sessionID: topOf(chain),
    text: envelope(sessionID, permissionSettledNotice(chain[0]!.title, requestID, unattended ? "unattended" : reply), {
      answered: reply,
      request: requestID,
      ...(unattended ? { unattended: "true" } : {}),
    }),
    description: `${nameOfSession(chain[0]!.title, sessionID)} no longer asks for permission`,
    metadata: { source: "courier", from: sessionID, answered: reply, requestID, ...(unattended ? { unattended: true } : {}), resume: false },
    delivery: "steer",
    resume: false,
  })
  return [topOf(chain)]
}

export async function relayPending(ports: PersonPorts, state: PersonState) {
  const sessions = new Set((await allEntries(ports.storage)).map((entry) => entry.sessionID))
  const domains = [...ports.permissions()]
  const relay = async (sessionID: string) => {
    const listed = (await listEverywhere(domains, sessionID)).flatMap((found) => found.requests)
    await Promise.all(listed.map((request) => reportAsked(ports, state, { id: `pending:${request.id}`, data: request })))
  }
  await Promise.all([...sessions].map(relay))
}

const TURN_ENDS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const satisfies readonly EventType[]

const PERSON_TYPES = [
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.tool.failed",
  "session.deleted",
  ...TURN_ENDS,
] as const satisfies readonly EventType[]

type QuestionForm = Parameters<typeof questionAsked>[1]

type CallFailed = { readonly data: Parameters<typeof questionCallFailed>[1] }

function failedCall(ports: PersonPorts, event: CallFailed) {
  const questions = portsThrough(ports)
  return questions && questionCallFailed(questions, event.data)
}

async function passOn(ports: PersonPorts, mirror: Mirror, answer: MirrorAnswer) {
  const { ask } = mirror
  if (ask.asks === "permission") {
    if (!(await replyForPerson(ports, ask, decisionOf(answer)))) await withdrawMirror(portsThrough(ports), ask.id)
    return
  }
  const questions = portsThrough(ports)
  if (!questions) throw new Error("no courier instance is loaded to pass it on")
  await answerFromForm(questions, { sessionID: ask.sessionID, requestID: ask.id, answer })
}

async function mirrorAnswered(ports: PersonPorts, mirror: Mirror, answer: MirrorAnswer) {
  try {
    await passOn(ports, mirror, answer)
  } catch (error) {
    ports.log(`courier form: could not pass on the answer to ${mirror.ask.id} of ${mirror.ask.sessionID}, so its form is shown again: ${String(error)}`)
    const forms = portsThrough(ports)
    if (forms) await showAgain(forms, mirror)
  }
}

async function requestsGone(ports: PersonPorts, state: PersonState, sessionID: string) {
  const held = mirrorsOf(sessionID).filter((mirror) => mirror.ask.asks === "permission" && mirror.ask.sessionID === sessionID)
  if (!held.length) return
  const listed = await listEverywhere([...ports.permissions()], sessionID)
  if (listed.some((found) => "error" in found)) return
  const pending = new Set(listed.flatMap((found) => found.requests.map((request) => request.id)))
  const gone = held.filter(({ ask }) => !pending.has(ask.id))
  for (const { ask } of gone) {
    stopWatching(state.presence, ask.id)
    state.waiting.delete(ask.id)
  }
  await Promise.all(gone.map(({ ask }) => withdrawMirror(portsThrough(ports), ask.id)))
}

async function sessionDeleted(ports: PersonPorts, state: PersonState, sessionID: string) {
  const held = mirrorsOf(sessionID)
  for (const { ask } of held) if (ask.asks === "permission") stopWatching(state.presence, ask.id)
  await Promise.all(held.map(({ ask }) => withdrawMirror(portsThrough(ports), ask.id)))
}

function routeCreated(ports: PersonPorts, state: PersonState, event: FormCreated) {
  if (isMirror(event.data.form)) return undefined
  if (!isQuestionForm(event.data.form)) return reportForm(ports, state, event)
  const questions = claim(state.seen, event.id) ? portsThrough(ports) : undefined
  return questions && questionAsked(questions, event.data.form as unknown as QuestionForm)
}

async function routeSettled(ports: PersonPorts, state: PersonState, event: FormSettled & { readonly data: { readonly answer?: Readonly<Record<string, unknown>> } }) {
  const mirror = state.seen.has(event.id) ? undefined : await mirrorSettled(event.data.id, event.data.sessionID)
  if (mirror) {
    claim(state.seen, event.id)
    if (event.type === "form.replied") return mirrorAnswered(ports, mirror, event.data.answer ?? {})
    return mirrorCancelled(portsThrough(ports), mirror, event.data.id)
  }
  const questions = state.seen.has(event.id) ? undefined : portsThrough(ports)
  const reported = reportFormSettled(ports, state, event)
  if (!questions) return reported
  return Promise.all([reported, event.type === "form.replied" ? questionReplied(questions, event.data) : questionCancelled(questions, event.data)])
}

function routePerson(ports: PersonPorts, state: PersonState, event: HostEvent) {
  if (event.type === "permission.asked") return reportAsked(ports, state, event as unknown as PermissionAsked)
  if (event.type === "permission.replied") return reportReplied(ports, state, event as unknown as PermissionReplied)
  if (event.type === "form.created") return routeCreated(ports, state, event as unknown as FormCreated)
  if (event.type === "form.replied" || event.type === "form.cancelled") return routeSettled(ports, state, event as unknown as FormSettled)
  if (event.type === "session.tool.failed") return failedCall(ports, event as unknown as CallFailed)
  const sessionID = (event.data as { sessionID?: unknown } | undefined)?.sessionID
  if (typeof sessionID !== "string") return undefined
  if (event.type === "session.deleted") return sessionDeleted(ports, state, sessionID)
  if ((TURN_ENDS as readonly string[]).includes(event.type)) return requestsGone(ports, state, sessionID)
  return undefined
}

async function relayOpen(ports: PersonPorts, state: PersonState) {
  const questions = portsThrough(ports)
  await Promise.all([
    relayPending(ports, state).catch((error: unknown) => ports.log(`courier watch: could not relay pending requests: ${String(error)}`)),
    questions && relayOpenQuestions(questions).catch((error: unknown) => ports.log(`courier watch: could not relay open questions: ${String(error)}`)),
  ])
  if (questions) await reconcileMirrors(questions, (mirror, answer) => mirrorAnswered(ports, mirror, answer))
}

export function personEvents(state: PersonState): EventModule<PersonPorts> {
  return {
    types: PERSON_TYPES,
    handle: (ports, event) => routePerson(ports, state, event),
    subscribed: (ports) => relayOpen(ports, state),
  }
}
