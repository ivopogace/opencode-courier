import type { Plugin } from "@opencode/plugin"
import type { Storage } from "../../platform/storage.js"
import type { Presence } from "../presence.js"

type Context = Plugin.Context

export interface Prompt {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly multiple?: boolean
}

export type Answers = string[][]

export interface Asked {
  readonly requestID: string
  readonly sessionID: string
  readonly top: string
  readonly title: string
  readonly startedBy?: string
  readonly questions: ReadonlyArray<Prompt>
  readonly askedAt: number
}

export type Elsewhere =
  | { readonly by: "child"; readonly answers: Answers; readonly via?: "inbox" }
  | { readonly by: "dismissed" }
  | { readonly by: "failed"; readonly error: string }
  | { readonly by: "unattended" }

export type Outcome = { readonly answers: Answers } | { readonly unattended: true }

export interface Question extends Asked {
  formID?: string
  tool?: string
  call?: (outcome: Outcome) => Promise<boolean>
  relaying?: Promise<boolean>
  settling?: Promise<void>
  unwatch?: () => void
}

export interface QuestionTiming {
  readonly closingGraceMs: number
  readonly passingWaitMs: number
  readonly relayWaitMs: number
}

export type SessionForms = Context["session"]["form"]

export type QuestionForm = Awaited<ReturnType<SessionForms["list"]>>[number]

export type FormAnswer = Parameters<SessionForms["reply"]>[0]["answer"]

export type FormState = Awaited<ReturnType<SessionForms["get"]>>["state"]

export interface QuestionPorts {
  readonly storage: Storage
  readonly session: Pick<Context["session"], "synthetic" | "form" | "get">
  readonly now: () => number
  readonly timing: QuestionTiming
  readonly newID: () => string
  readonly presence: Presence
  readonly log: (message: string) => void
}

export interface QuestionState {
  readonly questions: Map<string, Question>
  readonly forms: Map<string, string>
  readonly calls: Map<string, string>
  readonly noticed: Set<string>
  readonly passing: Map<string, Promise<unknown>>
  readonly answered: Set<string>
  readonly loaded: Set<QuestionPorts>
}
