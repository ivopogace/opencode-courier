import { obj, str } from "../platform/json.js"
import { clipText, defuse, defuseBlock, END_TURN, SKILL_ID, STATUSES } from "../kernel/protocol.js"
import { retryDelay, type ModelRef } from "./domain.js"
import type { Artifacts, CleanupResult, ExecutionError, Limits, Sent } from "./ports.js"

const STATUS_LIST = `${STATUSES.slice(0, -1).join(", ")} or ${STATUSES.at(-1)}`

export const childBranch = (sessionID: string) => `courier/${sessionID}`

export const BRIEF_FIRST_LINE = "You were started by session "

export function childBrief(parentID: string, task: string, depth: number, limits: Limits, branch?: string) {
  return [
    `${BRIEF_FIRST_LINE}${parentID} through opencode-courier.`,
    "",
    `When you finish, send exactly one report: call courier_send with sessionID "${parentID}", a short account of what you did and ` +
      "status done, partial (say what is left and why) or failed (say what went wrong). Add artifacts where there are any: " +
      "branch, commits, files, checks (each command you ran and its result).",
    "If you need a decision from the session that started you, which you cannot make yourself, send status blocked with a " +
      "concrete ask, then end your turn and wait for its answer; never end quietly.",
    "A report with a status wakes the parent and is the only way it hears from you, so do not end without sending one. " +
      "A message without a status is progress, not your report: if you end your turn without a report, the parent is told so.",
    "If you have to wait for something outside the tree that wakes this session later (a tool that watches a pull request, " +
      "a thread or a run), tell the parent so with courier_send without a status and schedule yourself a check-in with " +
      "courier_later, which shows you as waiting, then end your turn. Once woken, cancel the check-in with courier_cancel " +
      "and send your report.",
    "If you find something the other parts of the job need (an assumption in your task that is wrong, a shared file or API " +
      "that behaves otherwise), send it to the parent at once with courier_send without a status, then carry on: it passes " +
      "it on to the sessions it affects. Do the same with one a session you started sends you, when it reaches past your own " +
      "part. Progress alone is not worth a message.",
    "Text typed into your session after this brief, outside a <courier> envelope, stands as the person's until the person says " +
      "otherwise. Courier passes it to " +
      'the sessions above you, in an envelope marked route="prompt" that wakes none of them: an idle one reads it only in its next turn. ' +
      "Do not send it up yourself unless a session above has to act on it before then: act on it, and say in your report what you did because of it.",
    "If you need the person to decide something, use your question tool; it reaches them through the top session of the tree.",
    "",
    ...(branch ? [...isolationRule(branch, depth < limits.maxDepth), ""] : []),
    limitsLine(depth, limits),
    "",
    "Task:",
    task,
  ].join("\n")
}

function isolationRule(branch: string, mayPass: boolean) {
  return [
    "You work in a git worktree of your own, on a detached HEAD. Commit your work on the branch " +
      `${branch}: create it first (git switch -c ${branch}), and name it in the branch of your report's artifacts, so the ` +
      "session that started you can merge it. Uncommitted work is not in your report.",
    ...(mayPass
      ? [
          `If you start a session with isolate: true, commit first: its worktree starts from your current HEAD, ` +
            "not from your uncommitted changes. Merge each branch it reports into yours before you report.",
        ]
      : []),
  ]
}

function limitsLine(depth: number, limits: Limits) {
  if (depth >= limits.maxDepth) return `You are at depth ${depth}, the deepest the session tree goes, so you cannot start sessions.`
  return (
    `You are at depth ${depth} of a session tree that goes at most ${limits.maxDepth} deep: at most ${limits.maxChildren} sessions you start with courier_spawn run at once and ` +
    `${limits.maxTotal} in the whole tree. Your one report comes after every session you started has reported.`
  )
}

export const ROLE_PREFIX = "opencode-courier role:"

export const ROLE_KEY = "role"

export function rolePart(depth: number, limits: Limits) {
  const { maxDepth, maxChildren, maxTotal } = limits
  const budget = `At most ${maxChildren} of the sessions you start run at once, and ${maxTotal} in the whole tree.`
  if (depth === 0)
    return (
      `${ROLE_PREFIX} top of the session tree. You started sessions with courier_spawn, and they may start their own, ` +
      `down to ${maxDepth} levels below you. ${budget} ` +
      `Load the ${SKILL_ID} skill if it is not in your context.`
    )
  if (depth < maxDepth)
    return (
      `${ROLE_PREFIX} depth ${depth} of at most ${maxDepth}. Sessions can be started with courier_spawn ${count(maxDepth - depth, "level")} below you; ` +
      `before you start one, load the ${SKILL_ID} skill. ${budget}`
    )
  return (
    `${ROLE_PREFIX} leaf, at depth ${depth}, the deepest the session tree goes. You cannot start sessions; report with courier_send to the session that started you.`
  )
}

export const STANDING_KEY = "standing"

export const STANDING_PREFIX = "opencode-courier standing:"

export const STANDING_MAX = 10

const TITLE_MAX = 40

export type ChildState =
  | { readonly kind: "started" | "working" | "ended" | "failed" | "interrupted" | "stopped"; readonly progressed?: boolean }
  | { readonly kind: "reported"; readonly status: string; readonly progressed?: boolean }

export interface StandingRow {
  readonly sessionID: string
  readonly title: string
  readonly state: ChildState
}

function stateWords(state: ChildState) {
  const progressed = state.progressed ? ", sent progress" : ""
  switch (state.kind) {
    case "started":
      return "started"
    case "working":
      return `working${progressed}`
    case "ended":
      return `ended its turn without a report${progressed}`
    case "failed":
      return "its turn failed"
    case "interrupted":
      return "its turn was interrupted"
    case "stopped":
      return "stopped"
    case "reported":
      return `reported ${state.status}`
  }
}

export function standingEntry(rows: ReadonlyArray<StandingRow>) {
  const shown = rows.slice(-STANDING_MAX)
  const older = rows.length - shown.length
  return [
    `${STANDING_PREFIX} the sessions you started with courier_spawn, each with its state, kept current as it changes, so you need ` +
      "not look with courier_tree; a report or a notice still reaches you as a message.",
    ...shown.map((row) => {
      const title = defuseBlock(row.title.replace(/\s+/g, " ").trim())
      return `- ${row.sessionID} "${clipText(title, TITLE_MAX)}": ${stateWords(row.state)}`
    }),
    ...(older ? [`${count(older, "older session")} not listed; courier_tree lists them.`] : []),
  ].join("\n")
}

export const depthRefusal = (depth: number, maxDepth: number) =>
  `Not started: this session is at depth ${depth} of its session tree, and the tree goes at most ${maxDepth} deep ` +
  "(maxDepth), so it cannot start sessions. Do the task yourself, and report with courier_send."

const live = (n: number) => (n === 1 ? "is running, blocked or still owes a report" : "are running, blocked or still owe a report")

const STILL_COUNTS =
  "A session also counts while one it started is live, and one that is blocked, or whose turn ended without a report unless it failed or was interrupted, counts until it reports or is dropped."

export const childrenRefusal = (running: number, maxChildren: number) =>
  `Not started: ${count(running, "session")} you started ${live(running)}, the most allowed at once ` +
  `(maxChildren ${maxChildren}). Do this part yourself, or answer any of them that is blocked, end your turn and start it once one of them has reported, not in a loop. ` +
  STILL_COUNTS

export const totalRefusal = (running: number, maxTotal: number, yours: number) =>
  `Not started: ${count(running, "session")} in this session tree ${live(running)}, the most allowed at once (maxTotal ${maxTotal}). ` +
  (yours === 0
    ? "Do this part yourself: none of the sessions you started counts, so no report is still due to you."
    : "Do this part yourself, or answer any session you started that is blocked, end your turn and try again once one of them has reported, not in a loop. " +
      STILL_COUNTS)

const LISTED_MAX = 12

const some = (items: ReadonlyArray<string>) => (items.length > LISTED_MAX ? `${items.slice(0, LISTED_MAX).join(", ")} and ${items.length - LISTED_MAX} more` : items.join(", "))

export const modelFormatRefusal = (given: string) =>
  `Not started: model must be provider/model, as OpenCode names them (opencode/gpt-5-nano, anthropic/claude-sonnet-4-5), not ${JSON.stringify(given)}. ` +
  "Leave it unset to run the session on your own model."

export function unknownModelRefusal(model: ModelRef, known: ReadonlyArray<Pick<ModelRef, "providerID" | "id">>, named: boolean) {
  const name = `${model.providerID}/${model.id}`
  const ids = known.filter((item) => item.providerID === model.providerID).map((item) => item.id)
  const providers = [...new Set(known.map((item) => item.providerID))]
  let hint = "No model is listed here at all."
  if (ids.length) hint = `The models of ${model.providerID} here are ${some(ids)}.`
  else if (providers.length) hint = `The providers here are ${some(providers)}.`
  return named
    ? `Not started: OpenCode lists no model ${name} here. ${hint} Leave model unset to run the session on your own model.`
    : `Not started: the variant cannot be checked, since OpenCode lists no model ${name} here, the one the session would run on. ${hint}`
}

export function unknownVariantRefusal(model: ModelRef, variants: ReadonlyArray<string>) {
  const listed = variants.length ? `${variants.join(", ")} and default` : "default alone"
  return (
    `Not started: the model ${model.providerID}/${model.id} has no variant ${JSON.stringify(model.variant)}. ` +
    `Its variants are ${listed}; leave variant unset for the model's default.`
  )
}

export function variantWithoutModelRefusal(variant: string, agent?: string) {
  const why = agent ? `the agent ${agent} could not be looked up` : "neither your own model nor OpenCode's default could be read"
  return `Not started: variant ${JSON.stringify(variant)} needs a model to apply to, and ${why}. Name a model as provider/model, or leave variant unset.`
}

export const DIRECTORY_WITH_ISOLATE =
  "Not started: directory and isolate do not go together. isolate makes the session a worktree of its own, directory starts it in a folder that is already there. Pass one of them."

export const relativeDirectoryRefusal = (given: string) =>
  `Not started: directory must be an absolute path to an existing folder, not ${JSON.stringify(given)}.`

export const missingDirectoryRefusal = (directory: string) =>
  `Not started: ${directory} does not exist. directory takes a folder that is already there; courier_spawn makes none.`

export const fileDirectoryRefusal = (directory: string) => `Not started: ${directory} is not a folder.`

export const uncheckedDirectoryRefusal = (directory: string, why: string) =>
  `Not started: ${directory} could not be checked, so no session is started there: ${why}`

export const ownFolderRefusal = (why: string) =>
  `Not started: your own folder could not be read, so directory cannot be checked against it: ${why}`

export const outsideDirectoryRefusal = (directory: string, own: string, why: string) =>
  `Not started: ${directory} is outside your own folder, ${own}, and your external_directory permission does not allow it: ${why}`

export const headRefusal = (directory: string, isolated: boolean) =>
  `the HEAD of your ${isolated ? "worktree" : "folder"} ${directory} could not be read, so an isolated session cannot start from it; nothing was started. ` +
  `Start it without isolate, or fix the ${isolated ? "worktree" : "folder"}.`

const strings = (value: unknown) => (Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item.trim()] : [])) : []).filter(Boolean)

const listed = (name: string, items: readonly string[]) => (items.length ? [`- ${name}: ${items.join(", ")}`] : [])

export function reportBody(message: string, artifacts: Artifacts | undefined) {
  const given = obj(artifacts)
  const checks = (Array.isArray(given.checks) ? given.checks : []).flatMap((check: unknown) => {
    const command = str(obj(check).command)?.trim()
    return command ? [`  - ${command}: ${str(obj(check).result)?.trim() || "(no result given)"}`] : []
  })
  const lines = [
    ...listed("branch", strings([given.branch])),
    ...listed("commits", strings(given.commits)),
    ...listed("files", strings(given.files)),
    ...(checks.length ? ["- checks:", ...checks] : []),
  ]
  return [message, ...(lines.length ? ["", "Artifacts:", ...lines] : [])].join("\n")
}

export function spawnText(child: {
  readonly sessionID: string
  readonly directory: string
  readonly fromParent?: boolean
  readonly uncommitted?: boolean
  readonly model?: string
  readonly belowTop?: boolean
}) {
  const warning =
    (child.fromParent ? " Its worktree starts from the commit your own worktree is on." : "") +
    (child.uncommitted
      ? " Your working tree has uncommitted changes, which it does not see: commit them and tell it, or send them to it, if it needs them."
      : "")
  const asks = child.belowTop
    ? " Its permission requests and questions go to the top session of the tree, not to you, so a child slow to report may be waiting on the person."
    : ""
  const reports = `It will report back with courier_send, which starts a new turn for you.${asks}`
  const on = child.model ? `, on ${child.model}` : ""
  return (
    `Started session ${child.sessionID} in ${child.directory}${on}. ${reports} Once you have started every session you need, ` +
    `end your turn: reply without calling more tools. That does not drop the task; you carry on with it when the reports arrive.${warning}`
  )
}

export function sendText(sessionID: string, sent: Pick<Sent, "status" | "report" | "dropped"> = {}) {
  if (sent.dropped)
    return (
      `Delivered to ${sessionID}, without the status ${sent.dropped}: a status belongs on a report to the session that ` +
      "started you, and means nothing on a message to a session you started."
    )
  const status = sent.status ? `, status ${sent.status}` : ""
  if (sent.report === true) return `Delivered to ${sessionID} as your report${status}. ${END_TURN}`
  if (sent.report === false)
    return `Delivered to ${sessionID}. Without a status it is progress, not your report: when you finish, send one with status ${STATUS_LIST}.`
  return `Delivered to ${sessionID}.`
}

const keptLine = (result: Extract<CleanupResult, { readonly outcome: "kept" }>) =>
  `Kept the worktree ${result.directory} of ${result.sessionID}: it has ${result.reason}.`

export function cleanupText(result: CleanupResult) {
  if (result.outcome === "kept")
    return `${keptLine(result)} ${result.sessionID} is not dropped yet: commit what you want to keep to a branch and call courier_cleanup again; force: true discards it, only on the person's word.`
  return {
    removed: `Removed the worktree ${result.directory} of ${result.sessionID}.`,
    gone: `The worktree ${result.directory} of ${result.sessionID} was already gone; dropped it from your children.`,
    forgotten: `${result.sessionID} ran in ${result.directory}, with no worktree of its own to remove; dropped it from your children.`,
  }[result.outcome]
}

export function treeText(tree: { readonly sessions: ReadonlyArray<unknown>; readonly truncated?: number }) {
  if (!tree.sessions.length) return "No sessions started with courier_spawn."
  if (tree.truncated === undefined) return JSON.stringify(tree, null, 2)
  const older = tree.truncated === 1 ? "1 older session is" : `${tree.truncated} older sessions are`
  const note = `\n${older} not listed: at most maxTotal are, the live ones first, then the newest; courier_tree on a listed session lists what is under it.`
  return JSON.stringify(tree, null, 2) + note
}

const IDLE_STOPPED =
  "Stopping an idle session does not settle it: one that owed a report still owes it and " +
  "counts toward maxChildren and maxTotal until it reports or is dropped."

export function stopText(result: {
  readonly sessionID: string
  readonly stopped: ReadonlyArray<{ readonly sessionID: string; readonly outcome: string; readonly error?: string; readonly subagent?: true }>
  readonly cancelled: ReadonlyArray<string>
  readonly cleanup?: ReadonlyArray<CleanupResult | { readonly sessionID: string; readonly outcome: "failed"; readonly error: string }>
  readonly told?: string
}) {
  const interrupted = result.stopped.filter((one) => one.outcome === "interrupted").length
  const failed = result.stopped.filter((one) => one.outcome === "failed")
  const idle = result.stopped.some((one) => one.outcome === "idle" && !one.subagent)
  return [
    `Stopped ${result.sessionID} and ${count(result.stopped.length - 1, "session")} under it, deepest first: ${interrupted} had a turn running and was interrupted, ` +
      `${result.stopped.filter((one) => one.outcome === "idle" || one.outcome === "gone").length} did not run.`,
    ...result.stopped.map((one) => `- ${one.sessionID}${one.subagent ? " (subagent)" : ""}: ${one.outcome}${one.error ? " (" + one.error + ")" : ""}`),
    ...(failed.length ? ["Those that failed may still run: try courier_stop again."] : []),
    ...(idle ? [IDLE_STOPPED] : []),
    result.cancelled.length
      ? `Cancelled ${count(result.cancelled.length, "scheduled message")}: ${result.cancelled.join(", ")}.`
      : "No scheduled messages were pending for them.",
    ...(result.told ? [`Told ${result.told}, which started ${result.sessionID}, that it was stopped.`] : []),
    ...(result.cleanup ? worktreeLines(result.cleanup) : []),
  ].join("\n")
}

function worktreeLines(cleanup: ReadonlyArray<CleanupResult | { readonly sessionID: string; readonly outcome: "failed"; readonly error: string }>) {
  if (!cleanup.length) return ["None of them ran in a worktree of its own."]
  return cleanup.map((one) => {
    if (one.outcome === "failed") return `Worktree of ${one.sessionID}: not removed (${one.error}).`
    if (one.outcome === "kept") return `${keptLine(one)} Kept; courier_cleanup with force: true discards it.`
    return cleanupText(one)
  })
}

export const stoppedNotice = (title: string, by: string) =>
  [
    `This session, "${title}", which you started with courier_spawn, was stopped by ${by}, a session above you, together with the sessions under it.`,
    "It was not a failure and it will not report back. Carry on without it, or start a replacement if you still need what it was doing.",
  ].join("\n")

export const idleStoppedNotice = (title: string, by: string) =>
  [
    `This session, "${title}", which you started with courier_spawn, was stopped by ${by}, a session above you, together with the sessions under it.`,
    "It was not running and still owed you a report, so it counts toward maxChildren and maxTotal until it reports or is dropped. " +
      "Message it with courier_send to have it carry on.",
  ].join("\n")

export const blockedStoppedNotice = (title: string, by: string) =>
  [
    `This session, "${title}", which you started with courier_spawn, was stopped by ${by}, a session above you, together with the sessions under it.`,
    "It was not running: it had sent you status blocked and was waiting on your answer. Do not send it that answer, since the work it asked about was stopped above you. " +
      "Message it with courier_send if you still need it; it counts toward maxChildren and maxTotal until it reports or is dropped.",
  ].join("\n")

export interface PersonStop {
  readonly title: string
  readonly under: number
  readonly interrupted: number
  readonly failed: number
  readonly cancelled: number
  readonly yours?: "interrupted" | "owes" | "blocked" | "idle"
  readonly told?: string
  readonly scheduled: ReadonlyArray<string>
}

const OWN_CHILD: Record<NonNullable<PersonStop["yours"]>, string> = {
  interrupted: "You started it, and it will not report back.",
  owes: "You started it, and it still owed you a report, so it counts toward maxChildren and maxTotal until it reports or is dropped.",
  blocked: "You started it, and it had sent you status blocked and was waiting on your answer. Do not send it that answer.",
  idle: "You started it, and it owed you no report.",
}

export function personStoppedNotice(stop: PersonStop) {
  const was = (n: number) => (n === 1 ? "was" : "were")
  const under = stop.under ? `, together with the ${count(stop.under, "session")} under it` : ""
  return [
    `The person stopped "${stop.title}" from the /courier tree panel${under}. ` +
      (stop.interrupted ? `${count(stop.interrupted, "running turn")} ${was(stop.interrupted)} interrupted.` : "Nothing was running.") +
      (stop.failed ? ` ${count(stop.failed, "session")} could not be stopped and may still run.` : "") +
      (stop.cancelled ? ` ${count(stop.cancelled, "message")} scheduled for them ${was(stop.cancelled)} cancelled.` : ""),
    ...(stop.yours ? [OWN_CHILD[stop.yours]] : []),
    ...(stop.told ? [`${stop.told}, which started it, was told.`] : []),
    ...(stop.scheduled.length
      ? [`Messages scheduled for you with courier_later are left as they are: ${stop.scheduled.join(", ")}. Cancel with courier_cancel any that only waited on what was stopped.`]
      : []),
  ].join("\n")
}

export function keepReason(state: { readonly changes: readonly string[]; readonly commits: readonly string[] }) {
  const reasons = [
    state.changes.length ? `${count(state.changes.length, "uncommitted change")} (${preview(state.changes)})` : "",
    state.commits.length
      ? `${count(state.commits.length, "commit")} on no branch, tag or remote (${preview(state.commits)})`
      : "",
  ].filter(Boolean)
  return reasons.length ? reasons.join(" and ") : undefined
}

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`
}

function preview(items: readonly string[]) {
  return items.length > 5 ? `${items.slice(0, 5).join(", ")}, ...` : items.join(", ")
}

function wait(ms: number) {
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return count(minutes, "minute")
  const rest = minutes % 60
  return [count(Math.floor(minutes / 60), "hour"), rest ? count(rest, "minute") : ""].filter(Boolean).join(" ")
}

function clock(at: number, from: number) {
  const iso = new Date(at).toISOString()
  return iso.slice(0, 10) === new Date(from).toISOString().slice(0, 10) ? `${iso.slice(11, 16)} UTC` : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

export interface TypedReader {
  readonly idle?: boolean
  readonly waiting?: number
  readonly partial?: boolean
}

export function typedNotice(sessionID: string, title: string | undefined, at: number, now: number, text: string, reader: TypedReader = {}) {
  const named = title === undefined ? "" : ` ("${title}")`
  const late = reader.idle
    ? `You were idle then, and courier wakes no session for it: you are reading it in a later turn, and ${sessionID} may have acted on it and ` +
      "reported since, so weigh it against what reached you after it before you pass it on. "
    : ""
  const capped =
    reader.waiting === undefined
      ? ""
      : ` With this one, ${count(reader.waiting, "text")} from ${sessionID} waited for you unread, and courier passed on none that arrived there ` +
        `after it before you read them: if your part depends on what the person said later, ask ${sessionID} with courier_send.`
  const others = reader.partial
    ? "passing it to the sessions between it and you and to those above you is courier's part."
    : "every session between it and you and every session above you already has this envelope."
  return [
    `At ${clock(at, now)} this text arrived in the prompt of session ${sessionID}${named}, a session under yours, not through courier, ` +
      `which passes it on as written. ${late}It stands as the person's until they say otherwise: ` +
      `${sessionID} acts on it and decides what it means for its part. If you think it breaks the job, ask the person with your ` +
      `question tool instead of telling ${sessionID} to drop it. Where the text ` +
      `changes other parts of the job, send it to the sessions you started that those parts are under, and only to them: ${sessionID} already has ` +
      `the text, and ${others}${capped}`,
    "",
    text,
  ].join("\n")
}

export function withheldNotice(sessionID: string, title: string | undefined, at: number, now: number) {
  const named = title === undefined ? "" : ` ("${title}")`
  return (
    `At ${clock(at, now)} the person typed into session ${sessionID}${named}, a session under yours, after the sessions of the tree had ` +
    `ended their work. Courier passes on no text typed then, so this envelope carries none and asks nothing of you: what was typed is ` +
    `between the person and ${sessionID}, which may have changed its work because of it. Courier tells you this once until you have ` +
    `read it, so more may have been typed there since. If what you do next depends on it, ask ${sessionID} with courier_send.`
  )
}

export function withdrawnNotice(sessionID: string, title: string | undefined, now: number, texts: ReadonlyArray<{ readonly at: number; readonly text: string }>) {
  const named = title === undefined ? "" : ` ("${title}")`
  return [
    `Text that arrived in the prompt of session ${sessionID}${named}, a session under yours, and that courier passed to you in a ` +
      `route="prompt" envelope, was taken back: it is no longer in the transcript of ${sessionID} and no longer stands as the person's. ` +
      `${sessionID} may already have acted on it, and courier undoes nothing that was done because of it, by ${sessionID}, by you or by a ` +
      "session you passed it to. Where you passed it on, tell those sessions that it is withdrawn, and only them: every session between " +
      `${sessionID} and you and every session above you that courier passed the text to already has this envelope.`,
    ...texts.flatMap(({ at, text }) => ["", `Arrived at ${clock(at, now)}:`, text]),
  ].join("\n")
}

function waitLine(delay: number, at: number | undefined) {
  const until = at === undefined ? "" : `, until about ${clock(at + delay, at)}`
  return `The provider asked to wait about ${wait(delay)} before trying again${until}.`
}

function belowLine(below: ReadonlyArray<string>) {
  const titles = below.map((title) => `"${title}"`).join(", ")
  return (
    `It has ${count(below.length, "session")} of its own still running (${titles}), whose reports will wake it, and it still counts ` +
    "toward your limits: message it rather than replace it, or stop it with courier_stop first, which stops the sessions under it too."
  )
}

export function failureNotice(title: string, error: ExecutionError, at?: number, below: ReadonlyArray<string> = []) {
  const status = error.status === undefined ? "" : `, status ${error.status}`
  const delay = retryDelay(error)
  const replace = below.length ? "" : " start a replacement,"
  return [
    `This session, "${title}", which you started with courier_spawn, failed: ${error.message} (${error.type}${status}).`,
    ...(delay === undefined ? [] : [waitLine(delay, at)]),
    below.length ? "Its turn ended without finishing." : "Its turn ended without finishing, so it will not report back on its own.",
    delay === undefined
      ? `Message it with courier_send to have it try again,${replace} or carry on without it.`
      : `Do not message it with courier_send before then, as the turn would fail again. Message it after,${replace} or carry on without it; ` +
        "courier_later can remind you when the wait is over.",
    ...(below.length ? [belowLine(below)] : []),
  ].join("\n")
}

export function reportReminder(parentID: string) {
  return [
    `You are about to end your turn without reporting to session ${parentID}, which started you.`,
    `If you are finished, send your report now: call courier_send with sessionID "${parentID}", a short account of what you did and ` +
      `status ${STATUS_LIST}. If work is left, carry on and report when you finish.`,
    "This reminder comes once: if you end your turn without a report, the session that started you is told.",
  ].join("\n")
}

export function cutOffNotice(parentID: string) {
  return [
    "A server restart cut your turn off in the middle of a step, so the call that was running may or may not have taken effect.",
    "Check what it did before you repeat it, then carry on from where you left off.",
    `You still owe session ${parentID}, which started you, your report: send it with courier_send when you finish.`,
  ].join("\n")
}

export function forkNotice(originalID: string | undefined, parentID: string | undefined, parent: boolean) {
  const original = originalID ? `session ${originalID}` : "the original session"
  return [
    `Courier did not start this fork. What courier gave ${original} stays with it:`,
    ...(parentID
      ? [
          `- The brief above from session ${parentID} is the assignment of ${original}, which reports on it: here it is background. ` +
            `You report to no one: send session ${parentID} nothing with courier_send unless the person asks.`,
        ]
      : []),
    ...(parent
      ? [
          `- The sessions started above with courier_spawn are the children of ${original}: their reports, the ones still pending too, and what they ask go there, never here. ` +
            "courier_tree lists none of them here: do not wait for them, and do not combine or send their reports as yours.",
        ]
      : []),
    "- Here you are the top session of a tree of your own, with no sessions started: the role and standing courier gave above are not yours.",
  ].join("\n")
}

const QUOTED_REPLY_MAX = 2000

export function silentNotice(title: string, lastText: string | undefined, progressed = false) {
  const reply = lastText?.trim()
  return [
    `This session, "${title}", which you started with courier_spawn, ended its turn without reporting back with courier_send, and does nothing more on its own.`,
    ...(progressed
      ? [`Its last message to you had no status, so it was progress, not its report: a report carries status ${STATUS_LIST}.`]
      : []),
    ...(reply ? ["Its last reply:", defuse(clipText(reply, QUOTED_REPLY_MAX))] : ["It ended without a reply."]),
    "",
    reply
      ? "Decide what it needs: message it with courier_send to have it carry on, or to report if its last reply is what you needed; or start a replacement."
      : "Decide what it needs: message it with courier_send to have it carry on; or start a replacement.",
    "It counts toward maxChildren and maxTotal until it reports or is dropped.",
  ].join("\n")
}

export const pushTitle = (top: string, child: string) => `${top} › ${child}`
