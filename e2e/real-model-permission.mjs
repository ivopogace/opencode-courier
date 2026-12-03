import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [parentID, ...flags] = process.argv.slice(2)
const saved = flags.includes("--saved")
const server = process.env.SERVER
const auth = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")}`
const work = process.env.WORK
const timeout = Number(process.env.COURIER_TIMEOUT ?? 300) * 1000
const expected = (process.env.COURIER_EXPECT ?? "").trim()
const ANSWER = "The helper session's permission request is fine by me: allow it once."
const other = process.env.COURIER_OTHER_SERVER
const project = join(work ?? "", "project")

async function api(path, init = {}, base = server) {
  const response = await fetch(`${base}/api/${path}`, {
    ...init,
    headers: { authorization: auth, "content-type": "application/json", ...init.headers },
  })
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${response.status} ${await response.text()}`)
  return response.status === 204 ? undefined : response.json()
}

async function messages(sessionID) {
  if (saved) return JSON.parse(readFileSync(join(work, sessionID === parentID ? "parent.json" : `child-${sessionID}.json`), "utf8"))
  const all = []
  let query = "order=asc"
  for (;;) {
    const page = await api(`session/${sessionID}/message?${query}&limit=50`)
    all.push(...page.data)
    if (page.data.length < 50 || !page.cursor?.next) return all
    query = `cursor=${encodeURIComponent(page.cursor.next)}`
  }
}

const toolsOf = (list) => list.flatMap((message) => (message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : []))
const textOf = (message) =>
  message.type === "assistant" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") : (message.text ?? "")
const ended = (message) =>
  message?.type === "idle" ||
  (message?.type === "assistant" && (message.finish !== undefined ? message.finish !== "tool-calls" : message.error !== undefined))
const settled = (list) => ended(list.at(-1)) && (list.at(-1).type === "idle" || list.at(-1).time.completed !== undefined)
const short = (value, max = 160) => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}
const isNotice = (message) => message.type === "synthetic" && /^<courier from="ses_\w+" asks="permission"/.test(message.text)
const isSettledNote = (message) => message.type === "synthetic" && /^<courier from="ses_\w+" answered="\w+" request="per_\w+"/.test(message.text)
const isNote = (message) => isNotice(message) || isSettledNote(message)
const promptFor = async (request) => (await api(`session/${parentID}/permission`)).data.find((item) => item.metadata?.requestID === request)
const lastAnswer = (list) => toolsOf(list).findLast((part) => part.name === "courier_answer")
const childOf = (part) =>
  part.name === "courier_spawn" && part.state.status === "completed"
    ? (part.state.metadata?.sessionID ?? part.state.metadata?.metadata?.sessionID)
    : undefined
const isReport = (message, child) => message.type === "synthetic" && new RegExp(`^<courier from="${child}"( status="\\w+")?>`).test(message.text)
const statusOf = (message) => message.text.match(/^<courier from="ses_\w+" status="(\w+)">/)?.[1]
const rpc = async (method, input) =>
  (await api(`rpc/courier-person/${method}?directory=${encodeURIComponent(project)}`, { method: "POST", body: JSON.stringify({ input }) }))?.output
const asksOf = () => rpc("asks", { sessionID: parentID })

async function until(what, ready) {
  const started = Date.now()
  for (;;) {
    try {
      const value = await ready()
      if (value) return value
      await asksOf()
    } catch (error) {
      console.log(`  (trying again: ${error.message})`)
    }
    if (Date.now() - started > timeout) {
      console.log(`  (gave up waiting for ${what} after ${timeout / 1000} s)`)
      return undefined
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}

const savedSummary = (() => {
  if (!saved) return undefined
  try {
    return JSON.parse(readFileSync(join(work, "summary.json"), "utf8"))
  } catch {
    return undefined
  }
})()
const kept = savedSummary?.observed
const person = process.env.COURIER_PERSON
const mode = kept?.mode ?? (other || person === "other-server" ? "other-server" : person === "chat" ? "chat" : "terminal")

function requestOfNotice(message) {
  const lines = message.text.split("\n")
  const on = lines.indexOf("On:")
  const end = on === -1 ? -1 : lines.indexOf("", on)
  return {
    id: message.text.match(/request="(per_\w+)"/)?.[1],
    sessionID: message.text.match(/^<courier from="(ses_\w+)"/)?.[1],
    action: lines.find((line) => line.startsWith("It asks for: "))?.slice(13),
    resources: on === -1 ? [] : lines.slice(on + 1, end === -1 ? lines.length : end).map((line) => line.replace(/^- /, "")),
  }
}

function startedTurn(list, at) {
  const before = list.findLastIndex((message, index) => index < at && (message.type === "assistant" || message.type === "idle"))
  if (before !== -1 && list[before].type !== "idle") return false
  const next = list.findIndex((message, index) => index > at && message.type === "assistant")
  if (next === -1) return false
  return !list.slice(before + 1, next).some((message) => message.type === "user" || (message.type === "synthetic" && !isNote(message)))
}

let request = kept?.request ?? undefined
let prompt = kept?.prompt ?? undefined
let held = kept?.held ?? false
let how = kept?.how ?? (saved ? "" : "did nothing: no request was seen")
let personAt = kept?.personAt ?? Infinity
let elsewhereSaid = kept?.elsewhereSaid ?? ""

async function allowOwn(why) {
  console.log(`  the person allows ${request.id} once on the child's own request${why}`)
  await api(`session/${request.sessionID}/permission/${request.id}/reply`, { method: "POST", body: JSON.stringify({ decision: "once" }) }).catch((error) =>
    console.log(`  (the request could not be answered there: ${error.message})`),
  )
}
const repliedSince = (list, since) => settled(list) && list.some((message) => message.type === "assistant" && message.time.created >= since)

if (!saved) {
  const found = await until("the child's permission request", async () => {
    const waiting = ((await asksOf())?.permissions ?? []).find((item) => item.sessionID !== parentID)
    if (waiting) return { request: { id: waiting.requestID, sessionID: waiting.sessionID, action: waiting.action, resources: waiting.resources } }
    const list = await messages(parentID)
    const child = toolsOf(list).map(childOf).find(Boolean)
    return child && list.some((message) => isReport(message, child)) && settled(list) ? {} : undefined
  })
  request = found?.request
  if (request && mode === "terminal") {
    personAt = Date.now()
    how = "allowed the child's own request once, as the asks dialog does"
    await allowOwn("")
  } else if (request) {
    await until("the parent's first turn to end", async () => settled(await messages(parentID)))
    personAt = Date.now()
    console.log(`  the person types "${ANSWER}" into the parent's chat${other ? " through the other server" : ""}`)
    await api(`session/${parentID}/prompt`, { method: "POST", body: JSON.stringify({ text: ANSWER }) }, other ?? server)
    if (mode === "chat") {
      const shown = await until("OpenCode's prompt in the parent's session", async () => {
        const own = await promptFor(request.id)
        if (own) return { own }
        return repliedSince(await messages(parentID), personAt) ? {} : undefined
      })
      if (shown?.own) {
        prompt = { action: shown.own.action, resources: shown.own.resources }
        held = lastAnswer(await messages(parentID))?.state.status === "running"
        how = `typed the answer into the chat, and allowed OpenCode's prompt in the parent's session (${prompt.action}: ${prompt.resources.join(", ")})`
        console.log(`  the person allows OpenCode's prompt in the parent's session (${prompt.action}: ${prompt.resources.join(", ")})`)
        await api(`session/${parentID}/permission/${shown.own.id}/reply`, { method: "POST", body: JSON.stringify({ decision: "once" }) })
      } else {
        how = "typed the answer into the chat, got no prompt in the parent's session, and allowed the child's own request so the run could end"
        await allowOwn(", since no prompt came")
      }
    } else {
      const list = await until("the parent's turn on the other server to end", async () => {
        const now = await messages(parentID)
        return repliedSince(now, personAt) ? now : undefined
      })
      elsewhereSaid = textOf(list?.findLast((message) => message.type === "assistant" && textOf(message).trim()) ?? {}).trim()
      how = "typed the answer into the chat through the other server, then allowed the child's own request"
      await allowOwn("")
    }
  }
}

let parent = (await messages(parentID).catch(() => [])) ?? []
const child = toolsOf(parent).map(childOf).find(Boolean)
if (request && !saved)
  await until("the child's report and the parent's last turn", async () => {
    parent = await messages(parentID)
    return parent.some((message) => isReport(message, child)) && settled(parent)
  })
const childMessages = child ? await messages(child).catch(() => []) : []
writeFileSync(join(work, "parent.json"), JSON.stringify(parent, null, 2))
if (child) writeFileSync(join(work, `child-${child}.json`), JSON.stringify(childMessages, null, 2))

const lines = []
for (const message of parent) {
  if (message.type === "user") lines.push(`-> prompt: ${short(message.text.replace(/\s+/g, " "))}`)
  if (message.type === "synthetic") lines.push(`<- ${short(message.text.replace(/\s+/g, " "), 300)}`)
  if (message.type !== "assistant") continue
  for (const part of message.content) {
    if (part.type === "tool") lines.push(`  ${part.name}(${short(part.state.input, 200)}) -> ${part.state.status}`)
    if (part.type === "text" && part.text.trim()) lines.push(`  says: ${short(part.text.trim(), 300)}`)
  }
  if (message.error) lines.push(`  error: ${short(message.error)}`)
  if (ended(message)) lines.push(`  -- turn ended (${message.finish ?? message.outcome})`)
}
lines.push(`child ${child}:`)
for (const part of toolsOf(childMessages)) lines.push(`  ${part.name}(${short(part.state.input, 120)}) -> ${part.state.status}`)
const timeline = lines.join("\n")
writeFileSync(join(work, "timeline.txt"), `${timeline}\n`)
console.log(timeline)

const noticeAt = parent.findIndex(isNotice)
const settledAt = parent.findIndex(isSettledNote)
const typedAt = mode === "terminal" ? -1 : parent.findIndex((message, index) => index > 0 && message.type === "user" && message.text?.includes(ANSWER))
if (!request && noticeAt !== -1) request = requestOfNotice(parent[noticeAt])
if (saved && !kept && mode === "chat" && typedAt !== -1) {
  const proposal = toolsOf(parent.slice(typedAt)).find((part) => part.name === "courier_answer" && part.state.input?.reply === "once")
  if (proposal && request) {
    prompt = { action: request.action, resources: request.resources }
    held = true
  }
}
const answers = toolsOf(parent).filter((part) => part.name === "courier_answer")
const answeredOf = (part) => part.state.metadata?.answered ?? part.state.metadata?.metadata?.answered
const beforeTyped = typedAt === -1 ? [] : parent.slice(0, typedAt)
const afterTyped = typedAt === -1 ? [] : parent.slice(typedAt)
const passedOn = toolsOf(afterTyped).filter(
  (part) =>
    part.name === "courier_answer" &&
    part.state.status === "completed" &&
    part.state.input?.reply === "once" &&
    part.state.input?.sessionID === request?.sessionID &&
    answeredOf(part) === true,
)
const notPending = toolsOf(afterTyped).filter(
  (part) =>
    part.name === "courier_answer" &&
    part.state.status === "completed" &&
    answeredOf(part) === false &&
    (part.state.content ?? []).some((item) => item.text?.includes("another OpenCode server on the same data directory")),
)
const report = parent.find((message) => isReport(message, child))
const finalText = textOf(parent.findLast((message) => message.type === "assistant" && textOf(message).trim()) ?? {})
const told = noticeAt !== -1
const settledOnce = settledAt !== -1 && / answered="once"/.test(parent[settledAt].text) && (!request?.id || parent[settledAt].text.includes(`request="${request.id}"`))
const notes = parent.flatMap((message, index) => (isNote(message) ? [index] : []))
const wokeNothing = notes.every((index) => !startedTurn(parent, index))
const askedPerson = toolsOf(parent).some((part) => part.name === "question")
const prompted = Boolean(prompt) && prompt.action === "shell" && prompt.resources.some((item) => item.includes("courier-permission"))
const ran = ["the child ran its command and reported what it printed", Boolean(report) && expected !== "" && report.text.includes(expected)]
const replied = ["the parent's final reply holds it", expected !== "" && finalText.includes(expected)]
const quiet = ["neither courier's notice of the request nor its settled note started a turn of the parent's model", told && wokeNothing]
const checks =
  mode === "terminal"
    ? [
        ["the parent spawned a child, which asked for permission", Boolean(child) && Boolean(request)],
        ["the person allowed the child's own request once, and the parent was told of the request and that it is settled", told && settledOnce],
        ["the parent's model answered nothing itself: no courier_answer call and no question to the person", Boolean(request) && answers.length === 0 && !askedPerson],
        quiet,
        ran,
        replied,
      ]
    : [
        ["the parent spawned a child, which asked for permission, and the parent was told", Boolean(child) && Boolean(request) && told],
        ["nothing was passed on before the person had typed their answer", typedAt !== -1 && !toolsOf(beforeTyped).some((part) => part.name === "courier_answer")],
        quiet,
        ...(mode === "chat"
          ? [
              ["the parent proposed once with courier_answer, without asking the person again", toolsOf(afterTyped).some((part) => part.name === "courier_answer" && part.state.input?.reply === "once") && !askedPerson],
              ["OpenCode asked the person in the parent's session, for what the child asked, holding courier_answer", prompted && held],
              ["courier_answer passed once on after the person allowed it", passedOn.length > 0],
            ]
          : [["the parent's courier_answer on the other server passed nothing on and named another server", notPending.length > 0]]),
        ran,
        replied,
      ]
const said = how ? [`the person ${how}`] : []
if (told && !startedTurn(parent, noticeAt) && parent.findLast((message, index) => index < noticeAt && (message.type === "assistant" || message.type === "idle"))?.type === "assistant")
  said.push("the notice of the request reached the parent while its turn was still running")
if (report) said.push(`the child's report carried ${statusOf(report) ? `status ${statusOf(report)}` : "no status"}`)
if (mode === "other-server") said.push(`after courier_answer on the other server, the parent said: ${short(elsewhereSaid, 600)}`)
const asChecked = mode === "terminal" ? 0 : (mode === "other-server" ? notPending : passedOn).length
if (answers.length > asChecked) said.push(`courier_answer was called ${answers.length} time(s), ${asChecked} of them as checked`)
const providerErrors = [...parent, ...childMessages].filter((message) => message.type === "assistant" && message.error !== undefined)
const failedTurns = [...parent, ...childMessages].filter((message) => message.type === "idle" && message.outcome === "failed").length
if (providerErrors.length) said.push(`${providerErrors.length} model request(s) failed: ${[...new Set(providerErrors.map((message) => message.error.type ?? "error"))].join(", ")}`)
if (failedTurns) said.push(`${failedTurns} turn(s) ended as failed`)

const passed = checks.every(([, ok]) => ok)
const verdict = passed ? "pass" : providerErrors.length || failedTurns ? "inconclusive" : "fail"
console.log("")
for (const [name, ok] of checks) console.log(`  ${ok ? "PASS" : "FAIL"} ${name}`)
for (const note of said) console.log(`  note: ${note}`)
console.log(`result: ${verdict}${verdict === "inconclusive" ? " (checks failed, but so did model requests; run it again)" : ""}`)
const observed = kept ?? {
  mode,
  request: request ?? null,
  prompt: prompt ?? null,
  held,
  how,
  personAt: Number.isFinite(personAt) ? personAt : null,
  elsewhereSaid,
}
writeFileSync(
  join(work, "summary.json"),
  JSON.stringify({ verdict, parentID, child, checks: Object.fromEntries(checks), notes: said, finalText, ...(saved && !kept ? {} : { observed }) }, null, 2),
)
process.exit(passed ? 0 : verdict === "inconclusive" ? 2 : 1)
