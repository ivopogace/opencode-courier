import { Schema } from "effect"
import { rethrow, type ToolEditor } from "../kernel/tool.js"
import { answer, isDeclined, PROPOSALS, type AnswerCall, type AnswerPorts, type Waiting } from "./permission.js"
import { answerQuestion, isQuestion, type QuestionPorts } from "./question/index.js"
import { answerText } from "./text.js"

export const AnswerInput = Schema.Struct({
  sessionID: Schema.String.annotate({ description: "The session you started that is waiting, as its notice names it." }),
  requestID: Schema.String.annotate({ description: "The request id from the notice." }),
  reply: Schema.optional(
    Schema.Literals(PROPOSALS).annotate({
      description:
        "For a permission request: reject, or once when the person told you to allow it. With once, OpenCode has the " +
        "person confirm it in your session, and it is passed on only once they have allowed it; always is not granted " +
        "through this tool.",
    }),
  ),
  message: Schema.optional(
    Schema.String.annotate({ description: "For a permission request, with reject: the reason, passed on with the refusal." }),
  ),
  answers: Schema.optional(
    Schema.Array(Schema.Union([Schema.String, Schema.Array(Schema.String)])).annotate({
      description:
        "For a question: one entry per question, in order, each the label the person chose or the text they gave, " +
        "or a list of labels where the question allows several.",
    }),
  ),
})

export interface PersonToolPorts {
  readonly answer: AnswerPorts
  readonly questions: QuestionPorts
  readonly waiting: Waiting
}

async function answerRequest(ports: PersonToolPorts, callerID: string, input: typeof AnswerInput.Type, call?: AnswerCall) {
  const { sessionID, requestID } = input
  if (isQuestion(requestID)) {
    if (input.reply !== undefined || input.message !== undefined)
      throw new Error(`${requestID} is a question: pass the person's answers in answers, not reply or message.`)
    if (input.answers === undefined) throw new Error(`${requestID} is a question: answers is required, one entry per question.`)
    return answerQuestion(ports.questions, callerID, { sessionID, requestID, answers: input.answers })
  }
  if (input.answers !== undefined)
    throw new Error(`${requestID} is a permission request: pass the answer you propose in reply (once or reject), not answers.`)
  if (input.reply === undefined) throw new Error(`${requestID} is a permission request: reply is required, once or reject.`)
  return answer(ports.answer, ports.waiting, callerID, {
    sessionID,
    requestID,
    reply: input.reply,
    ...(input.message !== undefined ? { message: input.message } : {}),
    ...(call ? { call } : {}),
  })
}

export const ANSWER_TOOL = "courier_answer"

export function addPersonTools(tools: ToolEditor, ports: PersonToolPorts) {
  tools.add({
    name: ANSWER_TOOL,
    options: { codemode: false },
    description:
      "Refuse a permission request, or pass on what the person you are working with told you in your conversation as " +
      "their answer to a permission request or a question, of a session you started with courier_spawn (or one started " +
      "from it), after a notice from it named the request. The person answers these themselves in their terminal, where " +
      "each opens by itself, so most need no call from you. Only the top session of a tree gets those notices and can " +
      "answer. For a permission request, reply is reject, with the reason in message, when the request plainly goes " +
      "against what the person asked of you, or the answer they told you, once or reject: you cannot allow it yourself. " +
      "With once, OpenCode asks the person in your session, as its own permission prompt for what that session asked, " +
      "under your permission rules, and the call returns once they have answered; what they allow is passed on, and a " +
      "refusal with a reason fails this call and is passed on with the reason. For a question, answers is what the " +
      "person told you, one entry per question; never answer for them, and do not ask them again with your question " +
      "tool. The session carries on once it has the answer.",
    input: AnswerInput,
    execute: async (input, context) => {
      const call: AnswerCall = { messageID: context.messageID, callID: context.id }
      const result = await answerRequest(ports, context.sessionID, input, call).catch((error: unknown) => {
        if (isDeclined(error)) throw error
        return rethrow(ANSWER_TOOL)(error)
      })
      return { content: answerText(result), metadata: result }
    },
  })
}
