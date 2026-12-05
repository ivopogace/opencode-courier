import type { Plugin } from "@opencode/plugin"
import { lineage, subtree } from "../tree/index.js"
import { isMirrored } from "./mirror.js"
import { ownRequests, pendingOf, type Permissions } from "./permission.js"
import { terminalSeen } from "./presence.js"
import { answerForPerson, pendingQuestions, type QuestionPorts } from "./question/index.js"
import { personRpc, type Answered, type Asks } from "./rpc.js"

export interface PersonRpcPorts {
  readonly questions: QuestionPorts
  readonly permissions: () => Iterable<Permissions>
}

export async function asks(ports: PersonRpcPorts, sessionID: string): Promise<Asks> {
  const { storage } = ports.questions
  const top = (await lineage(storage, sessionID)).at(-1)?.parentID ?? sessionID
  terminalSeen(ports.questions.presence, top, ports.questions.now())
  const { nodes } = await subtree(storage, top, { now: ports.questions.now() })
  const own = nodes.length ? await ownRequests(ports.permissions(), top).catch(() => []) : []
  const waiting = await Promise.all(
    nodes.map(({ entry }) =>
      Promise.all([
        pendingOf(ports.permissions(), entry.sessionID).catch(() => []),
        pendingQuestions(storage, entry.sessionID).catch(() => []),
      ]),
    ),
  )
  return {
    top,
    sessions: nodes.map(({ entry, depth }) => ({
      sessionID: entry.sessionID,
      title: entry.title,
      parentID: entry.parentID,
      depth,
    })),
    permissions: [
      ...own.map(({ request, passesOn }) => ({
        sessionID: top,
        requestID: request.id,
        action: request.action,
        resources: [...request.resources],
        ...(request.save?.length ? { save: [...request.save] } : {}),
        ...(passesOn ? { passesOn } : {}),
      })),
      ...nodes.flatMap(({ entry }, index) =>
        waiting[index]![0].flatMap((pending) =>
          pending.type === "permission"
            ? [
                {
                  sessionID: entry.sessionID,
                  requestID: pending.requestID,
                  action: pending.action,
                  resources: pending.resources,
                  ...(pending.save ? { save: pending.save } : {}),
                  ...(isMirrored(pending.requestID) ? { mirrored: true } : {}),
                },
              ]
            : [],
        ),
      ),
    ],
    questions: nodes.flatMap(({ entry }, index) =>
      waiting[index]![1].map(({ requestID, questions, stopped }) => ({
        sessionID: entry.sessionID,
        requestID,
        questions,
        ...(stopped ? { stopped } : {}),
        ...(isMirrored(requestID) ? { mirrored: true } : {}),
      })),
    ),
  }
}

export async function answer(ports: PersonRpcPorts, input: { sessionID: string; requestID: string; answers: ReadonlyArray<ReadonlyArray<string>> }): Promise<Answered> {
  try {
    const result = await answerForPerson(ports.questions, input)
    return result.answered ? { answered: true, by: result.by } : { answered: false }
  } catch (error) {
    return { answered: false, problem: error instanceof Error ? error.message : String(error) }
  }
}

export function registerPersonRpc(rpc: Pick<Plugin.Context["rpc"], "register">, ports: PersonRpcPorts) {
  return rpc.register(personRpc, {
    asks: ({ sessionID }) => asks(ports, sessionID),
    answer: (input) => answer(ports, input),
  })
}
