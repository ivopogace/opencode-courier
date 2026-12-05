import { personEvents } from "../../src/person/events.js"
import type { PermissionAsked } from "../../src/person/permission.js"
import { joinRelay } from "../../src/person/question/shared.js"
import type { QuestionPorts } from "../../src/person/question/types.js"
import { childStore } from "../../src/tree/store.js"
import { fakeClock } from "./clock.js"
import { child, fakePorts, fresh, request } from "./events.js"

type FormState = { status: "pending" } | { status: "answered"; answer: Record<string, unknown> } | { status: "cancelled"; message?: string }

interface Shown {
  readonly info: { readonly id: string; readonly sessionID: string; readonly title: string; readonly metadata?: Record<string, unknown>; readonly fields: ReadonlyArray<any> }
  state: FormState
}

const tagged = (message: string, tag: string) => Object.assign(new Error(message), { _tag: tag })

export function formHost(publish: (event: { id: string; type: string; data: unknown }) => void) {
  const forms = new Map<string, Shown>()
  const failing: { create?: Error; cancel?: Error; get?: Error } = {}
  const calls: string[] = []
  let made = 0
  let events = 0
  const emit = (type: string, data: unknown) => publish({ id: `evt_form_${++events}`, type, data })
  const owned = (sessionID: string, formID: string) => {
    const form = forms.get(formID)
    if (form?.info.sessionID !== sessionID) throw tagged(`Form not found: ${formID}`, "Form.NotFoundError")
    return form
  }
  const pending = (sessionID: string, formID: string) => {
    const form = owned(sessionID, formID)
    if (form.state.status !== "pending") throw tagged(`Form already settled: ${formID}`, "Form.AlreadySettledError")
    return form
  }
  const show = (sessionID: string, info: { title: string; metadata?: Record<string, unknown>; fields: ReadonlyArray<any> }) => {
    const shown = { id: `frm_${++made}`, sessionID, ...info }
    forms.set(shown.id, { info: shown, state: { status: "pending" } })
    emit("form.created", { form: shown })
    return shown
  }
  const form = {
    create: async ({ sessionID, ...info }: { sessionID: string; title: string; metadata?: Record<string, unknown>; fields: ReadonlyArray<any> }) => {
      calls.push(`create ${sessionID}`)
      if (failing.create) throw failing.create
      return show(sessionID, info)
    },
    list: async ({ sessionID }: { sessionID: string }) =>
      [...forms.values()].filter((one) => one.state.status === "pending" && one.info.sessionID === sessionID).map((one) => one.info),
    get: async ({ sessionID, formID }: { sessionID: string; formID: string }) => {
      if (failing.get) throw failing.get
      const found = owned(sessionID, formID)
      return { ...found.info, state: found.state }
    },
    reply: async ({ sessionID, formID, answer }: { sessionID: string; formID: string; answer: Record<string, unknown> }) => {
      pending(sessionID, formID).state = { status: "answered", answer }
      emit("form.replied", { id: formID, sessionID, answer })
    },
    cancel: async ({ sessionID, formID, message }: { sessionID: string; formID: string; message?: string }) => {
      calls.push(`cancel ${formID}`)
      if (failing.cancel) throw failing.cancel
      pending(sessionID, formID).state = { status: "cancelled", ...(message === undefined ? {} : { message }) }
      emit("form.cancelled", { id: formID, sessionID })
    },
  }
  return {
    forms,
    failing,
    calls,
    form,
    show,
    waitingIn: (sessionID: string) => [...forms.values()].filter((one) => one.state.status === "pending" && one.info.sessionID === sessionID).map((one) => one.info),
    stateOf: (formID: string) => forms.get(formID)?.state,
    lose: (formID: string) => void forms.delete(formID),
    settleQuietly: (formID: string, state: FormState) => void (forms.get(formID)!.state = state),
  }
}

export type FormHost = ReturnType<typeof formHost>

export const question = [
  { question: "Which greeting?", header: "Greeting", options: ["Hello", "Hi"].map((label) => ({ label, description: `Say ${label}` })) },
]

export const questionForm = {
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg", id: "call_1" } },
  fields: [
    {
      key: "q0",
      title: "Greeting",
      description: "Which greeting?",
      type: "string",
      options: ["Hello", "Hi"].map((label) => ({ value: label, label, description: `Say ${label}` })),
      custom: true,
    },
  ],
}

export async function topForms(pending: PermissionAsked["data"][] = [{ ...request }]) {
  const time = fakeClock()
  const fake = fakePorts([], pending)
  fake.time.now = time.now
  const state = fresh(time.clock)
  const events = personEvents(state)
  const handling: Promise<unknown>[] = []
  const errors: string[] = []
  const reach = { events: true }
  const handle = (event: { id: string; type: string; data: unknown }) => {
    const handled = Promise.resolve()
      .then(() => events.handle!(fake.ports, event as never))
      .catch((error: unknown) => void errors.push(String(error)))
    handling.push(handled)
    return handled
  }
  const host = formHost((event) => {
    if (reach.events) void handle(event)
  })
  let ids = 0
  fake.times.set("ses_child", { updated: 3, busy: 2 })
  const questions: QuestionPorts = {
    storage: fake.ports.storage as unknown as QuestionPorts["storage"],
    session: { synthetic: fake.ports.session.synthetic, form: host.form, get: fake.ports.session.get } as unknown as QuestionPorts["session"],
    now: time.now,
    timing: { closingGraceMs: 30_000, passingWaitMs: 30_000, relayWaitMs: 30_000 },
    newID: () => `question_${++ids}`,
    presence: state.presence,
    log: (message) => void fake.logged.push(message),
  }
  const leave = joinRelay(questions)
  await childStore(fake.ports.storage).record(child())
  const flush = async () => {
    for (let turn = 0; turn < 5; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      await Promise.all(handling)
    }
  }
  return { ...fake, state, events, host, handle, questions, clock: time, flush, errors, reach, leave }
}
