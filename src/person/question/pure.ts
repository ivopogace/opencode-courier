import type { Answers, Asked, Elsewhere, FormAnswer, Prompt, QuestionForm } from "./types.js"

type Field = QuestionForm["fields"][number]

const promptOf = (field: Field): Prompt => ({
  question: ("description" in field ? field.description : undefined) ?? "",
  header: ("title" in field ? field.title : undefined) ?? field.key,
  options: ("options" in field ? (field.options ?? []) : []).map((option) => ({ label: option.label, description: option.description ?? "" })),
  ...(field.type === "multiselect" ? { multiple: true } : {}),
})

export const promptsOf = (form: Pick<QuestionForm, "fields">): Prompt[] => form.fields.map(promptOf)

export const callOf = (form: Pick<QuestionForm, "metadata">) => {
  const id = (form.metadata as { tool?: { id?: unknown } } | undefined)?.tool?.id
  return typeof id === "string" ? id : undefined
}

export interface QuestionAnswerInput {
  readonly sessionID: string
  readonly requestID: string
  readonly answers: ReadonlyArray<string | ReadonlyArray<string>>
}

export function normalize(asked: Asked, answers: QuestionAnswerInput["answers"]): Answers {
  if (answers.length !== asked.questions.length)
    throw new Error(`answers needs one entry per question, ${asked.questions.length} in all, not ${answers.length}.`)
  return answers.map((answer, index) => {
    const list = typeof answer === "string" ? [answer] : [...answer]
    const prompt = asked.questions[index]!
    if (!prompt.multiple && list.length > 1)
      throw new Error(`question ${index + 1} ("${prompt.header}") takes one answer, not ${list.length}.`)
    return list
  })
}

const fieldKey = (index: number) => `q${index}`

export function formAnswer(questions: ReadonlyArray<Prompt>, answers: Answers): FormAnswer {
  const answer: Record<string, string | string[]> = {}
  questions.forEach((prompt, index) => {
    const given = answers[index] ?? []
    if (prompt.multiple) answer[fieldKey(index)] = [...given]
    else if (given.length) answer[fieldKey(index)] = given[0]!
  })
  return answer
}

export const answersOf = (questions: ReadonlyArray<Prompt>, answer: Readonly<Record<string, unknown>> | undefined): Answers =>
  questions.map((_, index) => {
    const value = answer?.[fieldKey(index)]
    if (value === undefined || value === null) return []
    return (Array.isArray(value) ? value : [value]).map((one) => (typeof one === "string" ? one : JSON.stringify(one)))
  })

export const DISMISSED = "The user dismissed this question"

export const LOCATION_CLOSED = "Interaction cancelled because the location shut down"

export interface CallError {
  readonly type: string
  readonly message: string
}

export type Ended = Extract<Elsewhere, { by: "dismissed" | "failed" }> | { readonly by: "stopped" } | { readonly by: "closing" }

export function endedBy(error: CallError): Ended {
  if (error.type !== "aborted") return { by: "failed", error: error.message }
  if (error.message === DISMISSED) return { by: "dismissed" }
  return error.message === LOCATION_CLOSED ? { by: "closing" } : { by: "stopped" }
}
