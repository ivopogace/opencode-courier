import type { Plugin } from "@opencode/plugin"
import { SEEN_MAX, setBounded } from "../platform/bounded.js"
import { sharedState } from "../platform/hub.js"
import { isNotFound, obj, str } from "../platform/json.js"
import { nameOfSession } from "../tree/index.js"

type SessionForms = Plugin.Context["session"]["form"]

export type MirrorFields = Parameters<SessionForms["create"]>[0]["fields"]

type MirrorField = MirrorFields[number]

export type MirrorAnswer = Readonly<Record<string, unknown>>

export interface MirrorPorts {
  readonly session: { readonly form: Pick<SessionForms, "create" | "get" | "cancel"> }
  readonly log: (message: string) => void
}

export const MIRROR_KIND = "question"

export const MIRROR_SOURCE = "courier"

export const WITHDRAWN = "Courier withdrew this form: what it asked is settled."

export interface MirrorAsk {
  readonly id: string
  readonly asks: "permission" | "question"
  readonly top: string
  readonly sessionID: string
  readonly title: string
  readonly fields: MirrorFields
  readonly stopped?: boolean
}

export interface Mirror {
  readonly ask: MirrorAsk
  formID?: string
  showing?: Promise<void>
  dismissed?: true
  unshown?: true
  gone?: true
}

interface MirrorState {
  readonly asks: Map<string, Mirror>
  readonly forms: Map<string, string>
}

export const mirrors = sharedState<MirrorState>("mirrors", () => ({ asks: new Map(), forms: new Map() }))

export function isMirror(form: { readonly metadata?: unknown }) {
  const metadata = obj(form.metadata)
  return metadata.source === MIRROR_SOURCE && metadata.kind === MIRROR_KIND && typeof metadata.requestID === "string"
}

const MAX_TEXT = 300

const clip = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text)

const nameOf = (ask: Pick<MirrorAsk, "title" | "sessionID">) => nameOfSession(ask.title.replace(/\s+/g, " ").trim(), ask.sessionID)

export const mirrorTitle = (ask: Pick<MirrorAsk, "title" | "sessionID" | "asks">) =>
  `courier · ${clip(nameOf(ask))} ${ask.asks === "permission" ? "asks permission" : "asks"}`

export const DECISION = "decision"

export const ONCE = "once"

export const REJECT = "reject"

export function permissionFields(
  asker: Pick<MirrorAsk, "title" | "sessionID">,
  request: { readonly action: string; readonly resources: ReadonlyArray<string>; readonly message?: string },
): MirrorFields {
  const what = request.resources.length ? `${request.action} ${request.resources.join(", ")}` : request.action
  const note = request.message ? ` (${request.message})` : ""
  return [
    {
      key: DECISION,
      type: "string",
      title: "Permission",
      description: `${clip(nameOf(asker))} asks permission: ${clip(what)}${clip(note)}. Your own answer rejects it with that reason.`,
      options: [
        { value: ONCE, label: "Allow once", description: "The session carries on with it" },
        { value: REJECT, label: "Reject", description: "The session's call fails and it carries on" },
      ],
      custom: true,
      required: true,
    },
  ]
}

export interface MirroredPrompt {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly multiple?: boolean
}

export function questionFields(asker: Pick<MirrorAsk, "title" | "sessionID">, questions: ReadonlyArray<MirroredPrompt>): MirrorFields {
  const fields = questions.map((prompt, index): MirrorField => {
    const options = prompt.options.map((option) => ({
      value: option.label,
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    }))
    const shared = { key: `q${index}`, title: prompt.header, description: `${clip(nameOf(asker))} asks: ${prompt.question}`, custom: true }
    return prompt.multiple ? { ...shared, type: "multiselect", options } : { ...shared, type: "string", options }
  })
  return [fields[0]!, ...fields.slice(1)]
}

export function decisionOf(answer: MirrorAnswer | undefined): { readonly decision: "once" } | { readonly decision: "reject"; readonly message?: string } {
  const given = str(answer?.[DECISION])?.trim() ?? ""
  if (given === ONCE) return { decision: "once" }
  return given && given !== REJECT ? { decision: "reject", message: given } : { decision: "reject" }
}

const settledAlready = (error: unknown) => isNotFound(error) || (str(obj(error)._tag)?.includes("AlreadySettled") ?? false)

function cancel(ports: MirrorPorts, top: string, formID: string) {
  return ports.session.form.cancel({ sessionID: top, formID, message: WITHDRAWN }).then(
    () => undefined,
    (error: unknown) => {
      if (!settledAlready(error)) ports.log(`courier form: could not withdraw ${formID} from ${top}: ${String(error)}`)
    },
  )
}

function create(ports: MirrorPorts, mirror: Mirror) {
  const { ask } = mirror
  const showing: Promise<void> = Promise.resolve()
    .then(() =>
      ports.session.form.create({
        sessionID: ask.top,
        title: mirrorTitle(ask),
        metadata: {
          kind: MIRROR_KIND,
          source: MIRROR_SOURCE,
          asks: ask.asks,
          from: ask.sessionID,
          requestID: ask.id,
          ...(ask.stopped ? { stopped: true } : {}),
        },
        fields: ask.fields,
      }),
    )
    .then(
      (form) => {
        if (mirror.gone) return cancel(ports, ask.top, form.id)
        mirror.formID = form.id
        mirrors.forms.set(form.id, ask.id)
        return undefined
      },
      (error: unknown) => ports.log(`courier form: could not show ${ask.id} of ${ask.sessionID} in ${ask.top}: ${String(error)}`),
    )
    .finally(() => {
      if (mirror.showing === showing) mirror.showing = undefined
    })
  mirror.showing = showing
  return showing
}

export function showMirror(ports: MirrorPorts, ask: MirrorAsk) {
  const known = mirrors.asks.get(ask.id)
  if (known) return known.showing ?? Promise.resolve()
  const mirror: Mirror = { ask }
  setBounded(mirrors.asks, ask.id, mirror, SEEN_MAX)
  return create(ports, mirror)
}

export function showAgain(ports: MirrorPorts, mirror: Mirror) {
  if (mirrors.asks.get(mirror.ask.id) !== mirror || mirror.formID !== undefined || mirror.showing) return mirror.showing ?? Promise.resolve()
  mirror.dismissed = undefined
  mirror.unshown = undefined
  return create(ports, mirror)
}

export async function withdrawMirror(ports: MirrorPorts | undefined, askID: string) {
  const mirror = mirrors.asks.get(askID)
  if (!mirror) return
  mirrors.asks.delete(askID)
  mirror.gone = true
  await mirror.showing
  const formID = mirror.formID
  if (formID === undefined) return
  mirror.formID = undefined
  mirrors.forms.delete(formID)
  if (ports) await cancel(ports, mirror.ask.top, formID)
}

export const mirrorsOf = (sessionID: string) => [...mirrors.asks.values()].filter((mirror) => mirror.ask.sessionID === sessionID || mirror.ask.top === sessionID)

async function shownIn(top: string) {
  await Promise.all([...mirrors.asks.values()].flatMap((mirror) => (mirror.ask.top === top && mirror.showing ? [mirror.showing] : [])))
}

export async function mirrorSettled(formID: string, top: string) {
  await shownIn(top)
  const askID = mirrors.forms.get(formID)
  if (askID === undefined) return undefined
  mirrors.forms.delete(formID)
  const mirror = mirrors.asks.get(askID)
  if (mirror?.formID !== formID) return undefined
  mirror.formID = undefined
  return mirror
}

export async function mirrorCancelled(ports: MirrorPorts | undefined, mirror: Mirror, formID: string) {
  const found = ports && (await read(ports, mirror.ask.top, formID))
  if (found?.status === "cancelled" && found.message !== undefined) mirror.unshown = true
  else mirror.dismissed = true
}

export const isMirrored = (askID: string) => {
  const mirror = mirrors.asks.get(askID)
  return mirror !== undefined && (mirror.formID !== undefined || mirror.showing !== undefined || mirror.dismissed === true)
}

type Read =
  | { readonly status: "pending" | "gone" }
  | { readonly status: "cancelled"; readonly message?: string }
  | { readonly status: "answered"; readonly answer: MirrorAnswer }

function read(ports: MirrorPorts, top: string, formID: string) {
  return ports.session.form.get({ sessionID: top, formID }).then(
    ({ state }): Read => {
      if (state.status === "answered") return { status: "answered", answer: state.answer }
      if (state.status === "cancelled") return { status: "cancelled", ...(state.message === undefined ? {} : { message: state.message }) }
      return { status: "pending" }
    },
    (error: unknown): Read | undefined => (isNotFound(error) ? { status: "gone" } : undefined),
  )
}

async function reconcile(ports: MirrorPorts, mirror: Mirror, replied: (mirror: Mirror, answer: MirrorAnswer) => Promise<unknown>) {
  if (mirror.showing || mirror.dismissed) return
  const formID = mirror.formID
  if (formID !== undefined) {
    const found = await read(ports, mirror.ask.top, formID)
    if (!found || found.status === "pending" || mirror.formID !== formID) return
    mirror.formID = undefined
    mirrors.forms.delete(formID)
    if (found.status === "answered") return replied(mirror, found.answer)
  }
  return showAgain(ports, mirror)
}

export async function reconcileMirrors(ports: MirrorPorts, replied: (mirror: Mirror, answer: MirrorAnswer) => Promise<unknown>) {
  await Promise.all(
    [...mirrors.asks.values()].map((mirror) =>
      reconcile(ports, mirror, replied).catch((error: unknown) => ports.log(`courier form: could not look at the form of ${mirror.ask.id} again: ${String(error)}`)),
    ),
  )
}
