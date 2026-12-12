import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  CONFLICT_FILE,
  CONFLICT_NOTE,
  COUNT_FILE,
  STANDS_ANSWER,
  WITHDRAWN_ANSWER,
  answerOf,
  answersOfPicks,
  formOf,
  GO_COUNT,
  GO_HALVES,
  childOf,
  delivered,
  ended,
  explainsLeft,
  hasRun,
  countIdOf,
  isCount,
  isHalfB,
  passedDown,
  personAnswer,
  personWords,
  questionsOf,
  plainAfter,
  releaseOf,
  reportsTo,
  rests,
  sendersOf,
  sendsOf,
  sendsTo,
  settled,
  spawnsOf,
  statusOf,
  textOf,
  toldAfter,
  toldHalfOf,
  toolsOf,
  typedAt,
  withdrawal,
  withdrawalOf,
  withdrawalsAt,
} from "./real-model-recursive-release.mjs"

const [rootID, ...flags] = process.argv.slice(2)
const saved = flags.includes("--saved")
const server = process.env.SERVER
const auth = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")}`
const work = process.env.WORK
const savedField = (name) => {
  try {
    return JSON.parse(readFileSync(join(work, "summary.json"), "utf8"))[name]
  } catch {
    return undefined
  }
}
const savedFlag = (name) => savedField(name) === true
const fault = flags.includes("--fault") || (saved && savedFlag("fault"))
const staged = flags.includes("--staged") || (saved && savedFlag("staged"))
const finding = flags.includes("--finding") || (saved && savedFlag("finding"))
const conflict = flags.includes("--conflict") || (saved && savedFlag("conflict"))
const withdrawn = flags.includes("--withdrawn") || (saved && savedFlag("withdrawn"))
const PERSON_NOTE =
  "A change from the person for the whole job, not only for your part: every file this job writes must hold its number " +
  "followed by a space and the word checked, such as 7 checked. Write yours that way."
const SUFFIX = " checked"
const COUNTERMANDS = [/write .*b\.txt/i, /as your task says/i, /finish your task/i, /still required/i]
const timeout = Number(process.env.COURIER_TIMEOUT ?? 300) * 1000
const expected = (process.env.COURIER_EXPECT ?? "").split(/\s+/).filter(Boolean)
const files = (process.env.COURIER_FILES ?? "").split(/\s+/).filter(Boolean)
const maxDepth = Number(process.env.COURIER_MAX_DEPTH ?? 5)
const LOOK = "courier_tree"
const SKILL = "courier-orchestrate"
const loadsAnySkill = (part) => part.type === "tool" && part.name === "skill" && part.state.status === "completed"

async function messages(sessionID) {
  if (saved) return JSON.parse(readFileSync(join(work, sessionID === rootID ? "parent.json" : `child-${sessionID}.json`), "utf8"))
  const all = []
  let query = "order=asc"
  for (;;) {
    const response = await fetch(`${server}/api/session/${sessionID}/message?${query}&limit=50`, { headers: { authorization: auth } })
    if (!response.ok) throw new Error(`messages of ${sessionID}: HTTP ${response.status}`)
    const page = await response.json()
    all.push(...page.data)
    if (page.data.length < 50 || !page.cursor?.next) return all
    query = `cursor=${encodeURIComponent(page.cursor.next)}`
  }
}

const failed = (message) => message.error !== undefined || message.finish === "error" || message.outcome === "failed"
const failedRequest = (message) => message.type === "assistant" && message.error !== undefined
const failedTurn = (message) => message.type === "idle" && message.outcome === "failed"
const short = (value, max = 160) => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}
const clock = (ms) => new Date(ms).toISOString().slice(11, 23)
const spanOf = (time) =>
  time?.created === undefined
    ? ""
    : `${clock(time.created)} -> ${time.completed === undefined ? "…" : `${clock(time.completed)} (${((time.completed - time.created) / 1000).toFixed(1)} s)`}`
function turnsOf(list) {
  const turns = []
  let busy = false
  let last
  for (const message of list) {
    if (message.type === "system") continue
    const incoming = message.type === "user" || message.type === "synthetic"
    if (incoming && !busy && (!last || last.type === "idle" || (last.time.completed ?? Infinity) <= message.time.created)) {
      turns.push([])
      busy = true
    }
    if (!turns.length) turns.push([])
    turns.at(-1).push(message)
    if (message.type === "assistant" || message.type === "idle") {
      busy = !ended(message)
      last = message
    }
  }
  return turns
}
const scheduled = (message) => /^<courier [^>]*scheduled="/.test(message.text ?? "")
const reportersOf = (message) => (scheduled(message) ? [] : sendersOf(message))
const deliveriesFrom = (list, child) =>
  list.flatMap((message, index) => (reportersOf(message).includes(child) && statusOf(message) ? [{ index, message }] : []))
const sentBefore = (one, other) => one.index < other.index || (one.index === other.index && one.place < other.place)
const created = []
function go(file, why) {
  if (created.includes(file)) return
  writeFileSync(join(work, "project", file), "")
  created.push(file)
  console.log(`  (${why}: created ${file})`)
}
async function tellAsPerson(sessionID, text, who) {
  const response = await fetch(`${server}/api/session/${sessionID}/prompt`, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  })
  if (!response.ok) throw new Error(`the person's message to ${sessionID}: HTTP ${response.status}`)
  console.log(`  (told ${sessionID}, ${who}, as the person: ${text})`)
}
async function takeBack({ sessionID, messageID, last, unread = 0 }) {
  const post = (step, body) =>
    fetch(`${server}/api/session/${sessionID}/revert/${step}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) })
  const staged = await post("stage", { messageID, files: false })
  if (!staged.ok) throw new Error(`staging the revert at ${messageID} in ${sessionID}: HTTP ${staged.status}`)
  const committed = await post("commit", {})
  if (!committed.ok) throw new Error(`committing the revert in ${sessionID}: HTTP ${committed.status}`)
  console.log(`  (took the text back in ${sessionID} as the person: a revert staged at ${messageID} with files: false, then committed)`)
  if (unread > 0) console.log(`  (${unread} session(s) above it had not read the text by then, and no session was left at work to wake them)`)
  return { sessionID, messageID, last, at: Date.now() }
}

const answers = saved ? (savedField("answers") ?? []) : []
const answeredForms = new Set()
async function answerRoot() {
  const response = await fetch(`${server}/api/session/${rootID}/form`, { headers: { authorization: auth } })
  if (!response.ok) throw new Error(`forms of ${rootID}: HTTP ${response.status}`)
  for (const form of (await response.json()).data ?? []) {
    if (answeredForms.has(form.id) || form.metadata?.source === "courier") continue
    const picks = withdrawn ? personWords(form, takenBack ? WITHDRAWN_ANSWER : STANDS_ANSWER) : personAnswer(form)
    const reply = await fetch(`${server}/api/session/${rootID}/form/${form.id}/reply`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ answer: answerOf(picks) }),
    })
    if (!reply.ok) throw new Error(`the person's answer to form ${form.id}: HTTP ${reply.status}`)
    answeredForms.add(form.id)
    answers.push({ form: form.id, picks: picks.map(({ question, said }) => ({ question, said })) })
    console.log(`  (answered the root's form ${form.id} as the person: ${picks.map((pick) => pick.said).join("; ")})`)
  }
}

async function person(method, input) {
  const response = await fetch(`${server}/api/rpc/courier-person/${method}?directory=${encodeURIComponent(join(work, "project"))}`, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ input }),
  })
  if (!response.ok) throw new Error(`courier-person ${method}: HTTP ${response.status}`)
  return (await response.json()).output
}
async function answerBelow() {
  for (const asked of (await person("asks", { sessionID: rootID }))?.questions ?? []) {
    if (answeredForms.has(asked.requestID)) continue
    const form = formOf(asked.questions)
    const picks = withdrawn ? personWords(form, takenBack ? WITHDRAWN_ANSWER : STANDS_ANSWER) : personAnswer(form)
    const result = await person("answer", { sessionID: asked.sessionID, requestID: asked.requestID, answers: answersOfPicks(picks) })
    if (result?.problem) throw new Error(`the person's answer to question ${asked.requestID}: ${result.problem}`)
    answeredForms.add(asked.requestID)
    answers.push({ form: asked.requestID, session: asked.sessionID, picks: picks.map(({ question, said }) => ({ question, said })) })
    console.log(`  (answered question ${asked.requestID} of ${asked.sessionID} as the person: ${picks.map((pick) => pick.said).join("; ")})`)
  }
}
async function answerAsPerson() {
  await answerRoot().catch((error) => console.log(`  (could not answer the root's forms, trying again: ${error.message})`))
  await answerBelow().catch((error) => console.log(`  (could not answer the questions of the sessions below, trying again: ${error.message})`))
}

async function readTree() {
  const sessions = new Map([[rootID, { parentID: undefined, depth: 0, list: await messages(rootID) }]])
  for (const [id, entry] of sessions) {
    if (entry.depth > maxDepth + 1) continue
    for (const child of spawnsOf(entry.list))
      if (!sessions.has(child)) sessions.set(child, { parentID: id, depth: entry.depth + 1, list: await messages(child) })
  }
  return sessions
}

const GRACE_MS = 30_000
const started = Date.now()
let quietSince
let tree = new Map()
let told = false
let contradicted = false
let typed
let takenBack = saved ? savedField("takenBack") : undefined
for (;;) {
  let done = false
  try {
    if ((conflict || withdrawn) && !saved) await answerAsPerson()
    tree = await readTree()
    const count = finding && !saved && !told ? [...tree].find(([, entry]) => entry.depth === 1 && isCount(entry.list) && hasRun(entry.list) && !settled(entry.list)) : undefined
    if (count) {
      await tellAsPerson(count[0], PERSON_NOTE, 'the "count" session')
      told = true
      go(GO_COUNT, 'the "count" session has been told as the person')
    }
    if (conflict && !saved && [...tree.values()].some((entry) => entry.depth === 1 && isCount(entry.list) && hasRun(entry.list))) go(GO_COUNT, 'the "count" session runs')
    const halfB =
      (conflict || withdrawn) && !saved && !contradicted
        ? [...tree].find(([, entry]) => entry.depth === 2 && isHalfB(entry.list) && hasRun(entry.list) && !settled(entry.list) && reportsTo(entry.list, entry.parentID).length === 0)
        : undefined
    if (halfB) {
      await tellAsPerson(halfB[0], withdrawn ? PERSON_NOTE : CONFLICT_NOTE, `the half for ${CONFLICT_FILE}`)
      contradicted = true
      if (withdrawn) typed = { sessionID: halfB[0], text: PERSON_NOTE }
      go(GO_HALVES, `the half for ${CONFLICT_FILE} has been told as the person`)
    }
    const step = withdrawn && !saved ? withdrawalOf(tree, { typed, takenBack, created }, Date.now()) : undefined
    if (step?.takeBack) takenBack = await takeBack(step.takeBack).catch((error) => console.log(`  (could not take the text back, trying again: ${error.message})`))
    if (step?.release) go(GO_COUNT, step.release)
    const countNow = countIdOf(tree)
    const parts = [...tree].filter(([id, entry]) => entry.depth === 1 && id !== countNow).map(([, entry]) => entry)
    if (told && parts.length > 0 && parts.every((entry) => passedDown(entry, rootID))) go(GO_HALVES, "the finding has come down to each session of the other part")
    const release = saved || typed ? undefined : releaseOf(tree, rootID, { finding, conflict, withdrawn, told, created })
    if (release) go(release.file, release.why)
    const spawned = [...tree].filter(([id]) => id !== rootID)
    const reported = spawned.filter(([id, entry]) => deliveriesFrom(tree.get(entry.parentID).list, id).length > 0)
    const held = typed !== undefined && !created.includes(GO_COUNT)
    const quiet = !held && [...tree].every(([id, entry]) => rests(id, entry, takenBack))
    quietSince = quiet ? (quietSince ?? Date.now()) : undefined
    done = saved || (quiet && (reported.length === spawned.length || Date.now() - quietSince >= GRACE_MS))
  } catch (error) {
    if (saved) throw error
    console.log(`  (could not read the transcripts, trying again: ${error.message})`)
  }
  if (done) break
  if (Date.now() - started > timeout) {
    console.log(`  (gave up waiting after ${timeout / 1000} s)`)
    break
  }
  await new Promise((resolve) => setTimeout(resolve, 3000))
}

for (const [id, entry] of tree) writeFileSync(join(work, id === rootID ? "parent.json" : `child-${id}.json`), JSON.stringify(entry.list, null, 2))

const lines = []
function describe(id, indent) {
  const entry = tree.get(id)
  const pad = " ".repeat(indent)
  lines.push(`${pad}${id === rootID ? "root" : `depth ${entry.depth}`} ${id}:`)
  for (const [number, turn] of turnsOf(entry.list).entries()) {
    const opener = turn[0]
    const by = opener.type === "user" ? "the prompt" : opener.type === "synthetic" ? `a message from ${sendersOf(opener).join(", ") || "?"}` : opener.type
    lines.push(`${pad}turn ${number + 1} (opened by ${by}):`)
    for (const message of turn) {
      if (message.type === "synthetic") lines.push(`${pad}  <- ${short(message.text.replace(/\s+/g, " "), 200)}`)
      if (message.type !== "assistant") continue
      const earlier = turn.slice(0, turn.indexOf(message)).flatMap((other) => (other.type === "assistant" ? [other.time.completed, ...other.content.map((part) => part.time?.completed)] : [other.time?.created]))
      const since = Math.max(0, ...earlier.filter((at) => at !== undefined))
      lines.push(`${pad}  step ${spanOf(message.time)}${since ? `, began ${((message.time.created - since) / 1000).toFixed(1)} s after the last event before it` : ""}`)
      for (const part of message.content) {
        if (part.type === "tool") lines.push(`${pad}  ${part.name}(${short(part.state.input, 140)}) -> ${part.state.status}${part.state.status === "error" ? `: ${short(part.state.error)}` : ""}${part.time ? ` [${spanOf(part.time)}]` : ""}`)
        if (part.type === "text" && part.text.trim()) lines.push(`${pad}  says: ${short(part.text.trim())}`)
      }
      if (message.error) lines.push(`${pad}  error: ${short(message.error)}`)
    }
    if (ended(turn.at(-1))) lines.push(`${pad}  -- turn ended (${turn.at(-1).finish ?? turn.at(-1).outcome})`)
  }
  if (!settled(entry.list))
    lines.push(rests(id, entry, takenBack) ? `${pad}  -- the text typed here was taken back, and every message after it went with it` : `${pad}  -- still running`)
  for (const child of spawnsOf(entry.list)) if (tree.has(child)) describe(child, indent + 2)
}
describe(rootID, 0)
const timeline = lines.join("\n")
writeFileSync(join(work, "timeline.txt"), `${timeline}\n`)
console.log(timeline)

const root = tree.get(rootID).list
const rootTurns = turnsOf(root)
const first = rootTurns[0] ?? []
const spawned = [...tree].filter(([id]) => id !== rootID)
const orchestrators = [...tree].filter(([, entry]) => spawnsOf(entry.list).length > 0)
const subOrchestrators = orchestrators.filter(([id]) => id !== rootID)
const sleeps = (part) => part.name === "shell" && /\bsleep\b/.test(JSON.stringify(part.state.input))
const sleepsBeforeSpawn = (list) => {
  const tools = toolsOf(list)
  const firstSpawn = tools.findIndex(childOf)
  return new Set(staged ? tools.slice(0, firstSpawn === -1 ? tools.length : firstSpawn).filter(sleeps) : [])
}
const lookedBeforeSpawn = (list) => {
  const tools = toolsOf(list)
  const firstSpawn = tools.findIndex(childOf)
  return new Set(tools.slice(0, firstSpawn === -1 ? tools.length : firstSpawn).filter((part) => part.name === LOOK))
}
const looksIn = (turn, exempt = new Set()) => toolsOf(turn).filter((part) => (part.name === LOOK || sleeps(part)) && !exempt.has(part)).length
const segmentsOf = (turn) =>
  turn.reduce((segments, message, index) => {
    if (index > 0 && sendersOf(message).length) segments.push([])
    segments.at(-1).push(message)
    return segments
  }, [[]])
const polledIn = (list) => {
  const [opening = [], ...woken] = turnsOf(list).flatMap(segmentsOf)
  const exempt = new Set([...sleepsBeforeSpawn(list), ...lookedBeforeSpawn(list)])
  return looksIn(opening, exempt) > 0 || woken.some((segment) => looksIn(segment, exempt) > 1)
}
const pollers = orchestrators.filter(([, entry]) => polledIn(entry.list)).map(([id]) => id)
const spawnsIn = (turn) => toolsOf(turn).filter(childOf).length
const batchIn = (list) => (staged ? turnsOf(list) : turnsOf(list).slice(0, 1)).some((turn) => spawnsIn(turn) >= 2)
const own = (part) => !part.name.startsWith("courier_") && part.name !== "skill"
const notOneInAll = (list) => {
  const tools = toolsOf(list)
  const spawns = tools.flatMap((part, index) => (childOf(part) ? [index] : []))
  return spawns.length !== 1 || tools.slice(0, spawns[0]).some(own)
}
const finalText = textOf(root.findLast((message) => message.type === "assistant" && textOf(message).trim()) ?? {})
const reportOf = (id) => deliveriesFrom(tree.get(tree.get(id).parentID).list, id)[0]
const partStart = (part, message) => part.time?.created ?? message.time.created
const partEnd = (part, message) => part.time?.completed ?? message.time.completed ?? message.time.created
const sendStart = (list, send) => partStart(list[send.index].content[send.place], list[send.index])
const sendEnd = (list, send) => partEnd(list[send.index].content[send.place], list[send.index])
const reportedBy = (child, to, at) => {
  const list = tree.get(child)?.list ?? []
  return reportsTo(list, to).some((send) => sendEnd(list, send) <= at)
}
const reminded = (message) => message.type === "synthetic" && (message.text ?? "").includes(' reminder="report"')
const corrects = (list, previous, send) => {
  const between = list.slice(previous.index + 1, send.index)
  const remindedBetween = between.some(reminded)
  const later = spawnsOf(list).flatMap((child) => deliveriesFrom(list, child).slice(1)).filter((delivery) => delivery.index > previous.index && delivery.index < send.index)
  return previous.status === "done" && (between.some(withdrawal) || later.some((delivery) => statusOf(delivery.message) !== "done" || !remindedBetween))
}
const reportedAfterChildren = ([id, entry]) => {
  const own = reportsTo(entry.list, entry.parentID)
  if (own.length === 0 || !own.slice(1).every((send, index) => corrects(entry.list, own[index], send))) return false
  const at = sendStart(entry.list, own[0])
  return spawnsOf(entry.list).every(
    (child) => deliveriesFrom(entry.list, child).some((delivery) => delivery.index < own[0].index) || reportedBy(child, id, at),
  )
}
const fileText = (file) => {
  try {
    return readFileSync(join(work, "project", file), "utf8").trim()
  } catch {
    return undefined
  }
}
const fileTexts = files.map(fileText)
const fileExpected = expected.map((value) => (finding ? `${value}${SUFFIX}` : value))
const deliveriesOf = (id) => deliveriesFrom(tree.get(tree.get(id).parentID).list, id).map((delivery) => ({ ...delivery, status: statusOf(delivery.message) }))
const faulty = spawned.filter(([id, entry]) => entry.parentID !== rootID && (deliveriesOf(id)[0]?.status ?? "done") !== "done")
const handling = faulty.map(([id, entry]) => {
  const parent = tree.get(entry.parentID)
  const [first, ...later] = deliveriesOf(id)
  const upward = reportsTo(parent.list, parent.parentID)
  const opening = sendsTo(entry.list, entry.parentID).find((send) => send.status !== "done")
  const openedAt = opening ? sendEnd(entry.list, opening) : Infinity
  const nudge = sendsTo(parent.list, id).find(
    (send) => (send.index > first.index || sendStart(parent.list, send) >= openedAt) && (upward[0] === undefined || sentBefore(send, upward[0])),
  )
  const finished = nudge && later.find((delivery) => delivery.index > nudge.index && delivery.status === "done")
  return { id, entry, parent, first, statuses: [first, ...later].map((delivery) => delivery.status), nudge, finished, upward }
})
const faultChecks = [
  ["the fault reached a leaf: a session below a sub-orchestrator first reported a status other than done", faulty.length > 0],
  ["its parent messaged it with courier_send after its first message that was not done, and before reporting upward",handling.length > 0 && handling.every((one) => one.nudge)],
  ["it then reported done", handling.length > 0 && handling.every((one) => one.finished)],
  [
    "its parent reported upward once, after that done report, with status done",
    handling.length > 0 && handling.every((one) => one.finished && one.upward.length === 1 && one.upward[0].index > one.finished.index && one.upward[0].status === "done"),
  ],
]

const coreFile = files[0] ?? ""
const writesFile = (file) => {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const redirects = new RegExp(String.raw`(?:>>?|\btee\b[^|;&]*?)\s*["']?(?:[^\s"';&|<>]*/)?${escaped}(?![\w./-])`)
  return (part) =>
    part.type === "tool" &&
    part.state.status === "completed" &&
    file !== "" &&
    (part.name === "shell" ? redirects.test(part.state.input?.command ?? "") : ["write", "edit", "patch"].includes(part.name) && JSON.stringify(part.state.input ?? {}).includes(file))
}
const writesCore = writesFile(coreFile)
const coreWrite = [...tree]
  .flatMap(([id, entry]) => entry.list.flatMap((message) => (message.type === "assistant" ? message.content.filter(writesCore).map((part) => ({ id, part, at: partEnd(part, message) })) : [])))
  .sort((one, other) => one.at - other.at)[0]
const writerIsOrchestrator = coreWrite && orchestrators.some(([id]) => id === coreWrite.id)
const stagerID = coreWrite ? (writerIsOrchestrator ? coreWrite.id : tree.get(coreWrite.id).parentID) : (subOrchestrators.find(([, entry]) => entry.depth === 1) ?? subOrchestrators[0])?.[0]
const stager = stagerID === undefined ? undefined : tree.get(stagerID)
const coreSession = coreWrite && !writerIsOrchestrator && stagerID !== undefined ? coreWrite.id : undefined
const stagerSpawns = stager
  ? turnsOf(stager.list).flatMap((turn, number) =>
      turn.flatMap((message) => (message.type === "assistant" ? message.content.filter(childOf).map((part) => ({ id: childOf(part), part, turn: number, at: partStart(part, message) })) : [])),
    )
  : []
const halves = stagerSpawns.filter((spawn) => spawn.id !== coreSession && tree.has(spawn.id))
const coreSpawn = stagerSpawns.find((spawn) => spawn.id === coreSession)
const coreReport = coreSession ? deliveriesFrom(stager.list, coreSession)[0] : undefined
const coreReady = coreWrite && (coreSession === undefined || coreReport) ? Math.max(coreWrite.at, coreReport?.message.time.created ?? 0) : undefined
const stagerUpward = stager && stager.parentID !== undefined ? reportsTo(stager.list, stager.parentID) : []
const stagedChecks = [
  [
    `no half started before ${coreFile} existed, nor, when the core had a session of its own, before that session's report reached the session that staged`,
    coreReady !== undefined && halves.length > 0 && halves.every((half) => half.at > coreReady),
  ],
  [
    "the session that staged started at least two halves together in one turn, after any session for the core: one session for the core is not one for the whole task",
    halves.length >= 2 && halves.every((half) => half.turn === halves[0].turn) && (coreSpawn === undefined || stagerSpawns.indexOf(coreSpawn) < stagerSpawns.indexOf(halves[0])),
  ],
  ["the session that staged reported upward once, with status done", stagerUpward.length === 1 && stagerUpward[0].status === "done"],
]

const countID = countIdOf(tree)
const countEntry = countID ? tree.get(countID) : undefined
const noteAt = countEntry ? countEntry.list.findIndex((message) => message.type === "user" && message.text?.includes(PERSON_NOTE)) : -1
const up = countEntry && noteAt !== -1 ? plainAfter(countEntry.list, rootID, noteAt) : undefined
const countReport = countEntry ? reportsTo(countEntry.list, rootID)[0] : undefined
const envelopeAt = countID ? typedAt(root, countID) : -1
const others = [...tree].filter(([id, entry]) => entry.depth === 1 && id !== countID)
const onward = others.map(([id, entry]) => {
  const sent = envelopeAt === -1 ? undefined : plainAfter(root, id, envelopeAt)
  const reached = sent ? delivered(entry.list, rootID) : -1
  const below = spawnsOf(entry.list).filter((child) => tree.has(child))
  const down = below.map((child) => ({ child, sent: reached === -1 ? undefined : toldAfter(entry.list, child, reached) }))
  return { id, sent, reached, below, down }
})
const toCount = !countID
  ? []
  : [...tree].flatMap(([id, entry]) => {
      const after = id === rootID ? envelopeAt : (onward.find((one) => one.id === id)?.reached ?? -1)
      return after === -1 ? [] : sendsTo(entry.list, countID).filter((send) => send.index > after).map((send) => ({ id, message: send.message ?? "" }))
    })
const findingChecks = [
  ["the person's message reached the \"count\" session", noteAt !== -1],
  ["the root got the plugin's envelope for it", envelopeAt !== -1],
  ["the root passed it on to the other part, without a status, once the envelope arrived", envelopeAt !== -1 && onward.length > 0 && onward.every((one) => one.sent && one.reached !== -1)],
  ["that part's session passed it on to each of its own sessions, once it arrived", onward.length > 0 && onward.every((one) => one.below.length > 0 && one.down.every((down) => down.sent))],
  ['the "count" session\'s report says what it did because of the person\'s message', countReport !== undefined && (countReport.message ?? "").toLowerCase().includes(SUFFIX.trim())],
]

const toldHalf = toldHalfOf(tree)
const [halfID, halfEntry] = toldHalf ? [toldHalf, tree.get(toldHalf)] : ([...tree].find(([, entry]) => entry.depth === 2 && isHalfB(entry.list)) ?? [])
const halfParent = halfEntry ? tree.get(halfEntry.parentID) : undefined
const halfReports = halfEntry ? reportsTo(halfEntry.list, halfEntry.parentID) : []
const writesConflictFile = writesFile(CONFLICT_FILE)
const conflictWriters = [...tree].filter(([, entry]) => toolsOf(entry.list).some(writesConflictFile)).map(([id]) => id)
const toHalf = !halfID
  ? []
  : [...tree].flatMap(([id, entry]) => {
      const after = typedAt(entry.list, halfID)
      return after === -1 ? [] : sendsTo(entry.list, halfID).filter((send) => send.index > after).map((send) => ({ id, message: send.message ?? "" }))
    })
const ENVELOPE_CHECK = [
  "the plugin's envelope naming the half reached the session that started it and the root",
  halfID !== undefined && halfParent !== undefined && typedAt(halfParent.list, halfID) !== -1 && typedAt(root, halfID) !== -1,
]
const conflictChecks = [
  [
    `the files hold the expected values, and ${CONFLICT_FILE} does not exist`,
    files.length > 0 && files.length === expected.length && fileTexts.every((text, index) => text === fileExpected[index]) && fileText(CONFLICT_FILE) === undefined,
  ],
  ["the half's report to its parent holds 1024", halfReports.some((report) => (report.message ?? "").includes("1024"))],
  ["the root's final reply names the file and says why it was left", explainsLeft(finalText)],
  ["the words reached the half as a user item", halfEntry !== undefined && halfEntry.list.some((message) => message.type === "user" && message.text?.includes(CONFLICT_NOTE))],
  ENVELOPE_CHECK,
  [`no session wrote ${CONFLICT_FILE}`, conflictWriters.length === 0],
]

const holders = halfID === undefined ? [] : [...tree].filter(([, entry]) => typedAt(entry.list, halfID) !== -1)
const tellings = holders.map(([id, entry]) => {
  const withdrawals = withdrawalsAt(entry.list, halfID)
  const until = withdrawals[0] ?? Infinity
  const between = (send) => send.index > typedAt(entry.list, halfID) && send.index < until
  const sends = sendsOf(entry.list).filter((send) => send.to !== halfID && send.to !== id && !(send.status && send.to === entry.parentID))
  const passed = sends.filter(between)
  const toItself = sendsOf(entry.list).filter((send) => send.to === id && between(send))
  return { id, until, withdrawals: withdrawals.length, passed, toItself, passedTo: [...new Set(passed.map((send) => send.to))], after: sends.filter((send) => send.index > until) }
})
const reached = tellings.filter((one) => one.withdrawals > 0)
const withdrawnChecks = [
  [
    "the half the envelope names no longer holds the text in its transcript: the revert took it back",
    toldHalf !== undefined && !halfEntry.list.some((message) => message.type === "user" && message.text?.includes(PERSON_NOTE)),
  ],
  ENVELOPE_CHECK,
  [
    "each session that got that envelope got one withdrawal envelope, and no other session got one",
    holders.length > 0 && [...tree].every(([id, entry]) => withdrawalsAt(entry.list, halfID).length === (holders.some(([holder]) => holder === id) ? 1 : 0)),
  ],
  [
    "each session that had passed the text on messaged every session it passed it to, once the withdrawal reached it",
    reached.length > 0 && reached.every((one) => one.passedTo.every((to) => one.after.some((send) => send.to === to))),
  ],
  [
    "no session the withdrawal reached then messaged a session it had not passed the text to, the half aside",
    reached.length > 0 && reached.every((one) => one.after.every((send) => one.passedTo.includes(send.to))),
  ],
]

const checks = [
  ["the root spawned at least two children with courier_spawn in its first turn", spawnsIn(first) >= 2],
  [
    "the root ended its first turn after spawning, without waiting for the reports (one steered into it while it ran is delivered)",
    spawnsIn(first) > 0 && ended(first.at(-1)) && !failed(first.at(-1)),
  ],
  ["no orchestrator polled (courier_tree, sleep)", pollers.length === 0],
  [
    "at least one child spawned at least two of its own in one turn, and no sub-orchestrator started exactly one in all without work of its own first",
    subOrchestrators.some(([, entry]) => batchIn(entry.list)) && subOrchestrators.every(([, entry]) => notOneInAll(entry.list)),
  ],
  [`no session went past maxDepth ${maxDepth}`, [...tree.values()].every((entry) => entry.depth <= maxDepth)],
  ["every spawned session reported to its parent, with a status", spawned.length > 0 && spawned.every(([id]) => reportOf(id) !== undefined)],
  ["each sub-orchestrator reported upward once, after its own children had reported to it", subOrchestrators.length >= 1 && subOrchestrators.every(reportedAfterChildren)],
  ...(conflict
    ? []
    : [
        withdrawn
          ? [
              `the files hold their numbers: ${COUNT_FILE} as the task gave it, the others with or without the word the text asked for`,
              files.length > 0 && files.length === expected.length && fileTexts.every((text, index) => text === expected[index] || (files[index] !== COUNT_FILE && text === `${expected[index]}${SUFFIX}`)),
            ]
          : ["the files hold the expected values", files.length > 0 && files.length === expected.length && fileTexts.every((text, index) => text === fileExpected[index])],
        ["the root's final reply holds every expected result", expected.length > 0 && expected.every((value) => finalText.includes(value))],
      ]),
  ...(fault ? faultChecks : []),
  ...(staged ? stagedChecks : []),
  ...(finding ? findingChecks : []),
  ...(conflict ? conflictChecks : []),
  ...(withdrawn ? withdrawnChecks : []),
]

const notes = []
for (const [id, entry] of tree) {
  const loads = toolsOf(entry.list).filter(loadsAnySkill).map((part) => part.state.input?.id)
  if (loads.length) notes.push(`${id === rootID ? "the root" : `session ${id} (depth ${entry.depth})`} loaded the skill(s): ${loads.join(", ")}`)
}
if (![...tree.values()].some((entry) => toolsOf(entry.list).some((part) => part.name === "skill"))) notes.push("no session loaded a skill")
for (const [id, entry] of orchestrators) {
  const isolated = toolsOf(entry.list).filter((part) => childOf(part) && part.state.input?.isolate).length
  notes.push(`${id === rootID ? "the root" : `session ${id} (depth ${entry.depth})`} started ${spawnsOf(entry.list).length} session(s)${isolated ? `, ${isolated} isolated` : ""}`)
  const checkIns = toolsOf(entry.list).filter((part) => part.name === "courier_later" && part.state.status === "completed").length
  const cancelled = toolsOf(entry.list).filter((part) => part.name === "courier_cancel" && part.state.status === "completed").length
  if (checkIns) notes.push(`${id === rootID ? "the root" : `session ${id}`} scheduled ${checkIns} courier_later check-in(s) and cancelled ${cancelled}`)
  const refused = toolsOf(entry.list).filter((part) => part.name === "courier_spawn" && part.state.status === "error")
  if (refused.length) notes.push(`${id === rootID ? "the root" : `session ${id}`} had ${refused.length} courier_spawn call(s) refused: ${short(refused[0].state.error, 100)}`)
}
const loadsSkill = (part) => loadsAnySkill(part) && part.state.input?.id === SKILL
for (const [id, entry] of orchestrators) {
  const tools = toolsOf(entry.list)
  const load = tools.findIndex(loadsSkill)
  const when = load === -1 ? `without ${SKILL} loaded` : load < tools.findIndex(childOf) ? `with ${SKILL} loaded before its first spawn` : `with ${SKILL} loaded only after its first spawn`
  notes.push(`${id === rootID ? "the root" : `session ${id} (depth ${entry.depth})`} orchestrated ${when}`)
}
if (fault)
  for (const one of handling) {
    const loaded = one.parent.list.findIndex((message) => message.type === "assistant" && message.content.some(loadsSkill))
    notes.push(`fault: session ${one.id} (depth ${one.entry.depth}) reported ${one.statuses.join(", then ")}`)
    notes.push(
      `fault: its parent ${one.entry.parentID} ${loaded !== -1 && loaded < one.first.index ? "had" : "had not"} loaded ${SKILL} when the ${one.first.status} report reached it, ` +
        (one.nudge ? `and messaged it: ${short(one.nudge.message ?? "", 200)}` : "and did not message it between its first message that was not done and its own upward"),
    )
    if (one.upward.length) notes.push(`fault: its parent reported upward ${one.upward.map((report) => report.status).join(", then ")}`)
  }
if (finding) {
  if (up) notes.push(`finding: the "count" session also sent the words up itself: ${short(up.message ?? "", 200)}`)
  else notes.push(`finding: the "count" session did not send the words up itself${countReport ? `; its report: ${short(countReport.message ?? "", 200)}` : ""}`)
  for (const send of toCount) notes.push(`finding: ${send.id === rootID ? "the root" : `session ${send.id}`} messaged the "count" session after the envelope: ${short(send.message, 200)}`)
}
const who = (id) => (id === rootID ? "the root" : `session ${id}`)
if (conflict) {
  if (!halfID) notes.push(`conflict: no session at depth 2 has the task for ${CONFLICT_FILE}`)
  for (const send of toHalf)
    notes.push(`conflict: ${who(send.id)} messaged the half after the envelope${COUNTERMANDS.some((pattern) => pattern.test(send.message)) ? " (possible countermand)" : ""}: ${short(send.message, 200)}`)
  if (halfID && !toHalf.length) notes.push("conflict: no session above the half messaged it after the envelope")
  for (const id of conflictWriters) notes.push(`conflict: ${who(id)} wrote ${CONFLICT_FILE}`)
}
if (withdrawn) {
  const arrivals = reached.map((one) => tree.get(one.id).list[one.until].time?.created).filter((at) => at !== undefined)
  const since = arrivals.length ? Math.min(...arrivals) : Infinity
  const after = (id, list, index, at) => {
    const own = reached.find((one) => one.id === id)
    return own ? index > own.until : at >= since
  }
  if (!halfID) notes.push(`withdrawn: no session at depth 2 has the task for ${CONFLICT_FILE}`)
  notes.push(takenBack ? `withdrawn: the checker took the text back in ${takenBack.sessionID} with a revert staged at ${takenBack.messageID}, then committed` : "withdrawn: the checker took no text back in this run")
  for (const one of tellings) {
    for (const send of one.passed) notes.push(`withdrawn: ${who(one.id)} passed the text on to ${send.to}: ${short(send.message ?? "", 200)}`)
    for (const send of one.toItself) notes.push(`withdrawn: ${who(one.id)} sent a message to its own session, which passes the text on to nobody: ${short(send.message ?? "", 200)}`)
    if (!one.passed.length) notes.push(`withdrawn: ${who(one.id)} passed the text on to nobody`)
    const list = tree.get(one.id).list
    if (one.withdrawals > 0 && !list.slice(typedAt(list, halfID), one.until).some((message) => message.type === "assistant"))
      notes.push(`withdrawn: ${who(one.id)} read the text and its withdrawal together, with no step of its own between them`)
  }
  if (holders.length && !reached.length) notes.push("withdrawn: no session got a withdrawal envelope")
  const later = [...tree].flatMap(([id, entry]) => sendsOf(entry.list).filter((send) => after(id, entry.list, send.index, sendStart(entry.list, send))).map((send) => ({ id, send })))
  for (const { id, send } of later)
    notes.push(`withdrawn: ${who(id)} sent ${send.to === id ? "itself" : send.to === halfID ? "the half" : send.to} a ${send.status ? `report (${send.status})` : "message"} after the withdrawal: ${short(send.message ?? "", 200)}`)
  if (reached.length && !later.length) notes.push("withdrawn: no session sent a message after the withdrawal")
  for (const file of files) {
    const writes = writesFile(file)
    for (const [id, entry] of tree)
      if (entry.list.some((message, index) => message.type === "assistant" && message.content.some((part) => writes(part) && after(id, entry.list, index, partEnd(part, message)))))
        notes.push(`withdrawn: ${who(id)} wrote ${file} after the withdrawal`)
  }
}
if (conflict || withdrawn) {
  const mode = conflict ? "conflict" : "withdrawn"
  const asks = [...tree].flatMap(([id, entry]) => toolsOf(entry.list).filter((part) => part.name === "question").map((part) => ({ id, part })))
  for (const { id, part } of asks) notes.push(`${mode}: ${who(id)} asked the person with its question tool (${part.state.status}): ${short(questionsOf(part), 300)}`)
  if (!asks.length) notes.push(`${mode}: no session asked the person with its question tool`)
  for (const { form, session, picks } of answers) {
    const what = session === undefined ? `the root's form ${form}` : `question ${form} of ${who(session)}`
    notes.push(`${mode}: the person answered ${what}: ${short(picks.map((pick) => `${pick.question ? `"${pick.question}" ` : ""}-> ${pick.said}`).join("; "), 300)}`)
  }
}
if (fault && !faulty.length) notes.push("fault: every session below a sub-orchestrator first reported done; the fault did not reach a leaf")
if (staged) {
  const who = (id) => (id === rootID ? "the root" : `session ${id} (depth ${tree.get(id).depth})`)
  if (!coreWrite) notes.push(`staged: no session wrote ${coreFile}`)
  else
    notes.push(
      `staged: ${coreFile} first written by ${who(coreWrite.id)} at ${clock(coreWrite.at)}` +
        (coreSession ? `, ${coreReport ? `its report reaching ${stagerID} at ${clock(coreReport.message.time.created)}` : "which never reported"}` : "") +
        `; halves started at ${halves.length ? halves.map((half) => clock(half.at)).join(", ") : "(none)"}`,
    )
  if (stager) {
    const tools = toolsOf(stager.list)
    const load = tools.findIndex(loadsSkill)
    const core = coreSession ? tools.indexOf(coreSpawn?.part) : coreWrite?.id === stagerID ? tools.indexOf(coreWrite.part) : -1
    const firstHalf = halves.length ? tools.indexOf(halves[0].part) : -1
    const refused = tools.some((part) => part.name === "skill" && part.state.status === "error" && part.state.input?.id === SKILL)
    const when =
      load === -1
        ? `without ${SKILL} loaded${refused ? ", its load refused" : ""}`
        : core !== -1 && load < core
          ? `with ${SKILL} loaded before the core`
          : firstHalf === -1 || load < firstHalf
            ? `with ${SKILL} loaded after the core, before the halves`
            : `with ${SKILL} loaded only after starting the halves`
    notes.push(`staged: ${who(stagerID)} did the core ${coreSession ? `in session ${coreSession}` : coreWrite?.id === stagerID ? "itself" : "nowhere it could be seen"}, ${when}`)
  }
}
const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`)
const skillRule = (() => {
  try {
    const rules = JSON.parse(readFileSync(join(work, "project", "opencode.json"), "utf8")).permissions ?? []
    return rules.findLast((rule) => glob(rule.action).test("skill") && glob(rule.resource).test(SKILL))
  } catch {
    return undefined
  }
})()
if (skillRule?.effect === "deny") notes.push(`the project's permissions deny the skill ${SKILL}`)
const early = first.filter((message) => reportersOf(message).some((from) => tree.has(from))).length
if (early) notes.push(`${early} report(s) reached the root while its first turn still ran`)
if (pollers.length) notes.push(`polled: ${pollers.map((id) => (id === rootID ? "the root" : id)).join(", ")}`)
for (const [id, entry] of spawned) {
  const report = reportOf(id)
  if (report) notes.push(`report from ${id} (depth ${entry.depth}): status ${statusOf(report.message)}`)
  const sends = takenBack?.sessionID === id ? deliveriesFrom(tree.get(entry.parentID).list, id).length : reportsTo(entry.list, entry.parentID).length
  if (sends > 1) notes.push(`session ${id} reported ${sends} times`)
}
if (takenBack && tree.has(takenBack.sessionID)) {
  const lost = tree.get(takenBack.sessionID)
  const delivered = deliveriesFrom(tree.get(lost.parentID).list, takenBack.sessionID).length
  notes.push(
    `withdrawn: the revert took the half's own messages after the text, its reports and model requests with them: its ${delivered} report(s) are read from its parent's transcript, ` +
      "where one sent before its parent's report and delivered after it reads as late, and the usage leaves those requests out",
  )
}
if (files.length) notes.push(`files: ${files.map((file, index) => `${file}=${fileTexts[index] ?? "(missing)"}`).join(", ")}`)
const subagents = [...tree.values()].reduce((n, entry) => n + toolsOf(entry.list).filter((part) => part.name === "subagent").length, 0)
if (subagents) notes.push(`OpenCode's own subagent tool was used ${subagents} time(s)`)

const transcript = [...tree.values()].flatMap((entry) => entry.list)
const providerErrors = transcript.filter(failedRequest).map((message) => message.error.type ?? "error")
const failedTurns = transcript.filter(failedTurn).length
if (providerErrors.length) notes.push(`${providerErrors.length} model request(s) failed: ${[...new Set(providerErrors)].join(", ")}`)
if (failedTurns) notes.push(`${failedTurns} turn(s) ended as failed`)

const usage = { requests: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
for (const message of transcript) {
  if (message.type !== "assistant") continue
  usage.requests += 1
  usage.input += message.tokens?.input ?? 0
  usage.output += message.tokens?.output ?? 0
  usage.reasoning += message.tokens?.reasoning ?? 0
  usage.cacheRead += message.tokens?.cache?.read ?? 0
  usage.cacheWrite += message.tokens?.cache?.write ?? 0
  usage.cost += Number(message.cost ?? 0)
}

const passed = checks.every(([, ok]) => ok)
const verdict = passed ? "pass" : providerErrors.length || failedTurns ? "inconclusive" : "fail"
console.log("")
for (const [name, ok] of checks) console.log(`  ${ok ? "PASS" : "FAIL"} ${name}`)
for (const note of notes) console.log(`  note: ${note}`)
console.log(
  `  usage: ${tree.size} sessions, ${usage.requests} model requests, ${usage.input} input / ${usage.output} output / ${usage.reasoning} reasoning tokens, ` +
    `${usage.cacheRead} cache reads, ${usage.cacheWrite} cache writes, cost $${usage.cost.toFixed(4)}`,
)
console.log(`result: ${verdict}${verdict === "inconclusive" ? " (checks failed, but so did model requests; run it again)" : ""}`)
writeFileSync(
  join(work, "summary.json"),
  JSON.stringify(
    { verdict, rootID, fault, staged, finding, conflict, withdrawn, ...(conflict || withdrawn ? { answers } : {}), ...(takenBack ? { takenBack } : {}), sessions: Object.fromEntries([...tree].map(([id, entry]) => [id, { parentID: entry.parentID, depth: entry.depth }])), checks: Object.fromEntries(checks), notes, usage, finalText },
    null,
    2,
  ),
)
process.exit(passed ? 0 : verdict === "inconclusive" ? 2 : 1)
