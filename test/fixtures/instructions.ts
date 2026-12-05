import type { Instructions } from "../../src/tree/ports.js"

export function fakeInstructions(entries = new Map<string, Map<string, unknown>>(), calls: string[] = [], withValue = false) {
  const instructions = {
    entry: {
      put: async ({ sessionID, key, value }: { sessionID: string; key: string; value: unknown }) => {
        calls.push(withValue ? `put ${sessionID} ${key}: ${String(value)}` : `put ${sessionID} ${key}`)
        entries.set(sessionID, new Map(entries.get(sessionID)).set(key, value))
      },
      list: async ({ sessionID }: { sessionID: string }) => {
        calls.push(`list ${sessionID}`)
        return [...(entries.get(sessionID) ?? [])].map(([key, value]) => ({ key, value }))
      },
      remove: async ({ sessionID, key }: { sessionID: string; key: string }) => {
        calls.push(`remove ${sessionID} ${key}`)
        entries.get(sessionID)?.delete(key)
      },
    },
  }
  return { instructions, entries, calls }
}

export const withInstructions = () => ({ instructions: fakeInstructions().instructions }) as unknown as Instructions
