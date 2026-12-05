import { hub, sharedState } from "../../src/platform/hub.js"
import type { SpawnGate } from "../../src/tree/ports.js"
import { mirrors } from "../../src/person/mirror.js"
import { shared as questions } from "../../src/person/question/shared.js"

export function resetHub() {
  sharedState<SpawnGate>("spawning", () => ({ reserved: new Set(), turn: Promise.resolve() })).reserved.clear()
  sharedState("inbox", () => new Map<string, string>()).clear()
  sharedState("formsShown", () => new Map<string, unknown>()).clear()
  sharedState("terminals", () => new Map<string, number>()).clear()
  hub.claimed.clear()
  hub.watched.seen.clear()
  hub.watched.waiting.clear()
  hub.watched.answered.clear()
  hub.forms.told.clear()
  hub.forms.settled.clear()
  questions.questions.clear()
  questions.forms.clear()
  questions.calls.clear()
  questions.noticed.clear()
  questions.passing.clear()
  questions.answered.clear()
  questions.loaded.clear()
  mirrors.asks.clear()
  mirrors.forms.clear()
}
