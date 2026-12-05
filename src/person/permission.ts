import type { Plugin } from "@opencode/plugin"
import { describeFailure } from "../kernel/protocol.js"
import { REJECTED, refusedText, UNATTENDED } from "./text.js"
import { answeringTop, type Pending, type RosterStorage } from "../tree/index.js"

export const REPLIES = ["once", "always", "reject"] as const
export type Reply = (typeof REPLIES)[number]

export const PROPOSALS = ["once", "reject"] as const
export type Proposal = (typeof PROPOSALS)[number]

export interface PermissionRequest {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly save?: ReadonlyArray<string>
  readonly message?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface PermissionAnswered {
  readonly sessionID: string
  readonly requestID: string
  readonly reply: Reply
  readonly answered: boolean
}

type Context = Plugin.Context

export type Permissions = Pick<Context["permission"], "list" | "reply">

export type Assert = Context["permission"]["assert"]

export interface PermissionAsked {
  readonly id: string
  readonly data: PermissionRequest
}

export interface PermissionReplied {
  readonly id: string
  readonly data: { readonly sessionID: string; readonly requestID: string; readonly reply: Reply }
}

export type Waiting = Set<string>

export interface AnswerPorts {
  readonly storage: RosterStorage
  readonly permissions: () => Iterable<Permissions>
  readonly assert: Assert
}

export interface AnswerCall {
  readonly messageID: string
  readonly callID: string
}

export interface AnswerInput {
  readonly sessionID: string
  readonly requestID: string
  readonly reply: string
  readonly message?: string
  readonly call?: AnswerCall
}

export function listEverywhere<D extends Pick<Permissions, "list">>(permissions: Iterable<D>, sessionID: string) {
  return Promise.all(
    [...permissions].map((domain) =>
      domain.list({ sessionID }).then(
        (requests) => ({ domain, requests: requests.filter((request) => request.sessionID === sessionID) }),
        (error: unknown) => ({ domain, requests: [], error }),
      ),
    ),
  )
}

export async function asksPermission(ports: { readonly permissions: () => Iterable<Pick<Permissions, "list">> }, sessionID: string) {
  return (await listEverywhere([...ports.permissions()], sessionID)).some((found) => found.requests.length > 0)
}

async function locate(ports: Pick<AnswerPorts, "permissions">, sessionID: string, requestID: string) {
  const listed = await listEverywhere(ports.permissions(), sessionID)
  for (const { domain, requests } of listed) {
    const request = requests.find((item) => item.id === requestID)
    if (request) return { domain, request }
  }
  const failed = listed.find((item) => "error" in item)
  if (failed && "error" in failed) throw failed.error
  return undefined
}

const tagOf = (value: unknown) => (value as { _tag?: unknown } | undefined)?._tag

export { isDeclined } from "../kernel/tool.js"

function refusalOf(error: unknown) {
  if (tagOf(error) !== "Tool.Error") return undefined
  const { message, error: cause } = error as { message?: unknown; error?: unknown }
  const tag = tagOf(cause)
  if (tag !== "Permission.BlockedError" && tag !== "Permission.CorrectedError") return undefined
  return typeof message === "string" && message ? message : "not allowed"
}

async function askCaller(ports: AnswerPorts, callerID: string, request: PermissionRequest, call?: AnswerCall) {
  try {
    await ports.assert({
      sessionID: callerID,
      action: request.action,
      resources: [...request.resources],
      metadata: { source: "courier", from: request.sessionID, asks: "permission", requestID: request.id },
      ...(call ? { source: { type: "tool", messageID: call.messageID, id: call.callID } } : {}),
    })
    return undefined
  } catch (error) {
    const reason = refusalOf(error)
    if (reason === undefined) throw error
    return reason
  }
}

function proposalOf(reply: string): Proposal {
  if ((PROPOSALS as readonly string[]).includes(reply)) return reply as Proposal
  const always = reply === "always" ? ": courier_answer grants no standing rule; the person grants one where the request opens for them, in their terminal" : ""
  throw new Error(`reply must be once or reject, not "${reply}"${always}.`)
}

type Located = NonNullable<Awaited<ReturnType<typeof locate>>>

async function passOn(ports: AnswerPorts, waiting: Waiting, found: Located, reply: { sessionID: string; requestID: string; decision: Reply; message?: string }) {
  const { sessionID, requestID, decision, message } = reply
  waiting.delete(requestID)
  try {
    await found.domain.reply({ sessionID, requestID, decision, ...(message ? { message } : {}) })
  } catch (error) {
    if (await locate(ports, sessionID, requestID).catch(() => found)) {
      waiting.add(requestID)
      throw error
    }
    throw new Error(
      `${describeFailure("permission.reply", error).message}, but ${requestID} no longer waits, so it was answered, possibly by this call.`,
    )
  }
}

export async function answer(ports: AnswerPorts, waiting: Waiting, callerID: string, input: AnswerInput): Promise<PermissionAnswered> {
  const reply = proposalOf(input.reply)
  const { sessionID, requestID } = input
  await answeringTop(ports.storage, sessionID, callerID, "permission requests")
  let found = await locate(ports, sessionID, requestID)
  let refused: string | undefined
  if (found && reply === "once") {
    refused = await askCaller(ports, callerID, found.request, input.call)
    found = await locate(ports, sessionID, requestID)
  }
  if (!found) {
    waiting.delete(requestID)
    return { sessionID, requestID, reply, answered: false }
  }
  const message = refused ?? (reply === "reject" ? input.message || REJECTED : undefined)
  await passOn(ports, waiting, found, { sessionID, requestID, decision: refused === undefined ? reply : "reject", ...(message ? { message } : {}) })
  if (refused !== undefined) throw new Error(refusedText(sessionID, requestID, refused))
  return { sessionID, requestID, reply, answered: true }
}

export async function refuseUnattended(ports: Pick<AnswerPorts, "permissions">, refused: (requestID: string) => void, request: Pick<PermissionRequest, "id" | "sessionID">) {
  const found = await locate(ports, request.sessionID, request.id)
  if (!found) return false
  refused(request.id)
  await found.domain.reply({ sessionID: request.sessionID, requestID: request.id, decision: "reject", message: UNATTENDED })
  return true
}

export async function replyForPerson(
  ports: Pick<AnswerPorts, "permissions">,
  request: { readonly id: string; readonly sessionID: string },
  reply: { readonly decision: "once" } | { readonly decision: "reject"; readonly message?: string },
) {
  const found = await locate(ports, request.sessionID, request.id)
  if (!found) return false
  const message = reply.decision === "reject" ? reply.message || REJECTED : undefined
  await found.domain.reply({ sessionID: request.sessionID, requestID: request.id, decision: reply.decision, ...(message ? { message } : {}) })
  return true
}

export function passedOn(metadata: Readonly<Record<string, unknown>> | undefined) {
  const { source, asks, from, requestID } = metadata ?? {}
  if (source !== "courier" || asks !== "permission" || typeof from !== "string" || typeof requestID !== "string") return undefined
  return { sessionID: from, requestID }
}

export async function ownRequests(permissions: Iterable<Permissions>, sessionID: string) {
  const found = new Map<string, PermissionRequest>()
  for (const { requests } of await listEverywhere(permissions, sessionID)) for (const request of requests) found.set(request.id, request)
  return [...found.values()].map((request) => ({ request, passesOn: passedOn(request.metadata) }))
}

export async function pendingOf(permissions: Iterable<Permissions>, sessionID: string) {
  const found = new Map<string, Pending>()
  for (const { requests } of await listEverywhere(permissions, sessionID))
    for (const request of requests)
      found.set(request.id, {
        type: "permission",
        requestID: request.id,
        action: request.action,
        resources: [...request.resources],
        ...(request.save?.length ? { save: [...request.save] } : {}),
      })
  return [...found.values()]
}
