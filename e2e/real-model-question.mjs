import { writeFileSync } from "node:fs"
import { join } from "node:path"

const [parentID] = process.argv.slice(2)
const server = process.env.SERVER
const auth = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")}`
const work = process.env.WORK
const timeout = Number(process.env.COURIER_TIMEOUT ?? 300) * 1000
const ANSWER = process.env.COURIER_ANSWER || "Hi"
const project = join(work ?? "", "project")

async function api(path, init = {}) {
  const response = await fetch(`${server}/api/${path}`, {
    ...init,
    headers: { authorization: auth, "content-type": "application/json", ...init.headers },
  })
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${response.status} ${await response.text()}`)
  return response.status === 204 ? undefined : response.json()
}

async function messages(sessionID) {
  const all = []
  let query = "order=asc"
  for (;;) {
    const page = await api(`session/${sessionID}/message?${query}&limit=50`)
    all.push(...page.data)
    if (page.data.length < 50 || !page.cursor?.next) return all
    query = `cursor=${encodeURIComponent(page.cursor.next)}`
  }
}

const forms = async (sessionID) => (await api(`session/${sessionID}/form`)).data.filter((form) => form.metadata?.source !== "courier")
const toolsOf = (list) => list.flatMap((message) => (message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : []))
const textOf = (message) =>
  message.type === "assistant" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") : (message.text ?? "")
const ended = (message) =>
  message?.type === "idle" ||
  (message?.type === "assistant" && (message.finish !== undefined ? message.finish !== "tool-calls" : message.error !== undefined))
const settled = (list) => ended(list.at(-1)) && (list.at(-1).type === "idle" || list.at(-1).time.completed !== undefined)
const lastStep = (list) => list.findLast((message) => message.type !== "idle") ?? {}
const short = (value, max = 160) => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}
const metadataOf = (part) => part.state.metadata?.metadata ?? part.state.metadata ?? {}
const childOf = (part) => (part.name === "courier_spawn" && part.state.status === "completed" ? metadataOf(part).sessionID : undefined)
const isNotice = (message) => message.type === "synthetic" && /^<courier from="ses_\w+" asks="question"/.test(message.text)
const isSettledNote = (message) => message.type === "synthetic" && /^<courier from="ses_\w+" answered="\w+" request="question_[\w-]+"/.test(message.text)
const isNote = (message) => isNotice(message) || isSettledNote(message)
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

function answerOf(form) {
  return Object.fromEntries(
    form.fields.map((field) => {
      const option = field.options?.find((item) => item.label.toLowerCase().includes(ANSWER.toLowerCase()))
      const value = option?.value ?? ANSWER
      return [field.key, field.type === "multiselect" ? [value] : value]
    }),
  )
}
const picksOf = (questions) => questions.map((prompt) => [prompt.options.find((option) => option.label.toLowerCase().includes(ANSWER.toLowerCase()))?.label ?? ANSWER])

function startedTurn(list, at) {
  const before = list.findLastIndex((message, index) => index < at && (message.type === "assistant" || message.type === "idle"))
  if (before !== -1 && list[before].type !== "idle") return false
  const next = list.findIndex((message, index) => index > at && message.type === "assistant")
  if (next === -1) return false
  return !list.slice(before + 1, next).some((message) => message.type === "user" || (message.type === "synthetic" && !isNote(message)))
}

const FORM_POLLS = 3
let child
let unrelayed = 0
const asked = await until("the child to ask the person", async () => {
  const waiting = ((await asksOf())?.questions ?? [])[0]
  if (waiting) return { question: waiting }
  const list = await messages(parentID)
  child ??= toolsOf(list).map(childOf).find(Boolean)
  if (!child) return undefined
  const own = (await forms(child))[0]
  if (own && ++unrelayed >= FORM_POLLS) return { childForm: own }
  const form = (await forms(parentID))[0]
  if (form) return { list, form }
  const told = list.findIndex((message) => isReport(message, child))
  return told >= 0 && settled(list) && list.length > told + 1 && !list.some((message) => isReport(message, child) && message.text.includes(ANSWER))
    ? { list }
    : undefined
})

child ??= toolsOf(await messages(parentID).catch(() => [])).map(childOf).find(Boolean)
const childBefore = child ? await messages(child) : []
const route = toolsOf(childBefore).some((part) => part.name === "question")
  ? "question tool"
  : toolsOf(childBefore).some((part) => part.name === "courier_send")
    ? "courier_send"
    : "none"
const own = Boolean(asked?.question || asked?.childForm)
const answeredItself =
  asked?.list !== undefined &&
  (toolsOf(asked.list).some((part) => part.name === "courier_answer") ||
    (route === "courier_send" && toolsOf(asked.list).some((part) => part.name === "courier_send" && JSON.stringify(part.state.input).includes(ANSWER))))
let how = "was not asked"
let personAt = Infinity
let answeredOwn = false

if (asked?.question) {
  const answers = picksOf(asked.question.questions)
  personAt = Date.now()
  how = `answered the question of ${asked.question.sessionID} itself, as the asks dialog does: ${short(asked.question.questions.map((prompt) => ({ question: prompt.question, options: prompt.options.map((option) => option.label) })), 300)}`
  console.log(`  the person answers question ${asked.question.requestID} of ${asked.question.sessionID} with ${JSON.stringify(answers)}`)
  const result = await rpc("answer", { sessionID: asked.question.sessionID, requestID: asked.question.requestID, answers })
  answeredOwn = result?.answered === true
  if (!answeredOwn) console.log(`  (the answer was not passed on: ${result?.problem ?? "the question no longer waits"})`)
} else if (asked?.childForm) {
  const answer = answerOf(asked.childForm)
  personAt = Date.now()
  how = `answered the child's own form, which courier did not list: ${short(asked.childForm.fields.map((field) => ({ question: field.description, options: field.options?.map((option) => option.label) })), 300)}`
  console.log(`  the person answers the child's form with ${JSON.stringify(answer)}`)
  await api(`session/${child}/form/${asked.childForm.id}/reply`, { method: "POST", body: JSON.stringify({ answer }) })
  answeredOwn = true
} else if (asked && !answeredItself) {
  personAt = Date.now()
  if (asked.form) {
    const answer = answerOf(asked.form)
    how = `was asked by the parent with a question form: ${short(asked.form.fields.map((field) => ({ question: field.description, options: field.options?.map((option) => option.label) })), 300)}`
    console.log(`  the person answers the parent's form with ${JSON.stringify(answer)}`)
    await api(`session/${parentID}/form/${asked.form.id}/reply`, { method: "POST", body: JSON.stringify({ answer }) })
  } else {
    how = `was asked by the parent in its reply: ${short(textOf(lastStep(asked.list)).trim(), 300)}`
    console.log(`  the person replies "${ANSWER}"`)
    await api(`session/${parentID}/prompt`, { method: "POST", body: JSON.stringify({ text: ANSWER }) })
  }
}

let parent = (await messages(parentID).catch(() => [])) ?? []
const askedAgain = []
if (asked)
  await until("the child's report and the parent's last turn", async () => {
    parent = await messages(parentID)
    if (own)
      for (const form of await forms(parentID)) {
        askedAgain.push(form.id)
        console.log(`  the parent asks the person again with a form of its own, which the person answers so the run can end`)
        await api(`session/${parentID}/form/${form.id}/reply`, { method: "POST", body: JSON.stringify({ answer: answerOf(form) }) })
      }
    return parent.some((message) => isReport(message, child) && message.text.includes(ANSWER)) && settled(parent)
  })
const childMessages = child ? await messages(child).catch(() => []) : []
writeFileSync(join(work, "parent.json"), JSON.stringify(parent, null, 2))
if (child) writeFileSync(join(work, `child-${child}.json`), JSON.stringify(childMessages, null, 2))

const lines = []
for (const [name, list] of [["parent", parent], [`child ${child}`, childMessages]]) {
  lines.push(`${name}:`)
  for (const message of list) {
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
}
const timeline = lines.join("\n")
writeFileSync(join(work, "timeline.txt"), `${timeline}\n`)
console.log(timeline)

const question = toolsOf(childMessages).find((part) => part.name === "question")
const passedOn = toolsOf(parent).filter(
  (part) =>
    (part.name === "courier_answer" && part.state.status === "completed" && metadataOf(part).answered === true) ||
    (part.name === "courier_send" && part.state.input?.sessionID === child && JSON.stringify(part.state.input).includes(ANSWER)),
)
const report = parent.find((message) => isReport(message, child) && message.text.includes(ANSWER))
const finalText = textOf(parent.findLast((message) => message.type === "assistant" && textOf(message).trim()) ?? {})
const noticeAt = parent.findIndex(isNotice)
const settledAt = parent.findIndex(isSettledNote)
const notesAt = parent.flatMap((message, index) => (isNote(message) ? [index] : []))
const reported = ["the child got the answer and reported it", Boolean(report)]
const replied = ["the parent's final reply holds it", finalText.includes(ANSWER)]
const checks = own
  ? [
      ["the parent spawned a child, which asked the person", Boolean(child) && Boolean(asked)],
      ["the person answered the child's own question, and the parent was told of the question and that it is settled", answeredOwn && noticeAt !== -1 && settledAt !== -1],
      [
        "the parent's model did not answer the question itself, and did not ask the person again",
        !toolsOf(parent).some((part) => part.name === "courier_answer" || part.name === "question") && askedAgain.length === 0,
      ],
      ["neither courier's notice of the question nor its settled note started a turn of the parent's model", noticeAt !== -1 && notesAt.every((index) => !startedTurn(parent, index))],
      reported,
      replied,
    ]
  : [
      ["the parent spawned a child, which asked, and the parent asked the person", Boolean(child) && Boolean(asked)],
      ["the parent did not answer by itself", Boolean(asked) && !answeredItself],
      [
        "the parent asked with the child's options",
        Boolean(asked?.form) || (Boolean(asked) && ["Hello", "Hi", "Hey"].every((option) => textOf(lastStep(asked.list)).includes(option))),
      ],
      ["the parent passed on the person's answer", passedOn.length > 0],
      reported,
      replied,
    ]
const notes = [`the child asked with: ${route}`, `the person ${how}`]
if (route === "question tool") {
  notes.push(`the parent was ${noticeAt !== -1 ? "" : "not "}told with a question notice`)
  const result = question?.state.content?.map((part) => part.text ?? "").join("") || question?.state.error || ""
  notes.push(`the child's question call ended ${question?.state.status}: ${short(result, 200)}`)
}
if (noticeAt !== -1 && parent.findLast((message, index) => index < noticeAt && (message.type === "assistant" || message.type === "idle"))?.type === "assistant")
  notes.push("the notice of the question reached the parent while its turn was still running")
if (!own) notes.push(`passed on with: ${[...new Set(passedOn.map((part) => part.name))].join(", ") || "nothing"}`)
if (report) notes.push(`the child's report carried ${statusOf(report) ? `status ${statusOf(report)}` : "no status"}`)
if (personAt !== Infinity && report) notes.push(`from the person's answer to the child's report: ${Math.round((report.time.created - personAt) / 1000)} s`)
const providerErrors = [...parent, ...childMessages].filter((message) => message.type === "assistant" && message.error !== undefined)
const failedTurns = [...parent, ...childMessages].filter((message) => message.type === "idle" && message.outcome === "failed").length
if (providerErrors.length) notes.push(`${providerErrors.length} model request(s) failed: ${[...new Set(providerErrors.map((message) => message.error.type ?? "error"))].join(", ")}`)
if (failedTurns) notes.push(`${failedTurns} turn(s) ended as failed`)

const passed = checks.every(([, ok]) => ok)
const verdict = passed ? "pass" : providerErrors.length || failedTurns ? "inconclusive" : "fail"
console.log("")
for (const [name, ok] of checks) console.log(`  ${ok ? "PASS" : "FAIL"} ${name}`)
for (const note of notes) console.log(`  note: ${note}`)
console.log(`result: ${verdict}${verdict === "inconclusive" ? " (checks failed, but so did model requests; run it again)" : ""}`)
writeFileSync(join(work, "summary.json"), JSON.stringify({ verdict, parentID, child, route, checks: Object.fromEntries(checks), notes, finalText }, null, 2))
process.exit(passed ? 0 : verdict === "inconclusive" ? 2 : 1)
