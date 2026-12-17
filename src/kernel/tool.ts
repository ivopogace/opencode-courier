import type { Plugin } from "@opencode/plugin"
import { obj } from "../platform/json.js"
import { describeFailure } from "./protocol.js"

export type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

export const rethrow =
  (tool: string) =>
  (error: unknown): never => {
    throw describeFailure(tool, error)
  }

const STOPS: ReadonlySet<unknown> = new Set(["Permission.DeclinedError", "Permission.CancelledError"])

export const isDeclined = (error: unknown) => STOPS.has(obj(error)._tag)

export const rethrowUnlessDeclined =
  (tool: string) =>
  (error: unknown): never => {
    if (isDeclined(error)) throw error
    throw describeFailure(tool, error)
  }
