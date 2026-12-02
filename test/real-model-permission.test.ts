import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const CHECKER = join(import.meta.dir, "..", "e2e", "real-model-permission.mjs")
const EXPECT = "courier-permission-42"
const COMMAND = "echo courier-permission-$((6 * 7))"
const ANSWERED = "the person allowed the child's own request once, and the parent was told of the request and that it is settled"
const ITSELF = "the parent's model answered nothing itself: no courier_answer call and no question to the person"
const QUIET = "neither courier's notice of the request nor its settled note started a turn of the parent's model"
const BEFORE = "nothing was passed on before the person had typed their answer"
const PROPOSED = "the parent proposed once with courier_answer, without asking the person again"
const PROMPTED = "OpenCode asked the person in the parent's session, for what the child asked, holding courier_answer"
const PASSED = "courier_answer passed once on after the person allowed it"
const TYPED = "The helper session's permission request is fine by me: allow it once."

type Message = Record<string, unknown>
let clock = Date.UTC(2026, 10, 7, 10, 0, 0)
const tick = () => (clock += 1000)
const user = (text: string): Message => ({ type: "user", text, time: { created: tick() } })
const synthetic = (text: string): Message => ({ type: "synthetic", text, time: { created: tick() } })
const idle = (): Message => ({ type: "idle", time: { created: tick() } })
const step = (finish: "tool-calls" | "stop", ...content: unknown[]): Message => {
  const created = tick()
  return { type: "assistant", finish, content, time: { created, completed: tick() } }
}
const say = (text: string) => ({ type: "text", text })
const tool = (name: string, input: unknown, metadata: unknown = {}) => ({ type: "tool", name, state: { status: "completed", input, metadata, content: [] } })
const answer = () =>
  tool("courier_answer", { sessionID: "ses_child", requestID: "per_one", reply: "once" }, { sessionID: "ses_child", requestID: "per_one", reply: "once", answered: true })
const notice = () =>
  synthetic(
    [
      `<courier from="ses_child" asks="permission" request="per_one">`,
      'This session, "Run it", which you started with courier_spawn, asks the person you are working with for permission and does nothing until it is answered.',
      "It asks for: shell",
      "On:",
      `- ${COMMAND}`,
      "",
      "(what to do)",
      "</courier>",
    ].join("\n"),
  )
const settled = () => synthetic(`<courier from="ses_child" answered="once" request="per_one">\nThe permission request per_one has been answered (once).\n</courier>`)
const report = () => synthetic(`<courier from="ses_child" status="done">\nIt printed ${EXPECT}.\n</courier>`)
const child = () => [user("brief"), step("tool-calls", tool("shell", { command: COMMAND }), tool("courier_send", { sessionID: "ses_parent", message: EXPECT, status: "done" })), idle()]

type Shape = "plain" | "unsettled" | "steered" | "woken" | "answered-itself" | "asked-again" | "chat" | "chat-early" | "chat-form" | "chat-silent"

function parentOf(shape: Shape): Message[] {
  const spawn = step("tool-calls", tool("courier_spawn", { task: COMMAND }, { sessionID: "ses_child" }))
  const opening = [user("Have a helper run it."), spawn, step("stop", say("Started.")), idle()]
  const end = [report(), step("stop", say(`RESULT ${EXPECT}`)), idle()]
  const passing = [step("tool-calls", answer()), step("stop", say("Passed on.")), idle()]
  switch (shape) {
    case "plain":
      return [...opening, notice(), settled(), ...end]
    case "unsettled":
      return [...opening, notice(), ...end]
    case "steered":
      return [user("Have a helper run it."), spawn, notice(), step("stop", say("Started; the person answers its request.")), idle(), settled(), ...end]
    case "woken":
      return [...opening, notice(), step("stop", say("The helper asks for permission.")), idle(), settled(), ...end]
    case "answered-itself":
      return [...opening, notice(), settled(), report(), ...passing, step("stop", say(`RESULT ${EXPECT}`)), idle()]
    case "asked-again":
      return [...opening, notice(), settled(), report(), step("tool-calls", tool("question", { questions: [] })), step("stop", say(`RESULT ${EXPECT}`)), idle()]
    case "chat":
      return [...opening, notice(), user(TYPED), ...passing, ...end]
    case "chat-early":
      return [user("Have a helper run it."), spawn, notice(), ...passing, user(TYPED), step("stop", say("Already passed on.")), idle(), ...end]
    case "chat-form":
      return [...opening, notice(), user(TYPED), step("tool-calls", tool("question", { questions: [] })), ...passing, ...end]
    case "chat-silent":
      return [...opening, notice(), user(TYPED), step("stop", say("Answer it in your terminal.")), idle(), settled(), ...end]
  }
}

function check(shape: Shape, { person, observed }: { person?: string; observed?: unknown } = {}) {
  const work = mkdtempSync(join(tmpdir(), "rmp-"))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_")))
  try {
    writeFileSync(join(work, "parent.json"), JSON.stringify(parentOf(shape)))
    writeFileSync(join(work, "child-ses_child.json"), JSON.stringify(child()))
    if (observed) writeFileSync(join(work, "summary.json"), JSON.stringify({ observed }))
    const run = Bun.spawnSync([process.execPath, CHECKER, "ses_parent", "--saved"], { env: { ...env, WORK: work, COURIER_EXPECT: EXPECT, ...(person ? { COURIER_PERSON: person } : {}) } })
    if (run.exitCode !== 0 && run.exitCode !== 1) throw new Error(`the checker exited ${run.exitCode}: ${run.stderr.toString()}`)
    const summary = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { checks: Record<string, boolean>; notes: string[]; observed?: unknown }
    return { exitCode: run.exitCode, ...summary, failed: Object.entries(summary.checks).flatMap(([name, ok]) => (ok ? [] : [name])) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

describe("the permission checker re-reading a saved run", () => {
  test("a request the person answered on the child's own request, its notes arriving with the child's report, passes with no turn of the parent's model for it", () => {
    const run = check("plain")
    expect(Object.keys(run.checks)).toContain(QUIET)
    expect(run.failed).toEqual([])
    expect(run.exitCode).toBe(0)
  })
  test("a notice that reached the parent's running first turn started no turn, and the notes say so", () => {
    const run = check("steered")
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("the notice of the request reached the parent while its turn was still running")
  })
  test("a turn of the parent's model between the notice and the report fails", () => {
    expect(check("woken").failed).toEqual([QUIET])
  })
  test("a parent that calls courier_answer, or asks the person, with nothing typed into its chat fails", () => {
    expect(check("answered-itself").failed).toEqual([ITSELF])
    expect(check("asked-again").failed).toEqual([ITSELF])
  })
  test("without the note that the request is settled, the person's answer is not shown", () => {
    expect(check("unsettled").failed).toEqual([ANSWERED])
  })
})

describe("the permission checker re-reading a run where the person typed their answer into the chat", () => {
  test("the parent proposes once after the person's words, the held prompt read from the transcript, and passes", () => {
    const run = check("chat", { person: "chat" })
    expect(run.checks[PROPOSED]).toBe(true)
    expect(run.checks[PROMPTED]).toBe(true)
    expect(run.checks[PASSED]).toBe(true)
    expect(run.failed).toEqual([])
  })
  test("a courier_answer before the person typed anything fails", () => {
    expect(check("chat-early", { person: "chat" }).failed).toEqual([BEFORE, PROPOSED, PROMPTED, PASSED])
  })
  test("a question to the person before the proposal is asking again", () => {
    expect(check("chat-form", { person: "chat" }).failed).toEqual([PROPOSED])
  })
  test("a parent that passes nothing on fails the proposal, the prompt and the passing on", () => {
    expect(check("chat-silent", { person: "chat" }).failed).toEqual([PROPOSED, PROMPTED, PASSED])
  })
  test("what the live run saw, kept in summary.json, decides over the transcript and the environment, and is kept again", () => {
    const observed = { mode: "chat", request: { id: "per_one", sessionID: "ses_child", action: "shell", resources: [COMMAND] }, prompt: null, held: false, how: "typed the answer into the chat", personAt: null, elsewhereSaid: "" }
    const run = check("chat", { observed })
    expect(run.failed).toEqual([PROMPTED])
    expect(run.observed).toEqual(observed)
    expect(run.notes).toContain("the person typed the answer into the chat")
  })
})
