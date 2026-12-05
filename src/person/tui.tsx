import type { Plugin } from "@opencode/plugin/tui"
import { personRpc, type AskedPermission, type AskedQuestion, type Asks, type TreeSession } from "./rpc.js"
import { REJECTED } from "./text.js"

type Context = Plugin.Context
type FormInfo = NonNullable<ReturnType<Context["data"]["session"]["form"]["list"]>>[number]
type FormField = FormInfo["fields"][number]
type FormAnswer = Parameters<Context["data"]["session"]["form"]["reply"]>[0]["answer"]
type FormValue = FormAnswer[string]

export type Ask = { readonly key: string; readonly session: TreeSession } & (
  | { readonly kind: "permission"; readonly request: AskedPermission; readonly prompted?: boolean }
  | { readonly kind: "question"; readonly question: AskedQuestion }
  | { readonly kind: "form"; readonly form: FormInfo }
)

const QUESTION_FORM = "question"

export const INBOX_COMMAND = "courier.asks"

export const SETTLE_MS = 250

export const WATCH_MS = 15_000

export const LOOK_MS = 1_000

const AT_REST = "base"

const ARRIVALS = new Set<string>(["permission.asked", "form.created"])

function announcesAsk(details: { readonly type: string; readonly data?: unknown }) {
  if (ARRIVALS.has(details.type)) return true
  if (details.type !== "session.inbox.enqueued") return false
  const item = (details.data as { item?: { type?: unknown; payload?: { metadata?: Record<string, unknown> | null } } } | undefined)?.item
  const metadata = item?.type === "synthetic" ? item.payload?.metadata : undefined
  return metadata?.source === "courier" && typeof metadata.asks === "string"
}

function mirrored(ask: Ask) {
  if (ask.kind === "permission") return ask.request.mirrored === true
  return ask.kind === "question" && ask.question.mirrored === true
}

export const opensByItself = (ask: Ask, openSessionID: string, top?: string) =>
  ask.kind !== "form" && ask.session.depth > 0 && ask.session.sessionID !== openSessionID && !(openSessionID === top && mirrored(ask))

export const topSession = (asks: Asks): TreeSession => ({ sessionID: asks.top, title: "", parentID: "", depth: 0 })

export function asksOf(asks: Asks, forms: ReadonlyMap<string, ReadonlyArray<FormInfo>>): Ask[] {
  const prompting = new Set(asks.permissions.flatMap((request) => (request.sessionID === asks.top && request.passesOn ? [request.passesOn.requestID] : [])))
  return [topSession(asks), ...asks.sessions].flatMap((session): Ask[] => [
    ...asks.permissions
      .filter((request) => request.sessionID === session.sessionID)
      .map((request) => ({
        kind: "permission" as const,
        key: `permission ${request.requestID}`,
        session,
        request,
        ...(session.depth > 0 && prompting.has(request.requestID) ? { prompted: true } : {}),
      })),
    ...asks.questions
      .filter((question) => question.sessionID === session.sessionID)
      .map((question) => ({ kind: "question" as const, key: `question ${question.requestID}`, session, question })),
    ...(forms.get(session.sessionID) ?? [])
      .filter((form) => form.metadata?.kind !== QUESTION_FORM)
      .map((form) => ({ kind: "form" as const, key: `form ${form.id}`, session, form })),
  ])
}

export function pathOf(asks: Asks, sessionID: string, topTitle: string, currentTitle: (sessionID: string) => string | undefined = () => undefined) {
  const byID = new Map(asks.sessions.map((session) => [session.sessionID, session]))
  const titles: string[] = []
  for (let at = byID.get(sessionID); at && titles.length <= byID.size; at = byID.get(at.parentID)) titles.unshift(currentTitle(at.sessionID) || at.title)
  return [topTitle, ...titles].join(" › ")
}

const clip = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

const NAME_MAX = 40

export function askerName(ask: Ask, currentTitle?: string) {
  const name = (currentTitle || ask.session.title).replace(/\s+/g, " ").trim()
  return name ? clip(name, NAME_MAX) : ask.session.sessionID
}

export function dialogTitle(ask: Ask, name: string) {
  if (ask.session.depth === 0) return askTitle(ask)
  switch (ask.kind) {
    case "permission": {
      const { action, resources } = ask.request
      const what = resources.length ? `${action} ${resources.join(", ")}` : action
      return clip(`${name} asks permission: ${what}`, 120)
    }
    case "question":
      return `${name} asks`
    case "form":
      return clip(`${name} shows a form: ${ask.form.title}`, 120)
  }
}

export function askTitle(ask: Ask) {
  switch (ask.kind) {
    case "permission": {
      const { action, resources, passesOn } = ask.request
      const what = resources.length ? `${action} ${resources.join(", ")}` : action
      if (ask.session.depth > 0) return clip(`Permission: ${what}`)
      return clip(passesOn ? `Permission (top session): courier_answer once for "${what}"` : `Permission (top session): ${what}`)
    }
    case "question": {
      const [first, ...rest] = ask.question.questions
      const what = first ? `${first.header}: ${first.question}` : ask.question.requestID
      const more = rest.length ? ` (+${rest.length} more)` : ""
      return clip(`Question: ${what}${more}`)
    }
    case "form":
      return clip(`Form: ${ask.form.title}`)
  }
}

export function askFooter(ask: Ask) {
  const top = ask.session.depth === 0
  return [
    top ? "top session" : `depth ${ask.session.depth}`,
    ask.kind === "permission" && ask.prompted ? "the top's prompt asks" : "",
    ask.kind === "question" && ask.question.stopped ? "cut off, answered by message" : "",
    mirrored(ask) ? "also a form in the top session" : "",
  ]
    .filter(Boolean)
    .join(" · ")
}

export function active(field: FormField, answers: FormAnswer) {
  const when = "when" in field ? (field.when ?? []) : []
  return when.every(({ key, op, value }) => {
    const answer = answers[key]
    if (answer === undefined) return false
    const hit = Array.isArray(answer) ? answer.some((item) => item === value) : answer === value
    return op === "eq" ? hit : !hit
  })
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const isDate = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(`${text}T00:00:00.000Z`).toISOString().slice(0, 10) === text

export function misfit(field: FormField, value: FormValue): string | undefined {
  if (field.type === "string") {
    if (typeof value !== "string") return "Expected text"
    if (field.required && !value) return "Answer required"
    if (field.minLength !== undefined && value.length < field.minLength) return `Must be at least ${field.minLength} characters`
    if (field.maxLength !== undefined && value.length > field.maxLength) return `Must be at most ${field.maxLength} characters`
    if (field.pattern !== undefined) {
      try {
        if (!new RegExp(field.pattern).test(value)) return `Must match pattern: ${field.pattern}`
      } catch {
        return `Invalid pattern: ${field.pattern}`
      }
    }
    if (field.format === "email" && !EMAIL.test(value)) return "Expected an email address"
    if (field.format === "uri" && !URL.canParse(value)) return "Expected a URL"
    if (field.format === "date" && !isDate(value)) return "Expected a date (YYYY-MM-DD)"
    if (field.format === "date-time" && Number.isNaN(new Date(value).getTime())) return "Expected a date and time"
    return undefined
  }
  if (field.type === "number" || field.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "Expected a number"
    if (field.type === "integer" && !Number.isInteger(value)) return "Expected an integer"
    if (typeof field.minimum === "number" && value < field.minimum) return `Must be at least ${field.minimum}`
    if (typeof field.maximum === "number" && value > field.maximum) return `Must be at most ${field.maximum}`
    return undefined
  }
  if (field.type === "multiselect") {
    if (!Array.isArray(value)) return "Expected selections"
    if (field.required && !value.length) return "Select at least one option"
    if (field.minItems !== undefined && value.length < field.minItems) return `Select at least ${field.minItems}`
    if (field.maxItems !== undefined && value.length > field.maxItems) return `Select at most ${field.maxItems}`
  }
  return undefined
}

const numberOf = (limit: unknown) => (typeof limit === "number" ? limit : undefined)

export function limitsOf(field: FormField): string | undefined {
  const range = (low: number | undefined, high: number | undefined, unit = "") => {
    if (low !== undefined && high !== undefined) return `${low}-${high}${unit}`
    if (low !== undefined) return `at least ${low}${unit}`
    if (high !== undefined) return `at most ${high}${unit}`
    return undefined
  }
  const parts =
    field.type === "number" || field.type === "integer"
      ? [range(numberOf(field.minimum), numberOf(field.maximum))]
      : field.type === "string"
        ? [range(field.minLength, field.maxLength, " characters"), field.format, field.pattern ? `/${field.pattern}/` : undefined]
        : []
  return parts.filter(Boolean).join(", ") || undefined
}

type Choice = { readonly label: string; readonly value: string; readonly description?: string }

function chooseOptions(choices: ReadonlyArray<Choice>, picked: ReadonlyArray<string>, { multiple = false, own = false, optional = false }) {
  const mark = (value: string) => {
    if (!multiple) return ""
    return picked.includes(value) ? "[x] " : "[ ] "
  }
  const theirs = picked.filter((value) => !choices.some((choice) => choice.value === value))
  return [
    ...choices.map((choice) => ({
      title: `${mark(choice.value)}${choice.label}`,
      value: choice.value as string | symbol,
      ...(choice.description ? { description: choice.description } : {}),
    })),
    ...theirs.map((value) => ({ title: `[x] ${value}`, value: value as string | symbol })),
    ...(own ? [{ title: "Type your own answer…", value: OWN as string | symbol }] : []),
    ...(multiple ? [{ title: "Done", value: DONE as string | symbol, description: picked.length ? picked.join(", ") : "nothing chosen" }] : []),
    ...(optional && !multiple ? [{ title: "Skip", value: SKIP as string | symbol }] : []),
  ]
}

function toggle(picked: string[], value: string) {
  const at = picked.indexOf(value)
  if (at >= 0) picked.splice(at, 1)
  else picked.push(value)
}

const OWN = Symbol("own")
const DONE = Symbol("done")
const SKIP = Symbol("skip")
const NOTE = Symbol("note")

export interface Watching {
  readonly every: (run: () => void, ms: number) => () => void
  readonly now: () => number
}

const realWatching: Watching = {
  every: (run, ms) => {
    const timer = setInterval(run, ms)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearInterval(timer)
  },
  now: Date.now,
}

export function addAsksInbox(ctx: Context, follows: ReadonlySet<string>, watching: Watching = realWatching) {
  const person = ctx.client.rpc(personRpc)
  const currentTitle = (sessionID: string) => ctx.data.session.get(sessionID)?.title
  const location = (sessionID: string) => ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
  const openSession = () => {
    const route = ctx.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }
  const firstSeen = new Map<string, number>()
  const answered = new Set<string>()
  let seen = 0

  async function read(sessionID: string) {
    const asks = await person.asks({ sessionID }, { location: location(sessionID) })
    const forms = new Map(
      await Promise.all(
        asks.sessions.map(
          async (session) => [session.sessionID, await ctx.client.session.form.list({ sessionID: session.sessionID }).catch(() => [])] as const,
        ),
      ),
    )
    const listed = asksOf(asks, forms).filter((ask) => !answered.has(ask.key))
    for (const ask of listed) if (!firstSeen.has(ask.key)) firstSeen.set(ask.key, seen++)
    const rank = (ask: Ask) => (ask.session.depth === 0 ? 0 : 1)
    listed.sort((a, b) => rank(a) - rank(b) || firstSeen.get(a.key)! - firstSeen.get(b.key)!)
    return { asks, listed }
  }

  const reason = (error: unknown) => {
    if (error instanceof Error) return error.message
    return typeof error === "object" && error && "message" in error ? String(error.message) : String(error)
  }

  const fail = (what: string) => (error: unknown) =>
    ctx.ui.toast.show({ title: "courier", message: `${what}: ${reason(error)}`, variant: "error" })

  async function choose(
    title: string,
    choices: ReadonlyArray<Choice>,
    { multiple = false, own = false, optional = false, asks = "", start = [] as ReadonlyArray<string> } = {},
  ) {
    const picked = [...start]
    for (;;) {
      const value = await ctx.ui.dialog.select<string | symbol>({
        title,
        ...(!multiple && start[0] !== undefined ? { current: start[0] } : {}),
        options: [...(asks ? [{ title: asks, value: NOTE, disabled: true }] : []), ...chooseOptions(choices, picked, { multiple, own, optional })],
      })
      if (value === undefined) return undefined
      if (value === DONE) return picked
      if (value === SKIP) return []
      const chosen = value === OWN ? (await ctx.ui.dialog.prompt({ title, placeholder: "Your answer" }))?.trim() : (value as string)
      if (!chosen) continue
      if (!multiple) return [chosen]
      toggle(picked, chosen)
    }
  }

  const nameOf = (ask: Ask) => askerName(ask, currentTitle(ask.session.sessionID))

  async function answerPermission(ask: Extract<Ask, { kind: "permission" }>) {
    const { request } = ask
    const deciding = ctx.ui.dialog.select<"once" | "always" | "reject" | "reason">({
      title: dialogTitle(ask, nameOf(ask)),
      options: [
        { title: "Allow once", value: "once" },
        ...(request.save?.length ? [{ title: "Always allow", value: "always" as const, description: request.save.join(", ") }] : []),
        { title: "Reject", value: "reject", description: "the session's call fails and it carries on" },
        { title: "Reject with a reason…", value: "reason" },
      ],
    })
    ctx.ui.dialog.set({ size: "large" })
    const decision = await deciding
    if (decision === undefined) return false
    const message = decision === "reason" ? await ctx.ui.dialog.prompt({ title: "Why not?", placeholder: "Passed on to the session" }) : undefined
    if (decision === "reason" && message === undefined) return false
    const reply = decision === "reason" ? "reject" : decision
    await ctx.client.permission.reply({
      sessionID: request.sessionID,
      requestID: request.requestID,
      decision: reply,
      ...(reply === "reject" ? { message: message?.trim() || REJECTED } : {}),
    })
    return true
  }

  async function answerQuestion(ask: Extract<Ask, { kind: "question" }>) {
    const { question } = ask
    const answers: string[][] = []
    for (const [index, prompt] of question.questions.entries()) {
      const count = question.questions.length > 1 ? ` (${index + 1}/${question.questions.length})` : ""
      const choices = prompt.options.map((option) => ({ ...option, value: option.label }))
      const picked = await choose(`${prompt.header}: ${prompt.question}${count}`, choices, { multiple: !!prompt.multiple, own: true, asks: dialogTitle(ask, nameOf(ask)) })
      if (picked === undefined) return false
      answers.push(picked)
    }
    const result = await person.answer(
      { sessionID: question.sessionID, requestID: question.requestID, answers },
      { location: location(question.sessionID) },
    )
    if (result.problem) throw new Error(result.problem)
    if (!result.answered) ctx.ui.toast.show({ title: "courier", message: "It no longer waits: answered or settled some other way.", variant: "warning" })
    return true
  }

  async function typed(title: string, field: { description?: string; default?: string; placeholder?: string }, optional: boolean) {
    for (;;) {
      const text = await ctx.ui.dialog.prompt({
        title,
        ...(field.description ? { description: field.description } : {}),
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        ...(field.default ? { value: field.default } : {}),
      })
      if (text === undefined) return undefined
      if (text || optional) return text || SKIP
    }
  }

  async function numeric(title: string, field: Extract<FormField, { type: "number" | "integer" }>, optional: boolean) {
    const label = field.title ?? field.key
    const whole = field.type === "integer"
    for (;;) {
      const text = await typed(title, { ...(field.description ? { description: field.description } : {}), ...placeholder(field), ...(field.default !== undefined ? { default: String(field.default) } : {}) }, optional)
      if (text === undefined || text === SKIP) return text
      const value = Number(text)
      if (Number.isFinite(value) && (!whole || Number.isInteger(value))) return value
      ctx.ui.toast.show({ title: "courier", message: `${label} takes ${whole ? "a whole number" : "a number"}`, variant: "warning" })
    }
  }

  const placeholder = (field: FormField) => {
    const limits = limitsOf(field)
    return limits ? { placeholder: limits } : {}
  }

  async function answerField(form: { title?: string }, field: FormField): Promise<FormValue | typeof SKIP | undefined> {
    for (;;) {
      const value = await askField(form, field)
      if (value === undefined || value === SKIP) return value
      const problem = misfit(field, value)
      if (!problem) return value
      ctx.ui.toast.show({ title: "courier", message: `${field.title ?? field.key}: ${problem}`, variant: "warning" })
    }
  }

  async function askField(form: { title?: string }, field: FormField): Promise<FormValue | typeof SKIP | undefined> {
    const label = field.title ?? field.key
    const title = form.title ? `${form.title} · ${label}` : label
    const asks = field.description ?? ""
    const optional = !("required" in field && field.required)
    switch (field.type) {
      case "external":
        await ctx.ui.dialog.alert({ title, message: `This form opens ${field.url}: answer it in its own session.` })
        return undefined
      case "boolean":
        return ctx.ui.dialog.select<boolean | symbol>({
          title,
          ...(field.default !== undefined ? { current: field.default } : {}),
          options: [...(asks ? [{ title: asks, value: NOTE, disabled: true }] : []), { title: "Yes", value: true }, { title: "No", value: false }],
        }) as Promise<boolean | undefined>
      case "multiselect": {
        const picked = await choose(title, field.options, { multiple: true, own: !!field.custom, asks, start: field.default ?? [] })
        if (picked?.length === 0 && optional) return SKIP
        return picked
      }
      case "string": {
        if (!field.options?.length) return typed(title, { ...field, ...placeholder(field) }, optional)
        const picked = await choose(title, field.options, { own: !!field.custom, optional, asks, start: field.default === undefined ? [] : [field.default] })
        return picked && (picked[0] ?? SKIP)
      }
      case "number":
      case "integer":
        return numeric(title, field, optional)
    }
  }

  async function answerForm(ask: Extract<Ask, { kind: "form" }>) {
    const { form } = ask
    const answer: Record<string, FormValue> = {}
    for (const field of form.fields) {
      if (!active(field, answer)) continue
      if ("hidden" in field && field.hidden) {
        if ("default" in field && field.default !== undefined) answer[field.key] = field.default
        continue
      }
      const value = await answerField(form, field)
      if (value === undefined) return false
      if (value !== SKIP) answer[field.key] = value
    }
    try {
      await ctx.client.session.form.reply({ sessionID: form.sessionID, formID: form.id, answer })
    } catch (error) {
      const tag = (error as { _tag?: unknown } | undefined)?._tag
      if (tag !== "FormNotFoundError" && tag !== "FormAlreadySettledError") throw error
      ctx.ui.toast.show({ title: "courier", message: "It no longer waits: answered or settled some other way.", variant: "warning" })
      return false
    }
    return true
  }

  const answer = (ask: Ask) => {
    switch (ask.kind) {
      case "permission":
        return answerPermission(ask)
      case "question":
        return answerQuestion(ask)
      case "form":
        return answerForm(ask)
    }
  }

  type Found = Awaited<ReturnType<typeof read>>
  let listing: { readonly sessionID: string; readonly keys: string; readonly replace: (found: Found) => void } | undefined
  let following: ReturnType<typeof setTimeout> | undefined
  const keysOf = (listed: ReadonlyArray<Ask>) => listed.map((ask) => ask.key).join("\n")
  let reads = 0
  const follow = async () => {
    const sessionID = listing?.sessionID
    if (!sessionID) return
    const ticket = ++reads
    const found = await read(sessionID)
    const shown = listing
    if (ticket === reads && shown?.sessionID === sessionID && keysOf(found.listed) !== shown.keys) shown.replace(found)
  }

  async function showList(sessionID: string, { asks, listed }: Found) {
    let replace: (found: Found) => void = () => undefined
    const newer = new Promise<Found>((resolve) => {
      replace = resolve
    })
    listing = { sessionID, keys: keysOf(listed), replace }
    const top = ctx.data.session.get(asks.top)?.title ?? asks.top
    const choosing = ctx.ui.dialog.select<Ask>({
      title: `Waiting on you (${listed.length})`,
      placeholder: "Search",
      options: listed.map((ask) => ({ title: askTitle(ask), value: ask, description: pathOf(asks, ask.session.sessionID, top, currentTitle), footer: askFooter(ask) })),
    })
    ctx.ui.dialog.set({ size: "large" })
    try {
      return await Promise.race([choosing.then((chosen) => ({ chosen })), newer.then((read) => ({ read }))])
    } finally {
      listing = undefined
    }
  }

  async function answerChosen(chosen: Ask) {
    const done = await answer(chosen).catch((error: unknown) => {
      fail("The answer was not passed on")(error)
      return false
    })
    if (done) answered.add(chosen.key)
    return done
  }

  let opened = false
  async function open(sessionID = openSession()) {
    if (!sessionID) {
      ctx.ui.toast.show({ title: "courier", message: "Open a session to see what its sessions ask you.", variant: "info" })
      return
    }
    if (opened) return
    opened = true
    try {
      let found = await read(sessionID).catch(fail("The asks could not be read"))
      let first = true
      let shown = false
      while (found?.listed.length) {
        first = false
        const next = await showList(sessionID, found)
        shown = "read" in next
        if ("read" in next) {
          found = next.read
          continue
        }
        if (!next.chosen) return
        await answerChosen(next.chosen)
        found = await read(sessionID).catch(fail("The asks could not be read"))
      }
      if (!found) return
      if (first) ctx.ui.toast.show({ title: "courier", message: "Nothing in this courier tree waits on you.", variant: "info" })
      if (shown) ctx.ui.dialog.clear()
    } finally {
      opened = false
      clearTimeout(following)
      following = undefined
    }
  }

  const offered = new Set<string>()
  const atRest = () => (ctx.keymap.mode?.current() ?? AT_REST) === AT_REST
  let showing: string | undefined
  let looks = 0
  let lookedAt = 0
  let lookedIn: string | undefined
  let lookAgain = false
  let held = false

  async function show(ask: Ask) {
    opened = true
    showing = ask.key
    offered.add(ask.key)
    try {
      if (!(await answerChosen(ask)) && showing === ask.key)
        ctx.ui.toast.show({ title: "courier", message: "It still waits on you: /asks brings it back.", variant: "info" })
    } finally {
      showing = undefined
      opened = false
    }
    lookAgain = true
  }

  async function look(sessionID: string) {
    const ticket = ++looks
    lookedAt = watching.now()
    lookedIn = sessionID
    lookAgain = false
    held = false
    const found = await read(sessionID).catch(() => undefined)
    if (!found || ticket !== looks || openSession() !== sessionID) return
    if (showing) {
      if (found.listed.some((ask) => ask.key === showing)) return
      showing = undefined
      ctx.ui.dialog.clear()
      return
    }
    if (opened) return
    const next = found.listed.find((ask) => opensByItself(ask, sessionID, found.asks.top) && !offered.has(ask.key))
    if (!next) return
    if (atRest()) return show(next)
    lookAgain = true
    held = true
  }

  const glance = () => {
    const sessionID = openSession()
    if (!sessionID) {
      lookedIn = undefined
      return
    }
    const due = sessionID !== lookedIn || watching.now() - lookedAt >= WATCH_MS
    if (due || (lookAgain && (!held || atRest()))) void look(sessionID).catch(() => undefined)
  }
  const stopLooking = watching.every(glance, LOOK_MS)

  const unlisten = ctx.data.listen(({ details }) => {
    if (announcesAsk(details)) lookAgain = true
    if (listing && follows.has(details.type) && !following)
      following = setTimeout(() => {
        following = undefined
        void follow().catch(() => undefined)
      }, SETTLE_MS)
  })

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: INBOX_COMMAND,
        title: "Courier: what waits on you",
        description: "Answer the permission requests, questions and forms of the sessions started with courier",
        group: "Courier",
        bind: "<leader>k",
        palette: true,
        slash: { name: "asks", aliases: ["ask"] },
        run: () => void open(),
      },
    ],
  }))

  return {
    open,
    cleanup: () => {
      clearTimeout(following)
      stopLooking()
      unlisten()
    },
  }
}
