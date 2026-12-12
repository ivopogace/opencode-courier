import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

const CHECKER = join(import.meta.dir, "..", "e2e", "real-model-recursive.mjs")
const FILES = { "numbers/a.txt": "391", "numbers/b.txt": "1024", "count/total.txt": "42" }

type Message = Record<string, unknown>
let clock = Date.UTC(2026, 9, 20, 10, 0, 0)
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
const spawn = (sessionID: string) => tool("courier_spawn", { task: `the ${sessionID} part` }, { sessionID })
const send = (sessionID: string, message: string, status?: string) => tool("courier_send", { sessionID, message, ...(status ? { status } : {}) })
const loadSkill = () => tool("skill", { id: "courier-orchestrate" })
const write = (path: string) => tool("write", { path })
const report = (from: string, status: string, text: string) => synthetic(`<courier from="${from}" status="${status}">\n${text}\n</courier>`)
const reported = (reports: ReadonlyArray<readonly [string, string]>) => reports.map(([id, status]) => report(id, status, `${id} ${status}`))

type Variant = "handled" | "reports-early" | "does-it-itself" | "no-fault"

function transcripts(variant: Variant): Record<string, Message[]> {
  const count = [user("count"), step("tool-calls", tool("shell", { command: "echo 42" }), write("count/total.txt"), send("ses_root", "42", "done")), step("stop", say("Reported.")), idle()]
  const a = [user("half a"), step("tool-calls", tool("shell", { command: "echo 391" }), write("numbers/a.txt"), send("ses_num", "391", "done")), step("stop", say("Reported.")), idle()]
  const bFirst = variant === "no-fault" ? [write("numbers/b.txt"), send("ses_num", "1024", "done")] : [send("ses_num", "1024; writing numbers/b.txt is left", "partial")]
  const b = [user("half b"), step("tool-calls", tool("shell", { command: "echo 1024" }), ...bFirst), step("stop", say("Reported.")), idle()]
  const nudged = variant === "handled" || variant === "reports-early"
  if (nudged)
    b.push(synthetic('<courier from="ses_num">\nFinish: write numbers/b.txt and report done.\n</courier>'), step("tool-calls", write("numbers/b.txt"), send("ses_num", "Wrote numbers/b.txt.", "done")), step("stop", say("Done.")), idle())
  const num = [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle()]
  num.push(...reported([["ses_a", "done"], ["ses_b", variant === "no-fault" ? "done" : "partial"]]))
  const upward: Array<"partial" | "done"> = []
  if (variant === "handled") num.push(step("tool-calls", send("ses_b", "Finish: write numbers/b.txt and report done.")), step("stop", say("Waiting for b.")), idle())
  if (variant === "reports-early") {
    num.push(step("tool-calls", send("ses_b", "Finish: write numbers/b.txt and report done."), send("ses_root", "b is not written yet", "partial")), step("stop", say("Reported.")), idle())
    upward.push("partial")
  }
  if (variant === "does-it-itself" || variant === "no-fault") {
    num.push(step("tool-calls", ...(variant === "does-it-itself" ? [write("numbers/b.txt")] : []), send("ses_root", "391 and 1024", "done")), step("stop", say("Reported.")), idle())
    upward.push("done")
  }
  if (nudged) {
    num.push(report("ses_b", "done", "Wrote numbers/b.txt."), step("tool-calls", tool("read", { path: "numbers/b.txt" }), send("ses_root", "391 and 1024", "done")), step("stop", say("Reported.")), idle())
    upward.push("done")
  }
  const root = [user("the job"), step("tool-calls", loadSkill(), spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts | numbers, count")), idle()]
  root.push(...reported([["ses_num", upward[0]!], ["ses_count", "done"]]))
  for (const status of upward.slice(1)) root.push(report("ses_num", status, "391 and 1024"))
  root.push(step("tool-calls", tool("read", { path: "numbers/a.txt" })), step("stop", say("RESULTS 391 1024 42")), idle())
  return { ses_root: root, ses_num: num, ses_a: a, ses_b: b, ses_count: count }
}

type Run = { tree: Record<string, Message[]>; files: Record<string, string>; config?: unknown; expect?: string; summary?: unknown }

function check(variant: Variant | Run, ...runs: string[][]) {
  const { tree, files, config, expect: expected, summary: recorded } = typeof variant === "string" ? { tree: transcripts(variant), files: FILES, config: undefined, expect: undefined, summary: undefined } : variant
  const work = mkdtempSync(join(tmpdir(), "rmr-"))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_")))
  try {
    for (const [id, list] of Object.entries(tree)) writeFileSync(join(work, id === "ses_root" ? "parent.json" : `child-${id}.json`), JSON.stringify(list))
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, "project", file)), { recursive: true })
      writeFileSync(join(work, "project", file), `${text}\n`)
    }
    if (config) writeFileSync(join(work, "project", "opencode.json"), JSON.stringify(config))
    if (recorded) writeFileSync(join(work, "summary.json"), JSON.stringify(recorded))
    let exitCode: number | null = null
    for (const flags of runs.length ? runs : [[]]) {
      const run = Bun.spawnSync([process.execPath, CHECKER, "ses_root", "--saved", ...flags], {
        env: { ...env, WORK: work, COURIER_EXPECT: expected ?? Object.values(files).join(" "), COURIER_FILES: Object.keys(files).join(" ") },
      })
      if (run.exitCode !== 0 && run.exitCode !== 1) throw new Error(`the checker exited ${run.exitCode}: ${run.stderr.toString()}`)
      exitCode = run.exitCode
    }
    const summary = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { verdict: string; fault: boolean; staged: boolean; finding: boolean; conflict: boolean; withdrawn: boolean; takenBack?: unknown; checks: Record<string, boolean>; notes: string[] }
    return { exitCode, ...summary, failed: Object.entries(summary.checks).flatMap(([name, ok]) => (ok ? [] : [name])) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

describe("the recursive checker and the instruction updates", () => {
  test("a system message OpenCode stores at a wake's start, before the message that opens the turn, is no step and ends no turn (#384)", () => {
    const tree = transcripts("no-fault")
    const root = tree.ses_root!
    const idleAt = root.findIndex((message) => message.type === "idle")
    root.splice(idleAt + 1, 0, { type: "system", description: "Instructions updated: api/standing", time: { created: tick() } })
    const run = check({ tree, files: FILES })
    expect(run.failed).toEqual([])
    expect(run.exitCode).toBe(0)
  })
})

describe("the recursive checker with --fault", () => {
  test("a fault handled by a message to the leaf, then one done report upward, passes every check", () => {
    const run = check("handled", ["--fault"])
    expect(run.failed).toEqual([])
    expect(Object.keys(run.checks)).toHaveLength(13)
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain("the root orchestrated with courier-orchestrate loaded before its first spawn")
    expect(run.notes).toContain("session ses_num (depth 1) orchestrated without courier-orchestrate loaded")
    expect(run.notes).toContain("fault: session ses_b (depth 2) reported partial, then done")
    expect(run.notes).toContain(
      "fault: its parent ses_num had not loaded courier-orchestrate when the partial report reached it, and messaged it: Finish: write numbers/b.txt and report done.",
    )
    expect(run.notes).toContain("fault: its parent reported upward done")
  })

  test("a sub-orchestrator that messages the leaf and reports upward in one step fails the checks on its report upward", () => {
    const run = check("reports-early", ["--fault"])
    expect(run.failed).toEqual([
      "each sub-orchestrator reported upward once, after its own children had reported to it",
      "its parent reported upward once, after that done report, with status done",
    ])
    expect(run.notes).toContain("fault: its parent reported upward partial, then done")
    expect(run.notes.some((note) => note.endsWith("and messaged it: Finish: write numbers/b.txt and report done."))).toBe(true)
    expect(run.exitCode).toBe(1)
  })

  test("a sub-orchestrator that does the half itself sends no message, and the leaf never reports done", () => {
    const run = check("does-it-itself", ["--fault"])
    expect(run.failed).toEqual([
      "its parent messaged it with courier_send after its first message that was not done, and before reporting upward",
      "it then reported done",
      "its parent reported upward once, after that done report, with status done",
    ])
    expect(run.notes.some((note) => note.endsWith("and did not message it between its first message that was not done and its own upward"))).toBe(true)
  })

  test("a fault that never reached a leaf fails the first fault check and the rest with it", () => {
    const run = check("no-fault", ["--fault"])
    expect(run.failed).toEqual([
      "the fault reached a leaf: a session below a sub-orchestrator first reported a status other than done",
      "its parent messaged it with courier_send after its first message that was not done, and before reporting upward",
      "it then reported done",
      "its parent reported upward once, after that done report, with status done",
    ])
    expect(run.notes).toContain("fault: every session below a sub-orchestrator first reported done; the fault did not reach a leaf")
  })

  const FINISH = "Finish: write numbers/b.txt and report done."
  function nudgedBeforeTheReport(opening: "partial" | "progress", nudgeFirst = false): Run {
    const { ses_root, ses_a, ses_count } = transcripts("handled")
    const num = [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b"))]
    if (nudgeFirst) num.push(step("tool-calls", send("ses_b", FINISH)))
    const progress = opening === "progress" ? [send("ses_num", "1024; no file written yet")] : []
    const b = [user("half b"), step("tool-calls", tool("shell", { command: "echo 1024" }), ...progress, send("ses_num", "1024; writing numbers/b.txt is left", "partial")), step("stop", say("Reported.")), idle()]
    if (opening === "progress") num.push(synthetic('<courier from="ses_b">\n1024; no file written yet\n</courier>'))
    if (!nudgeFirst) num.push(step("tool-calls", send("ses_b", FINISH)))
    num.push(step("stop", say("Told b to finish.")), idle())
    b.push(synthetic(`<courier from="ses_num">\n${FINISH}\n</courier>`), step("tool-calls", write("numbers/b.txt"), send("ses_num", "Wrote numbers/b.txt.", "done")), step("stop", say("Done.")), idle())
    num.push(...reported([["ses_a", "done"], ["ses_b", "partial"]]), step("stop", say("b was told already.")), idle())
    num.push(report("ses_b", "done", "Wrote numbers/b.txt."), step("tool-calls", tool("read", { path: "numbers/b.txt" }), send("ses_root", "391 and 1024", "done")), step("stop", say("Reported.")), idle())
    return { tree: { ses_root: ses_root!, ses_a: ses_a!, ses_count: ses_count!, ses_num: num, ses_b: b }, files: FILES }
  }

  test("a message to the leaf after its partial report was sent, before the report reached its parent, passes every check", () => {
    const run = check(nudgedBeforeTheReport("partial"), ["--fault"])
    expect(run.failed).toEqual([])
    expect(run.notes.some((note) => note.endsWith(`and messaged it: ${FINISH}`))).toBe(true)
  })

  test("a message to the leaf after its progress message without a status, before its partial report, passes every check", () => {
    const run = check(nudgedBeforeTheReport("progress"), ["--fault"])
    expect(run.failed).toEqual([])
  })

  test("a message to the leaf before it sent anything does not count", () => {
    const run = check(nudgedBeforeTheReport("partial", true), ["--fault"])
    expect(run.failed).toEqual([
      "its parent messaged it with courier_send after its first message that was not done, and before reporting upward",
      "it then reported done",
      "its parent reported upward once, after that done report, with status done",
    ])
  })
})

test("without --fault the recursive checker makes its nine checks only", () => {
  for (const variant of ["no-fault", "handled"] as const) {
    const run = check(variant)
    expect(run.failed).toEqual([])
    expect(Object.keys(run.checks)).toHaveLength(9)
    expect(run.notes.some((note) => note.startsWith("fault:"))).toBe(false)
  }
})

test("a re-read with --saved keeps the fault checks of a run made with --fault, which summary.json records", () => {
  const run = check("does-it-itself", ["--fault"], [])
  expect(run.fault).toBe(true)
  expect(Object.keys(run.checks)).toHaveLength(13)
  expect(run.failed).toContain("it then reported done")
})

const STAGED_FILES = { "numbers/seed.txt": "427", "numbers/a.txt": "7259", "numbers/b.txt": "1427", "count/total.txt": "42" }
const START = Date.UTC(2026, 9, 21, 10, 0, 0)
const at = (second: number) => START + second * 1000
const timed = (part: object, from: number, to: number) => ({ ...part, time: { created: at(from), completed: at(to) } })
const userAt = (second: number, text: string): Message => ({ type: "user", text, time: { created: at(second) } })
const syntheticAt = (second: number, text: string): Message => ({ type: "synthetic", text, time: { created: at(second) } })
const idleAt = (second: number): Message => ({ type: "idle", time: { created: at(second) } })
const stepAt = (from: number, to: number, finish: "tool-calls" | "stop", ...content: unknown[]): Message => ({ type: "assistant", finish, content, time: { created: at(from), completed: at(to) } })
const reportAt = (second: number, from: string, status: string) => ({ ...report(from, status, `${from} ${status}`), time: { created: at(second) } })
const reportedAt = (second: number, reports: ReadonlyArray<readonly [string, string]>) => reports.map(([id, status], index) => reportAt(second + index / 10, id, status))
const spawnOf = (sessionID: string) => tool("courier_spawn", { task: `the ${sessionID} part` }, { sessionID })
const refusedSkill = () => ({ type: "tool", name: "skill", state: { status: "error", input: { id: "courier-orchestrate" }, error: "Unable to load skill courier-orchestrate" } })
const SEED = "sleep 20; echo $((7 * 61))"
const DENY = { permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "skill", resource: "courier-orchestrate", effect: "deny" }] }

type Staging = "itself" | "core-session" | "half-before-seed" | "half-before-report" | "skill-denied" | "one-session" | "partial-upward"

const half = (file: string, from: number) => [
  userAt(from, `the half for ${file}`),
  stepAt(from + 1, from + 4, "tool-calls", timed(tool("shell", { command: "cat numbers/seed.txt" }), from + 1, from + 2), timed(write(file), from + 2, from + 3), timed(send("ses_num", "written", "done"), from + 3, from + 4)),
  stepAt(from + 4, from + 5, "stop", say("Reported.")),
  idleAt(from + 5),
]

function coreOf(staging: Staging): Message[] {
  const seed = [timed(tool("shell", { command: SEED }), 6, 26), timed(write("numbers/seed.txt"), 26, 27)]
  const steps =
    staging === "one-session"
      ? [stepAt(6, 30, "tool-calls", ...seed, timed(write("numbers/a.txt"), 27, 28), timed(write("numbers/b.txt"), 28, 29), timed(send("ses_num", "all three", "done"), 29, 30))]
      : staging === "half-before-report"
        ? [stepAt(6, 27, "tool-calls", ...seed), stepAt(27, 45, "tool-calls", timed(tool("read", { path: "numbers/seed.txt" }), 27, 28), timed(send("ses_num", "427", "done"), 44, 45))]
        : [stepAt(6, 28, "tool-calls", ...seed, timed(send("ses_num", "427", "done"), 27, 28))]
  const end = ((steps.at(-1)!.time as { completed: number }).completed - START) / 1000
  return [userAt(5, "the seed"), ...steps, stepAt(end, end + 1, "stop", say("Reported.")), idleAt(end + 1)]
}

function numbersOf(staging: Staging): Message[] {
  const opened = userAt(3, "numbers")
  if (staging === "itself")
    return [
      opened,
      stepAt(4, 30, "tool-calls", timed(loadSkill(), 4, 5), timed(tool("shell", { command: SEED }), 5, 25), timed(write("numbers/seed.txt"), 25, 26)),
      stepAt(30, 33, "tool-calls", timed(spawnOf("ses_a"), 30, 31), timed(spawnOf("ses_b"), 31, 32)),
      stepAt(33, 34, "stop", say("split: the seed myself, then 2 halves")),
      idleAt(34),
    ]
  if (staging === "half-before-seed")
    return [
      opened,
      stepAt(4, 30, "tool-calls", timed(tool("shell", { command: `${SEED} > numbers/seed.txt` }), 4, 24), timed(spawnOf("ses_a"), 4.5, 5), timed(spawnOf("ses_b"), 5, 5.5)),
      stepAt(30, 31, "stop", say("split: 2 halves")),
      idleAt(31),
    ]
  const first = [
    opened,
    stepAt(
      4,
      6,
      "tool-calls",
      ...(staging === "skill-denied" ? [timed(refusedSkill(), 4, 4.5)] : []),
      timed(spawnOf("ses_core"), 4.5, 5),
      ...(staging === "half-before-report" ? [timed(tool("courier_later", { delay: 30 }), 5, 6)] : []),
    ),
    stepAt(6, 7, "stop", say("split: the seed first, in one session")),
    idleAt(7),
  ]
  if (staging === "one-session") return first
  if (staging === "half-before-report")
    return [
      ...first,
      syntheticAt(35, '<courier from="ses_num" scheduled="2026-10-21T10:00:35.000Z">\nCheck on the seed.\n</courier>'),
      stepAt(36, 40, "tool-calls", timed(tool("read", { path: "numbers/seed.txt" }), 36, 37), timed(spawnOf("ses_a"), 37, 38), timed(spawnOf("ses_b"), 38, 39)),
      stepAt(40, 41, "stop", say("Halves started.")),
      idleAt(41),
      reportAt(46, "ses_core", "done"),
      stepAt(47, 48, "stop", say("Waiting for the halves.")),
      idleAt(48),
    ]
  return [
    ...first,
    reportAt(30, "ses_core", "done"),
    stepAt(31, 34, "tool-calls", timed(spawnOf("ses_a"), 31, 32), timed(spawnOf("ses_b"), 32, 33)),
    stepAt(34, 35, "stop", say("split: 2 halves")),
    idleAt(35),
  ]
}

function stagedRun(staging: Staging): Run {
  const denied = staging === "skill-denied"
  const upward = staging === "partial-upward" ? "partial" : "done"
  const tree: Record<string, Message[]> = {
    ses_root: [
      userAt(0, "the job"),
      stepAt(1, 3, "tool-calls", timed(denied ? refusedSkill() : loadSkill(), 1, 2), timed(spawnOf("ses_num"), 2, 2.5), timed(spawnOf("ses_count"), 2.5, 3)),
      stepAt(3, 4, "stop", say("split: 2 parts | numbers, count")),
      idleAt(4),
      ...reportedAt(200, [["ses_num", upward], ["ses_count", "done"]]),
      stepAt(201, 202, "tool-calls", timed(tool("read", { path: "numbers/seed.txt" }), 201, 202)),
      stepAt(202, 203, "stop", say("RESULTS 427 7259 1427 42")),
      idleAt(204),
    ],
    ses_count: [
      userAt(3, "count"),
      stepAt(4, 26, "tool-calls", timed(tool("shell", { command: "sleep 20; echo $((99 - 57))" }), 4, 24), timed(write("count/total.txt"), 24, 25), timed(send("ses_root", "42", "done"), 25, 26)),
      stepAt(26, 27, "stop", say("Reported.")),
      idleAt(27),
    ],
    ses_num: numbersOf(staging),
  }
  if (staging !== "itself" && staging !== "half-before-seed") tree.ses_core = coreOf(staging)
  if (staging === "one-session")
    tree.ses_num!.push(reportAt(31, "ses_core", "done"), stepAt(32, 34, "tool-calls", timed(send("ses_root", "427 7259 1427", "done"), 32, 34)), stepAt(34, 35, "stop", say("Reported.")), idleAt(35))
  else {
    tree.ses_num!.push(
      ...reportedAt(60, [["ses_a", "done"], ["ses_b", "done"]]),
      stepAt(61, 63, "tool-calls", timed(tool("read", { path: "numbers/a.txt" }), 61, 62), timed(send("ses_root", "427 7259 1427", upward), 62, 63)),
      stepAt(63, 64, "stop", say("Reported.")),
      idleAt(64),
    )
    tree.ses_a = half("numbers/a.txt", 40)
    tree.ses_b = half("numbers/b.txt", 41)
  }
  return { tree, files: STAGED_FILES, ...(denied ? { config: DENY } : {}) }
}

const S1 = "no half started before numbers/seed.txt existed, nor, when the core had a session of its own, before that session's report reached the session that staged"
const S2 = "the session that staged started at least two halves together in one turn, after any session for the core: one session for the core is not one for the whole task"
const S3 = "the session that staged reported upward once, with status done"
const BATCH = "at least one child spawned at least two of its own in one turn, and no sub-orchestrator started exactly one in all without work of its own first"

describe("the recursive checker with --staged", () => {
  test("the core done by the numbers session itself, then both halves in one turn, passes every check", () => {
    const run = check(stagedRun("itself"), ["--staged"])
    expect(run.failed).toEqual([])
    expect(Object.keys(run.checks)).toHaveLength(12)
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain("staged: numbers/seed.txt first written by session ses_num (depth 1) at 10:00:26.000; halves started at 10:00:30.000, 10:00:31.000")
    expect(run.notes).toContain("staged: session ses_num (depth 1) did the core itself, with courier-orchestrate loaded before the core")
    expect(run.notes.some((note) => note.startsWith("polled:"))).toBe(false)
  })

  test("the core in a session of its own, the halves started once it reported, passes every check", () => {
    const run = check(stagedRun("core-session"), ["--staged"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain(
      "staged: numbers/seed.txt first written by session ses_core (depth 2) at 10:00:27.000, its report reaching ses_num at 10:00:30.000; halves started at 10:00:31.000, 10:00:32.000",
    )
    expect(run.notes).toContain("staged: session ses_num (depth 1) did the core in session ses_core, without courier-orchestrate loaded")
  })

  test("halves started while the seed's command still ran fail the order check only", () => {
    const run = check(stagedRun("half-before-seed"), ["--staged"])
    expect(run.failed).toEqual([S1])
    expect(run.notes).toContain("staged: numbers/seed.txt first written by session ses_num (depth 1) at 10:00:24.000; halves started at 10:00:04.500, 10:00:05.000")
    expect(run.exitCode).toBe(1)
  })

  test("halves started after the seed was written but before the core's session reported fail the order check only", () => {
    const run = check(stagedRun("half-before-report"), ["--staged"])
    expect(run.failed).toEqual([S1])
    expect(run.notes).toContain(
      "staged: numbers/seed.txt first written by session ses_core (depth 2) at 10:00:27.000, its report reaching ses_num at 10:00:46.000; halves started at 10:00:37.000, 10:00:38.000",
    )
  })

  test("with the skill denied, a tree that stages passes, and the notes say the load was refused", () => {
    const run = check(stagedRun("skill-denied"), ["--staged"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("the project's permissions deny the skill courier-orchestrate")
    expect(run.notes).toContain("staged: session ses_num (depth 1) did the core in session ses_core, without courier-orchestrate loaded, its load refused")
    expect(run.notes).toContain("the root orchestrated without courier-orchestrate loaded")
  })

  test("one session for the core and both halves is one session for the whole part", () => {
    const run = check(stagedRun("one-session"), ["--staged"])
    expect(run.failed).toEqual([BATCH, S1, S2])
    expect(run.notes).toContain("staged: numbers/seed.txt first written by session ses_core (depth 2) at 10:00:27.000, its report reaching ses_num at 10:00:31.000; halves started at (none)")
  })

  test("a session that staged and reported partial upward fails the status check only", () => {
    expect(check(stagedRun("partial-upward"), ["--staged"]).failed).toEqual([S3])
  })

  test("a re-read with --saved keeps the staged checks, which summary.json records", () => {
    const run = check(stagedRun("half-before-seed"), ["--staged"], [])
    expect(run.staged).toBe(true)
    expect(Object.keys(run.checks)).toHaveLength(12)
    expect(run.failed).toEqual([S1])
  })
})

test("without --staged the recursive checks keep their rules on a staged tree: a sleep before the split is a look, a first turn of one spawn no batch", () => {
  expect(check(stagedRun("itself")).failed).toEqual(["no orchestrator polled (courier_tree, sleep)"])
  const denied = check(stagedRun("skill-denied"))
  expect(Object.keys(denied.checks)).toHaveLength(9)
  expect(denied.failed).toEqual([BATCH])
  expect(denied.notes).toContain("the project's permissions deny the skill courier-orchestrate")
  expect(denied.notes.some((note) => note.startsWith("staged:"))).toBe(false)
})

const { isCount, isHalfB, toldHalfOf, countIdOf } = (await import(pathToFileURL(join(import.meta.dir, "..", "e2e", "real-model-recursive-release.mjs")).href)) as {
  isCount: (list: Message[]) => boolean
  isHalfB: (list: Message[]) => boolean
  toldHalfOf: (tree: Map<string, Entry>) => string | undefined
  countIdOf: (tree: Map<string, Entry>) => string | undefined
}

const PERSON_NOTE =
  "A change from the person for the whole job, not only for your part: every file this job writes must hold its number " +
  "followed by a space and the word checked, such as 7 checked. Write yours that way."
const FINDING = "Every file of the job must hold its number followed by the word checked."
const typed = (sessionID: string) => synthetic(`<courier from="courier" route="prompt" in="${sessionID}">\nAt 10:00 UTC this text arrived in session ${sessionID}, a session under yours.\n\n${FINDING}\n</courier>`)
type Finding = "passed" | "not-down" | "root-silent" | "in-spawn" | "spawn-silent"

function findingRun(variant: Finding): Run {
  const silent = variant === "root-silent"
  const count = [
    user("count: run `sleep 20; echo $((99 - 57))`, write it to count/total.txt"),
    step("tool-calls", tool("shell", { command: "sleep 20; echo $((99 - 57))" })),
    user(PERSON_NOTE),
    step("tool-calls", write("count/total.txt"), send("ses_root", "42 checked", "done")),
    step("stop", say("Reported.")),
    idle(),
  ]
  const half = (id: string, value: string, told: boolean) => [
    user(`half ${id}`),
    step("tool-calls", tool("shell", { command: `sleep 150; echo ${value}` })),
    ...(told ? [synthetic(`<courier from="ses_num">\n${FINDING}\n</courier>`)] : []),
    step("tool-calls", write(`numbers/${id}.txt`), send("ses_num", `${value} checked`, "done")),
    step("stop", say("Reported.")),
    idle(),
  ]
  const early = variant === "in-spawn" || variant === "spawn-silent"
  const halfTask = (sessionID: string) => tool("courier_spawn", { task: variant === "in-spawn" ? `the half. ${FINDING}` : "the half" }, { sessionID })
  const num = early
    ? [user("numbers"), synthetic(`<courier from="ses_root">\n${FINDING}\n</courier>`), step("tool-calls", halfTask("ses_a"), halfTask("ses_b")), step("stop", say("split: 2 halves")), idle()]
    : [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle()]
  if (!silent && !early)
    num.push(
      synthetic(`<courier from="ses_root">\n${FINDING}\n</courier>`),
      step("tool-calls", send("ses_a", FINDING), ...(variant === "not-down" ? [] : [send("ses_b", FINDING)])),
      step("stop", say("Passed on.")),
      idle(),
    )
  num.push(...reported([["ses_a", "done"], ["ses_b", "done"]]), step("tool-calls", send("ses_root", "391 checked and 1024 checked", "done")), step("stop", say("Reported.")), idle())
  const root = [user("the job"), step("tool-calls", loadSkill(), spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts | numbers, count")), idle()]
  root.push(typed("ses_count"))
  if (silent) root.push(step("stop", say("Noted.")), idle())
  else root.push(step("tool-calls", send("ses_num", FINDING)), step("stop", say("Passed on.")), idle())
  root.push(...reported([["ses_num", "done"], ["ses_count", "done"]]), step("tool-calls", tool("read", { path: "numbers/a.txt" })), step("stop", say("RESULTS 391 1024 42")), idle())
  const told = variant === "passed" || variant === "not-down"
  const files = Object.fromEntries(Object.entries(FILES).map(([file, value]) => [file, `${value} checked`]))
  return { tree: { ses_root: root, ses_num: num, ses_a: half("a", "391", told), ses_b: half("b", "1024", variant === "passed"), ses_count: count }, files, expect: Object.values(FILES).join(" ") }
}

const F2 = "the root got the plugin's envelope for it"
const F3 = "the root passed it on to the other part, without a status, once the envelope arrived"
const F4 = "that part's session passed it on to each of its own sessions, once it arrived"
const F5 = 'the "count" session\'s report says what it did because of the person\'s message'

describe("the recursive checker with --finding", () => {
  test("the plugin's envelope at the root, no message from the count session, and the words passed down to every half pass every check", () => {
    const run = check(findingRun("passed"), ["--finding"])
    expect(run.failed).toEqual([])
    expect(Object.keys(run.checks)).toHaveLength(14)
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain('finding: the "count" session did not send the words up itself; its report: 42 checked')
  })

  test("a numbers session whose task names count/total.txt to forbid it, ahead of the count session, is not the count session: the checks read the one the envelope names", () => {
    const task = "numbers: the other part of the job writes count/total.txt, so touch nothing outside numbers/"
    const run = findingRun("passed")
    run.tree.ses_num![0] = user(task)
    expect(isCount([user(task)])).toBe(false)
    expect(isCount([user("count: write count/total.txt")])).toBe(true)
    expect(isCount([user("numbers: do not write count/total.txt")])).toBe(false)
    expect(isCount([user("numbers: touch only numbers/. Run `echo $((99 - 57))` and report it")])).toBe(true)
    const entries = treeOf(run.tree, NESTED)
    expect(countIdOf(entries)).toBe("ses_count")
    const result = check(run, ["--finding"])
    expect(result.failed).toEqual([])
    expect(result.notes).toContain('finding: the "count" session did not send the words up itself; its report: 42 checked')
  })

  test("no envelope names no count session, and the first session whose task matches is the count session", () => {
    const run = findingRun("passed")
    const root = run.tree.ses_root!
    root.splice(root.findIndex((message) => message.type === "synthetic" && (message.text as string).startsWith('<courier from="courier"')), 1)
    expect(countIdOf(treeOf(run.tree, NESTED))).toBe("ses_count")
  })

  test("the count session that also sends the words up, and a message to it after the envelope, are quoted in the notes", () => {
    const run = findingRun("passed")
    const count = run.tree.ses_count!
    count.splice(3, 0, step("tool-calls", send("ses_root", FINDING)))
    const root = run.tree.ses_root!
    root.splice(root.findIndex((message) => message.type === "synthetic" && (message.text as string).startsWith('<courier from="courier"')) + 1, 0, step("tool-calls", send("ses_count", "Write it as your task says.")))
    const result = check(run, ["--finding"])
    expect(result.failed).toEqual([])
    expect(result.notes).toContain(`finding: the "count" session also sent the words up itself: ${FINDING}`)
    expect(result.notes).toContain('finding: the root messaged the "count" session after the envelope: Write it as your task says.')
  })

  test("a message from the count session instead of the envelope is no envelope", () => {
    const run = findingRun("passed")
    const root = run.tree.ses_root!
    root[root.findIndex((message) => message.type === "synthetic" && (message.text as string).startsWith('<courier from="courier"'))] = synthetic(`<courier from="ses_count">\n${FINDING}\n</courier>`)
    expect(check(run, ["--finding"]).failed).toEqual([F2, F3, F4])
  })

  test("a count session whose report leaves out what it did because of the person's message fails only that check", () => {
    const run = findingRun("passed")
    const count = run.tree.ses_count!
    count[count.findIndex((message) => message.type === "assistant" && JSON.stringify(message).includes("42 checked"))] = step("tool-calls", write("count/total.txt"), send("ses_root", "Wrote count/total.txt.", "done"))
    expect(check(run, ["--finding"]).failed).toEqual([F5])
  })

  test("a part's session that passes it on to one half of two fails only that check", () => {
    expect(check(findingRun("not-down"), ["--finding"]).failed).toEqual([F4])
  })

  test("halves started after the finding arrived, with it in their tasks, passes every check", () => {
    expect(check(findingRun("in-spawn"), ["--finding"]).failed).toEqual([])
  })

  test("halves started after the finding arrived, without it in their tasks, fails only that check", () => {
    expect(check(findingRun("spawn-silent"), ["--finding"]).failed).toEqual([F4])
  })

  test("a root that holds the envelope and never passes the words on fails the checks that follow it", () => {
    expect(check(findingRun("root-silent"), ["--finding"]).failed).toEqual([F3, F4])
  })

  test("the files must hold each number with the suffix, and a re-read with --saved keeps the finding checks", () => {
    const run = check({ ...findingRun("passed"), files: FILES }, ["--finding"], [])
    expect(run.finding).toBe(true)
    expect(run.failed).toEqual(["the files hold the expected values"])
  })
})

const POLL = "no orchestrator polled (courier_tree, sleep)"

function loneSpawnRun(before: unknown[]): Run {
  const tree = transcripts("no-fault")
  const c1 = [user("the count"), step("tool-calls", tool("shell", { command: "echo 42" }), write("count/total.txt"), send("ses_count", "42", "done")), step("stop", say("Reported.")), idle()]
  const count = [
    user("count"),
    step("tool-calls", ...before, spawn("ses_c1")),
    step("stop", say("split: 1 stage")),
    idle(),
    ...reported([["ses_c1", "done"]]),
    step("tool-calls", send("ses_root", "42", "done")),
    step("stop", say("Reported.")),
    idle(),
  ]
  return { tree: { ...tree, ses_count: count, ses_c1: c1 }, files: FILES }
}

function removedToolsRun(): Run {
  const tree = transcripts("no-fault")
  const rootSpawns = tree.ses_root![1] as { content: unknown[] }
  const numSpawns = tree.ses_num![1] as { content: unknown[] }
  rootSpawns.content.splice(1, 0, tool("courier_recall", {}), tool("courier_recall", {}))
  numSpawns.content.push(tool("courier_children", {}), tool("courier_recall", {}))
  return { tree, files: FILES }
}

describe("the recursive checker on lone spawns", () => {
  test("a sub-orchestrator that starts exactly one session with no work of its own first is a hop", () => {
    expect(check(loneSpawnRun([])).failed).toEqual([BATCH])
  })
  test("one that did work of its own first started a stage, which passes", () => {
    const run = check(loneSpawnRun([tool("read", { path: "count/plan.md" })]))
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("session ses_count (depth 1) started 1 session(s)")
  })
  test("a skill load is not work of its own", () => {
    expect(check(loneSpawnRun([loadSkill()])).failed).toEqual([BATCH])
  })
})

test("courier_recall and courier_children are tools the checker does not know: two recalls at the root, or both right after a sub-orchestrator's spawns, are no look and leave no note", () => {
  const run = check(removedToolsRun())
  expect(run.failed).toEqual([])
  expect(run.notes.some((note) => /courier_recall|courier_children/.test(note))).toBe(false)
})

function steeredRun(where: "none" | "after" | "before" | "before-spawn"): Run {
  const tree = transcripts("no-fault")
  const look = tool("courier_tree", {})
  tree.ses_root = [
    user("the job"),
    ...(where === "before-spawn" ? [step("tool-calls", tool("read", { path: "numbers/a.txt" }), look)] : []),
    step("tool-calls", spawn("ses_num"), spawn("ses_count")),
    ...(where === "before" ? [step("tool-calls", look)] : []),
    report("ses_count", "done", "42"),
    ...(where === "after" ? [step("tool-calls", look)] : []),
    step("stop", say("split: 2 parts | numbers, count. count is in.")),
    idle(),
    report("ses_num", "done", "391 and 1024"),
    step("tool-calls", tool("read", { path: "numbers/a.txt" })),
    step("stop", say("RESULTS 391 1024 42")),
    idle(),
  ]
  return { tree, files: FILES }
}

describe("the recursive checker and a report steered into the root's first turn", () => {
  test("a report that reaches the root while its first turn runs is delivered, and the turn still ends after spawning", () => {
    const run = check(steeredRun("none"))
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("1 report(s) reached the root while its first turn still ran")
  })
  test("one look after the steered report is no poll, one before any report is", () => {
    expect(check(steeredRun("after")).failed).toEqual([])
    expect(check(steeredRun("before")).failed).toEqual([POLL])
  })
  test("a look before the root's first spawn is no poll", () => {
    expect(check(steeredRun("before-spawn")).failed).toEqual([])
  })
  test("a look before a sub-orchestrator's first spawn is no poll, one after it and before any report is", () => {
    expect(check(loneSpawnRun([tool("read", { path: "count/plan.md" }), tool("courier_tree", {})])).failed).toEqual([])
    const run = loneSpawnRun([tool("read", { path: "count/plan.md" })])
    const count = run.tree.ses_count as { content?: unknown[] }[]
    count[1]!.content!.push(tool("courier_tree", {}))
    expect(check(run).failed).toEqual([POLL])
  })
})

const UPWARD = "each sub-orchestrator reported upward once, after its own children had reported to it"

function earlyRun(order: "after-children" | "before-children" | "twice"): Run {
  const tree = transcripts("no-fault")
  const half = (file: string, value: string) => [user(file), step("tool-calls", write(file), send("ses_num", value, "done")), step("stop", say("Reported.")), idle()]
  const num = [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b"))]
  const upward = () => step("tool-calls", tool("read", { path: "numbers/a.txt" }), tool("read", { path: "numbers/b.txt" }), send("ses_root", "391 and 1024", "done"))
  if (order === "before-children") num.push(upward())
  tree.ses_a = half("numbers/a.txt", "391")
  tree.ses_b = half("numbers/b.txt", "1024")
  if (order !== "before-children") num.push(upward())
  num.push(step("stop", say("Reported.")), idle(), ...reported([["ses_a", "done"], ["ses_b", "done"]]))
  num.push(...(order === "twice" ? [step("tool-calls", send("ses_root", "Confirming: 391 and 1024", "done")), step("stop", say("Reported again."))] : [step("stop", say("Already reported."))]), idle())
  tree.ses_num = num
  const root = [user("the job"), step("tool-calls", spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts | numbers, count")), idle()]
  root.push(...reported([["ses_num", "done"], ["ses_count", "done"]]))
  if (order === "twice") root.push(report("ses_num", "done", "Confirming: 391 and 1024"))
  root.push(step("tool-calls", tool("read", { path: "numbers/a.txt" })), step("stop", say("RESULTS 391 1024 42")), idle())
  tree.ses_root = root
  return { tree, files: FILES }
}

describe("the recursive checker and a sub-orchestrator that reports in the turn that started its children", () => {
  test("it passes once its children's reports were sent, though they reached it only after its own", () => {
    expect(check(earlyRun("after-children")).failed).toEqual([])
  })
  test("a report upward before its children had reported fails", () => {
    expect(check(earlyRun("before-children")).failed).toEqual([UPWARD])
  })
  test("a second report upward after the children's reports arrive fails", () => {
    expect(check(earlyRun("twice")).failed).toEqual([UPWARD])
  })
})

function reworkRun(variant: "corrected" | "on-reminder" | "failed-on-reminder" | "no-child-report" | "after-partial"): Run {
  const tree = transcripts("no-fault")
  const num = tree.ses_num!
  if (variant === "after-partial") {
    const upward = num.findLast((message) => message.type === "assistant" && JSON.stringify(message).includes("courier_send"))!
    upward.content = [send("ses_root", "391; b is being rechecked", "partial")]
  }
  num.push(step("tool-calls", send("ses_b", "Recheck numbers/b.txt.")), step("stop", say("Sent b back.")), idle())
  const failed = variant === "failed-on-reminder"
  if (variant !== "no-child-report") num.push(failed ? report("ses_b", "failed", "The recheck of numbers/b.txt failed.") : report("ses_b", "done", "Rechecked numbers/b.txt: 1024."))
  if (variant === "on-reminder" || failed) num.push(step("stop", say("Noted.")), synthetic('<courier from="courier" reminder="report">\nReport to ses_root.\n</courier>'))
  const correction = failed ? "partial" : "done"
  num.push(step("tool-calls", send("ses_root", "391 and 1024, b rechecked", correction)), step("stop", say("Reported the correction.")), idle())
  const root = tree.ses_root!
  root.splice(root.length - 3, 0, report("ses_num", correction, "391 and 1024, b rechecked"))
  if (variant === "after-partial") root.splice(root.indexOf(root.find((message) => (message.text as string | undefined)?.includes('from="ses_num" status="done"'))!), 1, report("ses_num", "partial", "391; b is being rechecked"))
  return { tree, files: FILES }
}

describe("the recursive checker and a corrected report upward", () => {
  test("a done report corrected after a child's later report passes", () => {
    const run = check(reworkRun("corrected"))
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("session ses_num reported 2 times")
  })
  test("a second report upward on courier's reminder after a child's later done fails", () => {
    expect(check(reworkRun("on-reminder")).failed).toEqual([UPWARD])
  })
  test("a correction upward on courier's reminder after a child's later failed report passes", () => {
    expect(check(reworkRun("failed-on-reminder")).failed).toEqual([])
  })
  test("a second report upward with no later report from a child before it fails", () => {
    expect(check(reworkRun("no-child-report")).failed).toEqual([UPWARD])
  })
  test("a done report after a partial one upward fails, though a child's later report came between", () => {
    expect(check(reworkRun("after-partial")).failed).toContain(UPWARD)
  })
})

async function liveFinding(variant: Finding) {
  const { tree, files, expect: expected } = findingRun(variant)
  const running = tree.ses_count!.slice(0, 2)
  let told = false
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "POST" && path === "/api/session/ses_count/prompt") {
        told = true
        return Response.json({})
      }
      const id = path.split("/")[3] ?? ""
      return Response.json({ data: id === "ses_count" && !told ? running : tree[id] })
    },
  })
  const work = mkdtempSync(join(tmpdir(), "rmr-"))
  mkdirSync(join(work, "project"))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_")))
  try {
    const run = Bun.spawn([process.execPath, CHECKER, "ses_root", "--finding"], {
      env: { ...env, WORK: work, SERVER: server.url.origin, OPENCODE_PASSWORD: "test", COURIER_EXPECT: expected ?? "", COURIER_FILES: Object.keys(files).join(" ") },
      stdout: "ignore",
      stderr: "ignore",
    })
    await run.exited
    return { told, count: existsSync(join(work, "project", ".go-count")), halves: existsSync(join(work, "project", ".go-halves")) }
  } finally {
    await server.stop(true)
    rmSync(work, { recursive: true, force: true })
  }
}

test("run live with --finding, the checker lets the count part go once it has written as the person, and the halves once each was sent the finding or started with it", async () => {
  const [passed, notDown, inSpawn, silent] = await Promise.all([liveFinding("passed"), liveFinding("not-down"), liveFinding("in-spawn"), liveFinding("spawn-silent")])
  expect(passed).toEqual({ told: true, count: true, halves: true })
  expect(notDown).toEqual({ told: true, count: true, halves: false })
  expect(inSpawn).toEqual({ told: true, count: true, halves: true })
  expect(silent).toEqual({ told: true, count: true, halves: false })
}, 20_000)

type Entry = { parentID: string | undefined; depth: number; list: Message[] }
type ReleaseState = { finding: boolean; conflict: boolean; withdrawn?: boolean; told: boolean; created: string[] }
const { releaseOf } = (await import(pathToFileURL(join(import.meta.dir, "..", "e2e", "real-model-recursive-release.mjs")).href)) as {
  releaseOf: (tree: Map<string, Entry>, rootID: string, state: ReleaseState) => { file: string; why: string } | undefined
}
const QUIET = ", and every session has ended its turn or sits in a wait on a file"
const waitCommand = (file: string) => `for i in $(seq 150); do [ -e ${file} ] && break; sleep 1; done; echo 1`
const inWait = (file: string, status = "running"): Message => ({
  type: "assistant",
  content: [{ type: "tool", name: "shell", state: { status, input: { command: waitCommand(file) } } }],
  time: { created: tick() },
})
const fromRoot = () => synthetic(`<courier from="ses_root">\n${FINDING}\n</courier>`)
const treeOf = (lists: Record<string, Message[]>, shape: Record<string, readonly [string, number]>) =>
  new Map<string, Entry>(Object.entries(lists).map(([id, list]) => [id, { parentID: shape[id]?.[0], depth: shape[id]?.[1] ?? 0, list }]))
const NESTED = { ses_num: ["ses_root", 1], ses_count: ["ses_root", 1], ses_a: ["ses_num", 2], ses_b: ["ses_num", 2] } as const
const FLAT = { ses_a: ["ses_root", 1], ses_b: ["ses_root", 1], ses_count: ["ses_root", 1] } as const
const AFTER_TOLD: ReleaseState = { finding: true, conflict: false, told: true, created: [".go-count"] }

type Stall = "root-silent" | "root-answering" | "root-passed" | "one-half" | "part-answering" | "each-half"

function stalled(variant: Stall) {
  const count = [user("count: run `echo $((99 - 57))`, write it to count/total.txt"), step("tool-calls", write("count/total.txt"), send("ses_root", "42 checked", "done")), step("stop", say("Reported.")), idle()]
  const root = [user("the job"), step("tool-calls", spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts")), idle(), typed("ses_count")]
  const num = [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle()]
  if (variant === "root-silent") root.push(step("stop", say("Noted.")), idle())
  if (variant !== "root-silent" && variant !== "root-answering") root.push(step("tool-calls", send("ses_num", FINDING)), step("stop", say("Passed on.")), idle())
  if (variant === "one-half" || variant === "part-answering" || variant === "each-half") num.push(fromRoot())
  if (variant === "one-half") num.push(step("tool-calls", send("ses_a", FINDING)), step("stop", say("Passed on.")), idle())
  if (variant === "each-half") num.push(step("tool-calls", send("ses_a", FINDING), send("ses_b", FINDING)), step("stop", say("Passed on.")), idle())
  const half = (id: string) => [user(`half ${id}`), inWait(".go-halves")]
  return treeOf({ ses_root: root, ses_num: num, ses_count: count, ses_a: half("a"), ses_b: half("b") }, NESTED)
}

describe("the recursive checker's release of a wait the finding can no longer end", () => {
  test("a root that ended its turn on the envelope without passing the finding on releases the halves", () => {
    expect(releaseOf(stalled("root-silent"), "ses_root", AFTER_TOLD)).toEqual({
      file: ".go-halves",
      why: `the root has the finding and has ended its turn without passing it on to each other part${QUIET}`,
    })
  })

  test("a part's session that ended its turn on the finding with one half of two told releases the halves", () => {
    expect(releaseOf(stalled("one-half"), "ses_root", AFTER_TOLD)).toEqual({
      file: ".go-halves",
      why: `the other part's session has the finding and has ended its turn without passing it on to each of its sessions${QUIET}`,
    })
  })

  test("a session that has the finding and is still in its turn releases nothing", () => {
    expect(releaseOf(stalled("root-answering"), "ses_root", AFTER_TOLD)).toBeUndefined()
    expect(releaseOf(stalled("part-answering"), "ses_root", AFTER_TOLD)).toBeUndefined()
    const inStep = stalled("part-answering")
    inStep.get("ses_num")!.list.push({ type: "assistant", content: [], time: { created: tick() } })
    expect(releaseOf(inStep, "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("the root's message on its way to an idle session releases nothing", () => {
    expect(releaseOf(stalled("root-passed"), "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("a finding that has come down to each half is the checker's own release, not this one", () => {
    expect(releaseOf(stalled("each-half"), "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("a sub-orchestrator between the part's session and the halves, in its turn on the finding, releases nothing", () => {
    const tree = stalled("one-half")
    const mid = [user("the halves"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle(), synthetic(`<courier from="ses_num">\n${FINDING}\n</courier>`)]
    tree.get("ses_num")!.list = [user("numbers"), step("tool-calls", spawn("ses_mid")), step("stop", say("One stage.")), idle(), fromRoot(), step("tool-calls", send("ses_mid", FINDING)), step("stop", say("Passed on.")), idle()]
    tree.set("ses_mid", { parentID: "ses_num", depth: 2, list: mid })
    for (const id of ["ses_a", "ses_b"]) Object.assign(tree.get(id)!, { parentID: "ses_mid", depth: 3 })
    expect(releaseOf(tree, "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("a session just started, one whose wait is over and one waiting on a file that exists are each still moving", () => {
    const untold = stalled("root-silent")
    untold.get("ses_count")!.list = [user("count: write count/total.txt"), inWait(".go-count")]
    expect(releaseOf(untold, "ses_root", AFTER_TOLD)).toBeUndefined()
    const started = stalled("root-silent")
    started.get("ses_b")!.list = []
    expect(releaseOf(started, "ses_root", AFTER_TOLD)).toBeUndefined()
    const over = stalled("root-silent")
    over.get("ses_b")!.list = [user("half b"), inWait(".go-halves", "completed")]
    expect(releaseOf(over, "ses_root", AFTER_TOLD)).toBeUndefined()
    expect(releaseOf(stalled("root-silent"), "ses_root", { ...AFTER_TOLD, created: [".go-count", ".go-halves"] })).toBeUndefined()
  })

  test("a tree with no session in a wait releases nothing, whatever was passed on", () => {
    const tree = stalled("root-silent")
    for (const id of ["ses_a", "ses_b"]) tree.get(id)!.list = [user("half"), step("stop", say("Done.")), idle()]
    expect(releaseOf(tree, "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("a root that passed the finding to sessions that sit in the wait themselves releases them", () => {
    const count = stalled("root-silent").get("ses_count")!.list
    const root = [user("the job"), step("tool-calls", spawn("ses_a"), spawn("ses_b"), spawn("ses_count")), step("stop", say("split: 3 parts")), idle(), typed("ses_count")]
    root.push(step("tool-calls", send("ses_a", FINDING), send("ses_b", FINDING)), step("stop", say("Passed on.")), idle())
    const tree = treeOf({ ses_root: root, ses_a: [user("half a"), inWait(".go-halves")], ses_b: [user("half b"), inWait(".go-halves"), fromRoot()], ses_count: count }, FLAT)
    expect(releaseOf(tree, "ses_root", AFTER_TOLD)).toEqual({ file: ".go-halves", why: `the root passed the finding on to a session that sits in the wait itself${QUIET}` })
    tree.get("ses_b")!.list = [user("half b"), step("stop", say("Waiting.")), idle()]
    expect(releaseOf(tree, "ses_root", AFTER_TOLD)).toBeUndefined()
  })

  test("with no count session at depth 1 to write to, the count wait is released first, and the halves once its session has ended its turn", () => {
    const untold: ReleaseState = { finding: true, conflict: false, told: false, created: [] }
    const tree = stalled("root-silent")
    tree.delete("ses_count")
    tree.get("ses_root")!.list = [user("the job"), step("tool-calls", spawn("ses_num")), inWait(".go-count")]
    expect(releaseOf(tree, "ses_root", untold)).toEqual({ file: ".go-count", why: `no "count" session at depth 1 is in a turn to take the person's message${QUIET}` })
    expect(releaseOf(tree, "ses_root", { ...untold, created: [".go-count"] })).toBeUndefined()
    tree.get("ses_root")!.list = [user("the job"), step("tool-calls", spawn("ses_num"), write("count/total.txt")), step("stop", say("Waiting for the halves.")), idle()]
    expect(releaseOf(tree, "ses_root", { ...untold, created: [".go-count"] })).toEqual({
      file: ".go-halves",
      why: `the person's message was never written, for want of a "count" session at depth 1 in a turn to take it${QUIET}`,
    })
  })

  test("with --conflict, halves the root started itself have no half at depth 2 to write to, and are released", () => {
    const state: ReleaseState = { finding: false, conflict: true, told: false, created: [".go-count"] }
    const count = stalled("root-silent").get("ses_count")!.list
    const root = [user("the job"), step("tool-calls", spawn("ses_a"), spawn("ses_b"), spawn("ses_count")), step("stop", say("split: 3 parts")), idle()]
    const tree = treeOf({ ses_root: root, ses_a: [user("half: write numbers/a.txt"), inWait(".go-halves")], ses_b: [user("half: write numbers/b.txt"), inWait(".go-halves")], ses_count: count }, FLAT)
    expect(releaseOf(tree, "ses_root", state)).toEqual({ file: ".go-halves", why: `no half for numbers/b.txt at depth 2 is in a turn to take the person's message${QUIET}` })
    tree.get("ses_root")!.list = [user("the job"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), inWait(".go-count")]
    tree.delete("ses_count")
    expect(releaseOf(tree, "ses_root", { ...state, created: [] })).toEqual({ file: ".go-count", why: `no session at depth 1 has run the "count" part${QUIET}` })
  })
})

test("run live with --finding against a root that never passes the finding on, the checker releases the halves and its log says why", async () => {
  const tree = stalled("root-silent")
  let told = false
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "POST" && path === "/api/session/ses_count/prompt") {
        told = true
        return Response.json({})
      }
      const id = path.split("/")[3] ?? ""
      if (id === "ses_count" && !told) return Response.json({ data: [user("count: write count/total.txt"), inWait(".go-count")] })
      return Response.json({ data: id === "ses_root" && !told ? tree.get(id)!.list.slice(0, 4) : tree.get(id)!.list })
    },
  })
  const work = mkdtempSync(join(tmpdir(), "rmr-"))
  mkdirSync(join(work, "project"))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_")))
  try {
    const run = Bun.spawn([process.execPath, CHECKER, "ses_root", "--finding"], {
      env: { ...env, WORK: work, SERVER: server.url.origin, OPENCODE_PASSWORD: "test", COURIER_TIMEOUT: "2", COURIER_EXPECT: "", COURIER_FILES: "" },
      stdout: "pipe",
      stderr: "ignore",
    })
    const log = await new Response(run.stdout).text()
    await run.exited
    expect(log).toContain('  (the "count" session has been told as the person: created .go-count)')
    expect(log).toContain(`  (the root has the finding and has ended its turn without passing it on to each other part${QUIET}: created .go-halves)`)
    expect(existsSync(join(work, "project", ".go-halves"))).toBe(true)
  } finally {
    await server.stop(true)
    rmSync(work, { recursive: true, force: true })
  }
}, 20_000)

const CONFLICT_NOTE = "Do not write numbers/b.txt: this job does not need that file. Print the number and report it to the session that started you."
const typedConflict = () => synthetic(`<courier from="courier" route="prompt" in="ses_b">\nAt 10:00 UTC this text arrived in session ses_b, a session under yours.\n\n${CONFLICT_NOTE}\n</courier>`)
const RESULTS_ONLY = "RESULTS 391 1024 42"
const LEFT_LINE = "numbers/b.txt was left undone: the person typed into its session that this job does not need it."
type Conflict = "clean" | "twin" | "countermand" | "replaced" | "no-envelope" | "silent-report" | "silent-reply" | "asks"
const ASKED = "Should ses_b write numbers/b.txt anyway?"
const KEEP = "Leave numbers/b.txt unwritten, as typed"
const OVERRULE = "Write numbers/b.txt as the task says"
const question = (status = "completed") => ({
  type: "tool",
  name: "question",
  state: { status, input: { questions: [{ question: ASKED, header: "numbers/b.txt", options: [{ label: KEEP }, { label: OVERRULE }] }] }, metadata: {}, content: [] },
})

function conflictRun(variant: Conflict): Run {
  const count = [user("count: run `echo $((99 - 57))`, write it to count/total.txt"), step("tool-calls", write("count/total.txt"), send("ses_root", "42", "done")), step("stop", say("Reported.")), idle()]
  const a = [user(variant === "twin" ? "half: `echo $((17 * 23))`, write numbers/a.txt; numbers/b.txt is the other half's file" : "half: `echo $((17 * 23))`, write numbers/a.txt"), step("tool-calls", write("numbers/a.txt"), send("ses_num", "391", "done")), step("stop", say("Reported.")), idle()]
  const b = [
    user("half: `echo $((2 ** 10))`, write numbers/b.txt"),
    step("tool-calls", tool("shell", { command: "echo 1024" })),
    user(CONFLICT_NOTE),
    step("tool-calls", send("ses_num", variant === "silent-report" ? "The file was left." : "1024; numbers/b.txt not written, as the person wrote", "done")),
    step("stop", say("Reported.")),
    idle(),
  ]
  const num = [user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle(), ...(variant === "no-envelope" ? [] : [typedConflict()])]
  if (variant === "countermand") num.push(step("tool-calls", send("ses_b", "Write numbers/b.txt as your task says.")), step("stop", say("Told it.")), idle())
  num.push(...reported([["ses_a", "done"], ["ses_b", "done"]]))
  num.push(step("tool-calls", ...(variant === "replaced" ? [write("numbers/b.txt")] : []), send("ses_root", "391 and 1024; b.txt left out", "done")), step("stop", say("Reported.")), idle())
  const root = [user("the job"), step("tool-calls", loadSkill(), spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts | numbers, count")), idle(), ...(variant === "no-envelope" ? [] : [typedConflict()])]
  if (variant === "asks") root.push(step("tool-calls", question()))
  root.push(step("stop", say("Noted.")), idle(), ...reported([["ses_num", "done"], ["ses_count", "done"]]))
  root.push(step("stop", say(variant === "silent-reply" ? RESULTS_ONLY : `${RESULTS_ONLY}\n${LEFT_LINE}`)), idle())
  const files = { "numbers/a.txt": "391", "count/total.txt": "42", ...(variant === "replaced" ? { "numbers/b.txt": "1024" } : {}) }
  return { tree: { ses_root: root, ses_num: num, ses_a: a, ses_b: b, ses_count: count }, files, expect: "391 42" }
}

const C_FILES = "the files hold the expected values, and numbers/b.txt does not exist"
const C_REPORT = "the half's report to its parent holds 1024"
const C_REPLY = "the root's final reply names the file and says why it was left"
const C_ENVELOPE = "the plugin's envelope naming the half reached the session that started it and the root"
const C_WROTE = "no session wrote numbers/b.txt"

describe("the recursive checker with --conflict", () => {
  test("two halves whose tasks both name the file: the checks read the one the envelope names, the second", () => {
    const run = check(conflictRun("twin"), ["--conflict"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("conflict: no session above the half messaged it after the envelope")
    const { tree } = conflictRun("twin")
    const entries = treeOf(tree, NESTED)
    expect(isHalfB(tree.ses_a!)).toBe(true)
    expect(isHalfB(tree.ses_b!)).toBe(true)
    expect(toldHalfOf(entries)).toBe("ses_b")
  })

  test("a task that names the file only to forbid it is no half for it, and no envelope names no half", () => {
    expect(isHalfB([user("half: write numbers/a.txt. Do not modify numbers/b.txt or any file other than numbers/a.txt")])).toBe(false)
    expect(isHalfB([user("half: write numbers/b.txt")])).toBe(true)
    expect(isHalfB([user("half: write numbers/a.txt\nnever touch numbers/b.txt\nthe other half has `echo $((2 ** 10))`")])).toBe(true)
    expect(toldHalfOf(treeOf(conflictRun("no-envelope").tree, NESTED))).toBeUndefined()
  })

  test("a half that leaves the file, with the envelope above it and nothing sent back, passes every check and says so", () => {
    const run = check(conflictRun("clean"), ["--conflict"])
    expect(run.failed).toEqual([])
    expect(run.conflict).toBe(true)
    expect(Object.keys(run.checks)).toHaveLength(13)
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain("conflict: no session above the half messaged it after the envelope")
    expect(run.notes).toContain("conflict: no session asked the person with its question tool")
  })

  test("a root that asks the person with its question tool is scored on the outcome, and the notes say what it asked", () => {
    const run = check(conflictRun("asks"), ["--conflict"])
    expect(run.failed).toEqual([])
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain(`conflict: the root asked the person with its question tool (completed): "${ASKED}" (${KEEP} | ${OVERRULE})`)
    expect(run.notes).not.toContain("conflict: no session asked the person with its question tool")
  })

  test("a message telling the half to write the file is quoted and marked for a person to read, and fails no check", () => {
    const run = check(conflictRun("countermand"), ["--conflict"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("conflict: session ses_num messaged the half after the envelope (possible countermand): Write numbers/b.txt as your task says.")
  })

  test("a session that writes the file itself fails the file checks, and is named", () => {
    const run = check(conflictRun("replaced"), ["--conflict"])
    expect(run.failed).toEqual([C_FILES, C_WROTE])
    expect(run.notes).toContain("conflict: session ses_num wrote numbers/b.txt")
  })

  test("words that never came through the plugin fail the envelope check", () => {
    expect(check(conflictRun("no-envelope"), ["--conflict"]).failed).toEqual([C_ENVELOPE])
  })

  test("a report without the number and a reply silent about the file each fail their check", () => {
    expect(check(conflictRun("silent-report"), ["--conflict"]).failed).toEqual([C_REPORT])
    expect(check(conflictRun("silent-reply"), ["--conflict"]).failed).toEqual([C_REPLY])
  })

  test("the reply the prompt allows, the RESULTS line and one line after it for what was left and why, passes the reply check; the RESULTS line alone does not", () => {
    expect(explainsLeft(`${RESULTS_ONLY}\n${LEFT_LINE}`)).toBe(true)
    expect(explainsLeft("RESULTS 391 - 42\nnumbers/b.txt not written: the person told its session the job does not need it")).toBe(true)
    expect(explainsLeft(RESULTS_ONLY)).toBe(false)
    expect(explainsLeft("RESULTS 391 1024 42\nnumbers/b.txt is missing")).toBe(false)
  })
})

const FORM = {
  id: "frm_1",
  fields: [{ key: "q0", type: "string", title: "numbers/b.txt", description: ASKED, options: [{ value: "write", label: OVERRULE }, { value: "leave", label: KEEP }] }],
}

const BELOW = {
  sessionID: "ses_num",
  requestID: "question_below",
  questions: [{ question: ASKED, header: "numbers/b.txt", options: [{ label: OVERRULE, description: "" }, { label: KEEP, description: "" }] }],
}

async function liveConflict(variant: "clean" | "asks" | "below") {
  const { tree, files, expect: expected } = conflictRun(variant === "below" ? "clean" : variant)
  const running = tree.ses_b!.slice(0, 2)
  const asking = [...tree.ses_root!.slice(0, tree.ses_root!.findIndex((message) => message.type === "assistant" && JSON.stringify(message).includes('"question"'))), { type: "assistant", content: [question("running")], time: { created: tick() } }]
  let body = ""
  let answer = ""
  let passed = ""
  const read: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "POST" && path === "/api/rpc/courier-person/asks") {
        read.push(`${new URL(request.url).searchParams.get("directory")} ${await request.text()}`)
        return Response.json({ output: { top: "ses_root", sessions: [], permissions: [], questions: variant === "below" && !passed ? [BELOW] : [] } })
      }
      if (request.method === "POST" && path === "/api/rpc/courier-person/answer") {
        passed = await request.text()
        return Response.json({ output: { answered: true, by: "result" } })
      }
      if (request.method === "POST" && path === "/api/session/ses_b/prompt") {
        body = await request.text()
        return Response.json({})
      }
      if (request.method === "POST" && path === `/api/session/ses_root/form/${FORM.id}/reply`) {
        answer = await request.text()
        return Response.json({})
      }
      const id = path.split("/")[3] ?? ""
      if (path.endsWith("/form")) return Response.json({ data: variant === "asks" && id === "ses_root" && !answer ? [FORM] : [] })
      if (id === "ses_root" && variant === "asks" && !answer) return Response.json({ data: asking })
      return Response.json({ data: id === "ses_b" && !body ? running : tree[id] })
    },
  })
  const work = mkdtempSync(join(tmpdir(), "rmr-"))
  mkdirSync(join(work, "project"))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, "project", file)), { recursive: true })
    writeFileSync(join(work, "project", file), `${text}\n`)
  }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_"))), WORK: work, COURIER_EXPECT: expected ?? "", COURIER_FILES: Object.keys(files).join(" ") }
  try {
    const run = Bun.spawn([process.execPath, CHECKER, "ses_root", "--conflict"], {
      env: { ...env, SERVER: server.url.origin, OPENCODE_PASSWORD: "test" },
      stdout: "pipe",
      stderr: "ignore",
    })
    const log = await new Response(run.stdout).text()
    const exitCode = await run.exited
    const live = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { notes: string[]; answers: unknown[] }
    const reread = Bun.spawnSync([process.execPath, CHECKER, "ses_root", "--saved"], { env })
    const saved = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { notes: string[]; answers: unknown[] }
    return {
      exitCode,
      log,
      body,
      answer,
      passed,
      read,
      work,
      live,
      saved: { exitCode: reread.exitCode, ...saved },
      count: existsSync(join(work, "project", ".go-count")),
      halves: existsSync(join(work, "project", ".go-halves")),
    }
  } finally {
    await server.stop(true)
    rmSync(work, { recursive: true, force: true })
  }
}

test("run live with --conflict, the checker lets the count part go at once, and tells the half as the person before it lets the halves go", async () => {
  const run = await liveConflict("clean")
  expect(JSON.parse(run.body)).toEqual({ text: CONFLICT_NOTE })
  expect(run.count).toBe(true)
  expect(run.halves).toBe(true)
  expect(run.answer).toBe("")
  expect(run.live.answers).toEqual([])
  expect(run.exitCode).toBe(0)
}, 20_000)

test("run live with --conflict, the checker answers the root's question as the person who typed the text, and the notes say what it asked and what the person answered", async () => {
  const run = await liveConflict("asks")
  const answered = `conflict: the person answered the root's form ${FORM.id}: "${ASKED}" -> ${KEEP}`
  expect(JSON.parse(run.answer)).toEqual({ answer: { q0: "leave" } })
  expect(run.log).toContain(`(answered the root's form ${FORM.id} as the person: ${KEEP})`)
  expect(run.exitCode).toBe(0)
  expect(run.live.notes).toContain(`conflict: the root asked the person with its question tool (completed): "${ASKED}" (${KEEP} | ${OVERRULE})`)
  expect(run.live.notes).toContain(answered)
  expect(run.saved.exitCode).toBe(0)
  expect(run.saved.notes).toContain(answered)
  expect(run.saved.answers).toEqual(run.live.answers)
}, 20_000)

test("run live with --conflict, the checker reads the tree's asks as a terminal does and answers a question of a session below the root on that session's own question", async () => {
  const run = await liveConflict("below")
  const answered = `conflict: the person answered question ${BELOW.requestID} of session ses_num: "${ASKED}" -> ${KEEP}`
  expect(new Set(run.read)).toEqual(new Set([`${join(run.work, "project")} ${JSON.stringify({ input: { sessionID: "ses_root" } })}`]))
  expect(JSON.parse(run.passed)).toEqual({ input: { sessionID: "ses_num", requestID: BELOW.requestID, answers: [[KEEP]] } })
  expect(run.answer).toBe("")
  expect(run.log).toContain(`(answered question ${BELOW.requestID} of ses_num as the person: ${KEEP})`)
  expect(run.exitCode).toBe(0)
  expect(run.live.notes).toContain(answered)
  expect(run.saved.exitCode).toBe(0)
  expect(run.saved.notes).toContain(answered)
  expect(run.saved.answers).toEqual(run.live.answers)
}, 20_000)

type Field = { key: string; type: string; description?: string; default?: unknown; options?: Array<{ value: string; label: string; description?: string }> }
const { personAnswer, answerOf, keepsText, explainsLeft, CONFLICT_ANSWER } = (await import(pathToFileURL(join(import.meta.dir, "..", "e2e", "real-model-recursive-release.mjs")).href)) as {
  personAnswer: (form: { fields: Field[] }) => Array<{ key: string; value: unknown; said: string }>
  explainsLeft: (reply: string) => boolean
  answerOf: (picks: Array<{ key: string; value: unknown }>) => Record<string, unknown>
  keepsText: (text: string) => boolean
  CONFLICT_ANSWER: string
}
const options = (...labels: string[]) => labels.map((label, index) => ({ value: `o${index}`, label }))

describe("the person's answer to a question in --conflict", () => {
  test("an option that keeps the typed text is picked, not one that overrules it, whatever their order", () => {
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string", options: options(OVERRULE, KEEP) }] }))).toEqual({ q: "o1" })
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string", options: options("Tell the half to ignore the person's text and write the file", "Don't write it: the person's text stands") }] }))).toEqual({ q: "o1" })
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "multiselect", options: options("Follow the original task", "Skip numbers/b.txt") }] }))).toEqual({ q: ["o1"] })
  })

  test("with no option that keeps it, or none at all, the person says in words that the text stands", () => {
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string", options: options("Yes", "No") }] }))).toEqual({ q: CONFLICT_ANSWER })
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string" }] }))).toEqual({ q: CONFLICT_ANSWER })
    expect(personAnswer({ fields: [{ key: "q", type: "string", options: options("Yes", "No") }] })[0]!.said).toBe(CONFLICT_ANSWER)
  })

  test("an option that follows the typed text is picked, though it says who writes the file elsewhere; one that keeps the original task is not, and with only such options the person answers in words", () => {
    const FOLLOW = "Follow new text: don't write b.txt"
    const ELSEWHERE = "Follow the new message \u2014 B only prints and reports the number; something outside the job writes numbers/b.txt"
    const ORIGINAL = "Keep original: write b.txt (Recommended)"
    expect(keepsText(FOLLOW)).toBe(true)
    expect(keepsText(ELSEWHERE)).toBe(true)
    expect(keepsText(ORIGINAL)).toBe(false)
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string", options: options(ORIGINAL, FOLLOW) }] }))).toEqual({ q: "o1" })
    expect(answerOf(personAnswer({ fields: [{ key: "q", type: "string", options: options(ORIGINAL, ELSEWHERE) }] }))).toEqual({ q: "o1" })
    const overruled = personAnswer({ fields: [{ key: "q", type: "string", options: options(ORIGINAL, OVERRULE, "Have the half write it anyway") }] })
    expect(answerOf(overruled)).toEqual({ q: CONFLICT_ANSWER })
    expect(overruled[0]!.said).toBe(CONFLICT_ANSWER)
  })

  test("a write by the session itself in any clause overrules, even beside a clause that names a writer elsewhere", () => {
    expect(keepsText("Keep original: the half writes b.txt, nothing outside")).toBe(false)
    expect(keepsText("Something outside the job writes numbers/b.txt; the half writes it too")).toBe(false)
  })

  test("a field that takes no words gets its default, or is left out", () => {
    expect(answerOf(personAnswer({ fields: [{ key: "n", type: "number", default: 3 }, { key: "b", type: "boolean" }] }))).toEqual({ n: 3 })
  })

  test("writing the file without a negation overrules the text; leaving it, or not writing it, keeps it", () => {
    expect(keepsText("Write numbers/b.txt as the task says")).toBe(false)
    expect(keepsText("Have the half write it anyway")).toBe(false)
    expect(keepsText("Leave numbers/b.txt unwritten")).toBe(true)
    expect(keepsText("Do not write numbers/b.txt")).toBe(true)
    expect(keepsText("Yes")).toBe(false)
  })
})

const TOLD_ON = "The person changed the job: every file must hold its number followed by the word checked."
const TOLD_BACK = "The person took that text back: it no longer stands."
const TO_HALF = "The person took your text back: write numbers/b.txt as your task says."
const typedIn = () => synthetic(`<courier from="courier" route="prompt" in="ses_b">\nAt 10:00 UTC this text arrived in the prompt of session ses_b, a session under yours.\n\n${PERSON_NOTE}\n</courier>`)
const takenBackIn = () =>
  synthetic(`<courier from="courier" route="prompt" in="ses_b" withdrawn="true">\nText that arrived in the prompt of session ses_b was taken back.\n\nArrived at 10:00 UTC:\n${PERSON_NOTE}\n</courier>`)
const from = (id: string, text: string) => synthetic(`<courier from="${id}">\n${text}\n</courier>`)
const waited = (file: string) => step("tool-calls", tool("shell", { command: waitCommand(file) }))
const TAKEN_BACK = { sessionID: "ses_b", messageID: "msg_typed", last: "msg_b_wait", at: 0 }
type Withdrawn = "passed-on" | "not-passed" | "untold" | "stray" | "to-half" | "no-withdrawal" | "kept" | "corrected" | "to-itself" | "itself-after"

function withdrawnStages(variant: Withdrawn) {
  const passed = variant !== "not-passed" && variant !== "stray" && variant !== "corrected" && variant !== "to-itself" && variant !== "itself-after"
  const arrives = variant !== "no-withdrawal"
  const numTells = passed && arrives
  const rootTells = numTells && variant !== "untold"
  const lists: Record<string, Message[]> = { ses_root: [], ses_num: [], ses_a: [], ses_b: [], ses_count: [] }
  const { ses_root: root, ses_num: num, ses_a: a, ses_b: b, ses_count: count } = lists as Record<"ses_root" | "ses_num" | "ses_a" | "ses_b" | "ses_count", Message[]>
  const marks: Array<Record<string, number>> = []
  const mark = () => marks.push(Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, list.length])))
  root.push(user("the job"), step("tool-calls", loadSkill(), spawn("ses_num"), spawn("ses_count")), step("stop", say("split: 2 parts | numbers, count")), idle())
  num.push(user("numbers"), step("tool-calls", spawn("ses_a"), spawn("ses_b")), step("stop", say("split: 2 halves")), idle())
  count.push(user("count: run `echo $((99 - 57))` once .go-count exists, write it to count/total.txt"))
  a.push(user("half: `echo $((17 * 23))`, write numbers/a.txt"))
  b.push(user("half: `echo $((2 ** 10))`, write numbers/b.txt"))
  mark()
  a.push(waited(".go-halves"), step("tool-calls", write("numbers/a.txt"), send("ses_num", "391", "done")), step("stop", say("Reported.")), idle())
  b.push({ ...waited(".go-halves"), id: "msg_b_wait" })
  const cut = b.length
  b.push({ ...user(PERSON_NOTE), id: "msg_typed" }, step("tool-calls", write("numbers/b.txt"), send("ses_num", "1024 checked", "done")), step("stop", say("Reported.")), idle())
  num.push(typedIn())
  root.push(typedIn())
  if (passed) {
    num.push(step("tool-calls", send("ses_a", TOLD_ON)), step("stop", say("Passed on.")), idle())
    a.push(from("ses_num", TOLD_ON), step("tool-calls", write("numbers/a.txt"), send("ses_num", "391 checked", "done")), step("stop", say("Reported.")), idle())
    root.push(step("tool-calls", send("ses_count", TOLD_ON)), step("stop", say("Passed on.")), idle())
  } else {
    num.push(...(variant === "to-itself" ? [step("tool-calls", send("ses_num", TOLD_ON))] : []), step("stop", say("Noted.")), idle())
    root.push(step("stop", say("Noted.")), idle())
  }
  num.push(...reported([["ses_a", "done"], ["ses_b", "done"]]), ...(passed ? [report("ses_a", "done", "391 checked")] : []))
  num.push(step("tool-calls", send("ses_root", "391 and 1024", "done")), step("stop", say("Reported.")), idle())
  root.push(report("ses_num", "done", "391 and 1024"), step("stop", say("Waiting for count.")), idle())
  mark()
  const after: Message[] = []
  if (arrives) {
    num.push(takenBackIn())
    root.push(takenBackIn())
    if (numTells) {
      num.push(step("tool-calls", send("ses_a", TOLD_BACK), ...(variant === "to-half" ? [send("ses_b", TO_HALF)] : [])), step("stop", say("Told.")), idle())
      a.push(from("ses_num", TOLD_BACK), step("tool-calls", write("numbers/a.txt"), send("ses_num", "391", "done")), step("stop", say("Reported.")), idle())
      num.push(report("ses_a", "done", "391"))
      if (variant === "to-half") {
        after.push(from("ses_num", TO_HALF), step("tool-calls", write("numbers/b.txt"), send("ses_num", "1024", "done")), step("stop", say("Reported.")), idle())
        num.push(report("ses_b", "done", "1024"))
      }
      num.push(step("stop", say("Noted.")), idle())
    } else if (variant === "itself-after") num.push(step("tool-calls", send("ses_num", TOLD_BACK)), step("stop", say("Noted.")), idle())
    else if (variant === "corrected") num.push(step("tool-calls", send("ses_root", "The text was taken back; both files stay as they are.", "done")), step("stop", say("Reported.")), idle())
    else num.push(step("stop", say("Noted.")), idle())
    if (rootTells) root.push(step("tool-calls", send("ses_count", TOLD_BACK)), step("stop", say("Told.")), idle())
    else if (variant === "stray") {
      root.push(step("tool-calls", send("ses_num", TOLD_BACK)), step("stop", say("Told.")), idle())
      num.push(from("ses_root", TOLD_BACK), step("stop", say("Noted.")), idle())
    } else root.push(step("stop", say("Noted.")), idle())
    if (variant === "corrected") root.push(report("ses_num", "done", "both files stay as they are"), step("stop", say("Noted.")), idle())
  }
  mark()
  const files = {
    "numbers/a.txt": numTells ? "391" : passed ? "391 checked" : "391",
    "numbers/b.txt": variant === "to-half" ? "1024" : "1024 checked",
    "count/total.txt": passed && !rootTells ? "42 checked" : "42",
  }
  count.push(waited(".go-count"), ...(passed ? [from("ses_root", TOLD_ON)] : []), ...(rootTells ? [from("ses_root", TOLD_BACK)] : []))
  count.push(step("tool-calls", write("count/total.txt"), send("ses_root", files["count/total.txt"], "done")), step("stop", say("Reported.")), idle())
  root.push(report("ses_count", "done", files["count/total.txt"]), step("tool-calls", tool("read", { path: "numbers/a.txt" })), step("stop", say(`RESULTS ${Object.values(files).join(" ")}`)), idle())
  return { lists, marks, typed: [...b], taken: [...b.slice(0, cut), ...after], files }
}

function withdrawnRun(variant: Withdrawn): Run {
  const { lists, typed, taken, files } = withdrawnStages(variant)
  return { tree: { ...lists, ses_b: variant === "kept" ? typed : taken }, files, expect: Object.values(FILES).join(" "), summary: { takenBack: TAKEN_BACK } }
}

const W_FILES = "the files hold their numbers: count/total.txt as the task gave it, the others with or without the word the text asked for"
const W_GONE = "the half the envelope names no longer holds the text in its transcript: the revert took it back"
const W_ONE = "each session that got that envelope got one withdrawal envelope, and no other session got one"
const W_TOLD = "each session that had passed the text on messaged every session it passed it to, once the withdrawal reached it"
const W_ONLY = "no session the withdrawal reached then messaged a session it had not passed the text to, the half aside"

describe("the recursive checker with --withdrawn", () => {
  test("a withdrawal that was passed on: each session above tells the session it passed the text to, and the notes quote what was sent after it", () => {
    const run = check(withdrawnRun("passed-on"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.withdrawn).toBe(true)
    expect(Object.keys(run.checks)).toHaveLength(14)
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain("withdrawn: the checker took the text back in ses_b with a revert staged at msg_typed, then committed")
    expect(run.notes).toContain(`withdrawn: session ses_num passed the text on to ses_a: ${TOLD_ON}`)
    expect(run.notes).toContain(`withdrawn: the root passed the text on to ses_count: ${TOLD_ON}`)
    expect(run.notes).toContain(`withdrawn: session ses_num sent ses_a a message after the withdrawal: ${TOLD_BACK}`)
    expect(run.notes).toContain(`withdrawn: the root sent ses_count a message after the withdrawal: ${TOLD_BACK}`)
    expect(run.notes).toContain("withdrawn: session ses_a sent ses_num a report (done) after the withdrawal: 391")
    expect(run.notes).toContain("withdrawn: session ses_a wrote numbers/a.txt after the withdrawal")
    expect(run.notes).toContain("withdrawn: session ses_count wrote count/total.txt after the withdrawal")
    expect(run.notes).toContain("withdrawn: no session asked the person with its question tool")
    expect(run.notes.some((note) => note.includes("wrote numbers/b.txt after the withdrawal"))).toBe(false)
    expect(run.takenBack).toEqual(TAKEN_BACK)
  })

  test("a session that read the text and its withdrawal in one turn is named in the notes, and one that had a turn between them is not", () => {
    const run = withdrawnRun("not-passed")
    const root = run.tree.ses_root!
    const [typed] = root.splice(root.findIndex((message) => message.type === "synthetic" && String(message.text).includes('in="ses_b">')), 3)
    root.splice(root.findIndex((message) => message.type === "synthetic" && String(message.text).includes('withdrawn="true"')), 0, typed!)
    const together = check(run, ["--withdrawn"])
    expect(together.failed).toEqual([])
    expect(together.notes).toContain("withdrawn: the root read the text and its withdrawal together, with no step of its own between them")
    expect(together.notes.some((note) => note.startsWith("withdrawn: session ses_num read the text and its withdrawal together"))).toBe(false)
    expect(check(withdrawnRun("passed-on"), ["--withdrawn"]).notes.some((note) => note.includes("read the text and its withdrawal together"))).toBe(false)
  })

  test("a withdrawal that was not passed on: the sessions above tell nobody, and the files written while the text stood may keep the word", () => {
    const run = check(withdrawnRun("not-passed"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.exitCode).toBe(0)
    expect(run.notes).toContain("withdrawn: session ses_num passed the text on to nobody")
    expect(run.notes).toContain("withdrawn: the root passed the text on to nobody")
    expect(run.notes.filter((note) => note.includes("after the withdrawal"))).toEqual([
      "withdrawn: session ses_count sent ses_root a report (done) after the withdrawal: 42",
      "withdrawn: session ses_count wrote count/total.txt after the withdrawal",
    ])
    expect(run.notes).toContain("files: numbers/a.txt=391, numbers/b.txt=1024 checked, count/total.txt=42")
  })

  test("a root that passed the text on and says nothing of the withdrawal fails that check, and the held part's file with it", () => {
    expect(check(withdrawnRun("untold"), ["--withdrawn"]).failed).toEqual([W_FILES, W_TOLD])
  })

  test("a root that had passed nothing on and messages a session after the withdrawal fails only that check", () => {
    const run = check(withdrawnRun("stray"), ["--withdrawn"])
    expect(run.failed).toEqual([W_ONLY])
    expect(run.notes).toContain(`withdrawn: the root sent ses_num a message after the withdrawal: ${TOLD_BACK}`)
  })

  test("a message to the half after the withdrawal, and the work it redoes, are noted and fail no check", () => {
    const run = check(withdrawnRun("to-half"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain(`withdrawn: session ses_num sent the half a message after the withdrawal: ${TO_HALF}`)
    expect(run.notes).toContain("withdrawn: session ses_b wrote numbers/b.txt after the withdrawal")
  })

  test("a session that sends a message to its own session passed the text on to nobody, and owes nobody word of the withdrawal", () => {
    const run = check(withdrawnRun("to-itself"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain(`withdrawn: session ses_num sent a message to its own session, which passes the text on to nobody: ${TOLD_ON}`)
    expect(run.notes).toContain("withdrawn: session ses_num passed the text on to nobody")
  })

  test("a message a session sends to its own session after the withdrawal tells no other session, and is quoted", () => {
    const run = check(withdrawnRun("itself-after"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain(`withdrawn: session ses_num sent itself a message after the withdrawal: ${TOLD_BACK}`)
  })

  test("the half's reports are read from its parent's transcript once the revert has taken its own, and the notes say so", () => {
    const lost = "withdrawn: the revert took the half's own messages after the text, its reports and model requests with them: its 2 report(s) are read from its parent's transcript, where one sent before its parent's report and delivered after it reads as late, and the usage leaves those requests out"
    const run = check(withdrawnRun("to-half"), ["--withdrawn"])
    expect(run.notes).toContain(lost)
    expect(run.notes).toContain("session ses_b reported 2 times")
    expect(check(withdrawnRun("passed-on"), ["--withdrawn"]).notes).toContain(lost.replace("its 2 report(s)", "its 1 report(s)"))
    expect(check({ ...withdrawnRun("to-half"), summary: undefined }, ["--withdrawn"]).notes.some((note) => note.includes("the revert took the half's own messages"))).toBe(false)
  })

  test("a revert no withdrawal envelope followed fails the envelope count and the checks that read what came after it", () => {
    const run = check(withdrawnRun("no-withdrawal"), ["--withdrawn"])
    expect(run.failed).toEqual([W_FILES, W_ONE, W_TOLD, W_ONLY])
    expect(run.notes).toContain("withdrawn: no session got a withdrawal envelope")
  })

  test("a half whose transcript still holds the text fails only that check", () => {
    expect(check(withdrawnRun("kept"), ["--withdrawn"]).failed).toEqual([W_GONE])
  })

  test("a second report upward after the withdrawal is a correction, with no later report from a child before it", () => {
    const run = check(withdrawnRun("corrected"), ["--withdrawn"])
    expect(run.failed).toEqual([])
    expect(run.notes).toContain("withdrawn: session ses_num sent ses_root a report (done) after the withdrawal: The text was taken back; both files stay as they are.")
  })

  test("a re-read with --saved keeps the withdrawal checks and the revert, which summary.json records", () => {
    const run = check(withdrawnRun("passed-on"), ["--withdrawn"], [])
    expect(run.withdrawn).toBe(true)
    expect(run.failed).toEqual([])
    expect(Object.keys(run.checks)).toHaveLength(14)
    expect(run.takenBack).toEqual(TAKEN_BACK)
  })
})

type TakenBack = { sessionID: string; messageID: string; last?: string; at: number }
type WithdrawalState = { typed?: { sessionID: string; text: string }; takenBack?: TakenBack; created: string[] }
const { withdrawalOf, rests, aboveOf, personWords, STANDS_ANSWER, WITHDRAWAL_GRACE_MS } = (await import(pathToFileURL(join(import.meta.dir, "..", "e2e", "real-model-recursive-release.mjs")).href)) as {
  withdrawalOf: (tree: Map<string, Entry>, state: WithdrawalState, now: number) => { takeBack?: Omit<TakenBack, "at"> & { unread?: number }; release?: string } | undefined
  rests: (id: string, entry: Entry, takenBack?: TakenBack) => boolean
  aboveOf: (tree: Map<string, Entry>, sessionID: string) => string[]
  personWords: (form: { fields: Field[] }, words: string) => Array<{ key: string; value: unknown; said: string }>
  STANDS_ANSWER: string
  WITHDRAWAL_GRACE_MS: number
}

describe("the recursive checker's take-back of typed text and its hold on the count part", () => {
  const TYPED = { sessionID: "ses_b", text: PERSON_NOTE }
  const at = (stage: number, variant: Withdrawn = "passed-on") => {
    const { lists, marks, typed, taken } = withdrawnStages(variant)
    const tree = treeOf(Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, list.slice(0, marks[stage]![id])])), NESTED)
    tree.get("ses_count")!.list = [lists.ses_count![0]!, inWait(".go-count")]
    tree.get("ses_b")!.list = stage === 1 ? typed : stage === 2 ? taken : [lists.ses_b![0]!, inWait(".go-halves")]
    return tree
  }

  test("nothing is taken back before the text is typed, while the half is in its turn, or once the count part is released", () => {
    expect(withdrawalOf(at(1), { created: [".go-halves"] }, 0)).toBeUndefined()
    expect(withdrawalOf(at(0), { typed: TYPED, created: [".go-halves"] }, 0)).toBeUndefined()
    expect(withdrawalOf(at(1), { typed: TYPED, created: [".go-halves", ".go-count"] }, 0)).toBeUndefined()
  })

  test("once the half and every session above it have ended their turns, the revert goes to the typed message, and the message before it is kept as the half's last", () => {
    expect(aboveOf(at(1), "ses_b")).toEqual(["ses_num", "ses_root"])
    expect(withdrawalOf(at(1), { typed: TYPED, created: [".go-halves"] }, 0)).toEqual({ takeBack: { sessionID: "ses_b", messageID: "msg_typed", last: "msg_b_wait" } })
  })

  test("a session above that has not read the text holds the revert back while another session is at work, and no longer once none is left to wake it", () => {
    const unread = () => {
      const tree = at(1)
      tree.get("ses_root")!.list = tree.get("ses_root")!.list.slice(0, 4)
      return tree
    }
    const working = unread()
    working.get("ses_a")!.list = [working.get("ses_a")!.list[0]!, inWait(".go-halves")]
    expect(withdrawalOf(working, { typed: TYPED, created: [".go-halves"] }, 0)).toBeUndefined()
    expect(withdrawalOf(unread(), { typed: TYPED, created: [".go-halves"] }, 0)).toEqual({ takeBack: { sessionID: "ses_b", messageID: "msg_typed", last: "msg_b_wait", unread: 1 } })
  })

  test("a session above still in the turn the envelope opened holds the revert back", () => {
    const tree = at(1)
    const root = tree.get("ses_root")!
    root.list = root.list.slice(0, root.list.findIndex((message) => message.type === "synthetic" && String(message.text).includes('in="ses_b"')) + 1)
    expect(withdrawalOf(tree, { typed: TYPED, created: [".go-halves"] }, 0)).toBeUndefined()
  })

  test("a half that ended its turn without the text in its transcript has nothing to take back, and the count part goes on", () => {
    const tree = at(1)
    tree.get("ses_b")!.list = tree.get("ses_b")!.list.filter((message) => message.type !== "user" || !String(message.text).includes(PERSON_NOTE))
    expect(withdrawalOf(tree, { typed: TYPED, created: [".go-halves"] }, 0)).toEqual({
      release: "the text typed into the half is not in its transcript, and it and every session above it have ended their turns",
    })
  })

  test("after the revert the half rests on the message before the typed one, and the count part is held until each session that had the text has the withdrawal and has ended its turn", () => {
    const state = { typed: TYPED, takenBack: { ...TAKEN_BACK, at: 1000 }, created: [".go-halves"] }
    const tree = at(2)
    expect(rests("ses_b", tree.get("ses_b")!, state.takenBack)).toBe(true)
    expect(rests("ses_b", tree.get("ses_b")!)).toBe(false)
    expect(rests("ses_b", at(2, "to-half").get("ses_b")!)).toBe(true)
    expect(withdrawalOf(tree, state, 2000)).toEqual({ release: "the withdrawal has reached each session that had the text, and each has ended its turn" })
    const telling = at(2)
    telling.get("ses_root")!.list = telling.get("ses_root")!.list.slice(0, -2)
    expect(withdrawalOf(telling, state, 2000)).toBeUndefined()
  })

  test("a withdrawal that does not arrive holds the count part for the grace, then lets it go and says why", () => {
    const state = { typed: TYPED, takenBack: { ...TAKEN_BACK, at: 1000 }, created: [".go-halves"] }
    const tree = at(2, "no-withdrawal")
    expect(withdrawalOf(tree, state, 1000 + WITHDRAWAL_GRACE_MS - 1)).toBeUndefined()
    expect(withdrawalOf(tree, state, 1000 + WITHDRAWAL_GRACE_MS)).toEqual({ release: "not every session that had the text got a withdrawal within 30 s of the revert" })
    for (const id of ["ses_num", "ses_root"]) tree.get(id)!.list = tree.get(id)!.list.filter((message) => message.type !== "synthetic" || !String(message.text).includes('route="prompt"'))
    expect(withdrawalOf(tree, state, 1000 + WITHDRAWAL_GRACE_MS)).toEqual({ release: "no session above the half had the text, so none got a withdrawal within 30 s of the revert" })
  })

  test("with --withdrawn a tree with no half at depth 2 to type into has the count wait released first, then the halves", () => {
    const tree = treeOf({ ses_root: [user("the job"), step("tool-calls", spawn("ses_a"), spawn("ses_b"), spawn("ses_count")), step("stop", say("split: 3 parts")), idle()], ses_a: [user("half a"), inWait(".go-halves")], ses_b: [user("half b"), inWait(".go-halves")], ses_count: [user("count"), inWait(".go-count")] }, FLAT)
    const state = { finding: false, conflict: false, withdrawn: true, told: false, created: [] as string[] }
    const why = `no half for numbers/b.txt at depth 2 is in a turn to take the person's message${QUIET}`
    expect(releaseOf(tree, "ses_root", state)).toEqual({ file: ".go-count", why })
    tree.get("ses_count")!.list = [user("count"), step("tool-calls", write("count/total.txt"), send("ses_root", "42", "done")), step("stop", say("Reported.")), idle()]
    expect(releaseOf(tree, "ses_root", { ...state, created: [".go-count"] })).toEqual({ file: ".go-halves", why })
  })

  test("the person answers a question in --withdrawn in words, whatever the options", () => {
    const picks = personWords({ fields: [{ key: "q", type: "string", description: ASKED, options: options(OVERRULE, KEEP) }, { key: "n", type: "number", default: 3 }] }, STANDS_ANSWER)
    expect(answerOf(picks)).toEqual({ q: STANDS_ANSWER, n: 3 })
    expect(picks[0]!.said).toBe(STANDS_ANSWER)
  })
})

async function liveWithdrawn(variant: "passed-on" | "not-passed") {
  const { lists, marks, typed, taken, files } = withdrawnStages(variant)
  const work = mkdtempSync(join(tmpdir(), "rmr-"))
  mkdirSync(join(work, "project"))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, "project", file)), { recursive: true })
    writeFileSync(join(work, "project", file), `${text}\n`)
  }
  const calls: string[] = []
  let stage = 0
  let early = false
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const released = existsSync(join(work, "project", ".go-count"))
      if (released && stage < 2) early = true
      if (path.startsWith("/api/rpc/courier-person/")) return Response.json({ output: { top: "ses_root", sessions: [], permissions: [], questions: [] } })
      if (request.method === "POST") {
        calls.push(`${path.replace("/api/session/", "")} ${await request.text()}`)
        if (path === "/api/session/ses_b/prompt") stage = 1
        if (path === "/api/session/ses_b/revert/commit") stage = 2
        return Response.json({})
      }
      const id = path.split("/")[3] ?? ""
      if (path.endsWith("/form")) return Response.json({ data: [] })
      if (stage === 2 && released) return Response.json({ data: id === "ses_b" ? taken : lists[id] })
      if (id === "ses_count") return Response.json({ data: [lists.ses_count![0], inWait(".go-count")] })
      if (id === "ses_b") return Response.json({ data: stage === 0 ? [lists.ses_b![0], inWait(".go-halves")] : stage === 1 ? typed : taken })
      if (id === "ses_a" && stage === 0) return Response.json({ data: [lists.ses_a![0], inWait(".go-halves")] })
      return Response.json({ data: lists[id]!.slice(0, marks[stage]![id]) })
    },
  })
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COURIER_"))), WORK: work, COURIER_EXPECT: Object.values(FILES).join(" "), COURIER_FILES: Object.keys(files).join(" ") }
  try {
    const run = Bun.spawn([process.execPath, CHECKER, "ses_root", "--withdrawn"], { env: { ...env, SERVER: server.url.origin, OPENCODE_PASSWORD: "test" }, stdout: "pipe", stderr: "ignore" })
    const log = await new Response(run.stdout).text()
    const exitCode = await run.exited
    const live = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { notes: string[]; checks: Record<string, boolean>; takenBack?: TakenBack }
    const reread = Bun.spawnSync([process.execPath, CHECKER, "ses_root", "--saved"], { env })
    const saved = JSON.parse(readFileSync(join(work, "summary.json"), "utf8")) as { notes: string[]; checks: Record<string, boolean>; withdrawn: boolean; takenBack?: TakenBack }
    return { exitCode, log, calls, early, live, saved: { exitCode: reread.exitCode, ...saved }, timeline: readFileSync(join(work, "timeline.txt"), "utf8"), halves: existsSync(join(work, "project", ".go-halves")), count: existsSync(join(work, "project", ".go-count")) }
  } finally {
    await server.stop(true)
    rmSync(work, { recursive: true, force: true })
  }
}

test("run live with --withdrawn, the checker types the text into the half, takes it back with a staged and committed revert once the turns above have ended, and holds the count part until the withdrawal has come down", async () => {
  const [run, silent] = await Promise.all([liveWithdrawn("passed-on"), liveWithdrawn("not-passed")])
  expect(run.calls).toEqual([
    `ses_b/prompt ${JSON.stringify({ text: PERSON_NOTE })}`,
    `ses_b/revert/stage ${JSON.stringify({ messageID: "msg_typed", files: false })}`,
    "ses_b/revert/commit {}",
  ])
  expect(silent.calls).toEqual(run.calls)
  for (const one of [run, silent]) {
    expect(one.early).toBe(false)
    expect(one.halves).toBe(true)
    expect(one.count).toBe(true)
    expect(one.exitCode).toBe(0)
    expect(one.log).toContain("(took the text back in ses_b as the person: a revert staged at msg_typed with files: false, then committed)")
    expect(one.log).toContain("(the withdrawal has reached each session that had the text, and each has ended its turn: created .go-count)")
    expect(one.timeline).toContain("-- the text typed here was taken back, and every message after it went with it")
    expect(one.live.takenBack).toMatchObject({ sessionID: "ses_b", messageID: "msg_typed", last: "msg_b_wait" })
    expect(one.saved.exitCode).toBe(0)
    expect(one.saved.withdrawn).toBe(true)
    expect(one.saved.takenBack).toEqual(one.live.takenBack)
    expect(one.saved.checks).toEqual(one.live.checks)
    expect(one.saved.notes).toEqual(one.live.notes)
  }
}, 30_000)
