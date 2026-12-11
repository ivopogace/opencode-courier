import { describeFailure } from "../kernel/protocol.js"
import { modelName } from "./domain.js"
import { admit } from "./limits.js"
import { chooseModel } from "./model.js"
import { place, type SpawnCall } from "./place.js"
import type { CourierPorts, RosterEntry } from "./ports.js"
import { syncStanding } from "./standing.js"
import { childStore } from "./store.js"
import { childBrief, childBranch, DIRECTORY_WITH_ISOLATE, headRefusal, ROLE_KEY, rolePart } from "./text.js"

export interface SpawnInput {
  readonly task: string
  readonly title?: string
  readonly agent?: string
  readonly isolate?: boolean
  readonly directory?: string
  readonly model?: string
  readonly variant?: string
}

const CHILD_RULES = [
  { action: "automation_*", resource: "*", effect: "deny" },
  { action: "opencode_session_interrupt", resource: "*", effect: "deny" },
] as const

function titleOf(task: string) {
  const line = task.trim().split("\n")[0] ?? ""
  return line.length > 60 ? `${line.slice(0, 57)}...` : line
}

async function dropWorktree(ports: CourierPorts, directory: string) {
  try {
    await ports.worktree.remove({ projectID: ports.projectID, directory, force: false })
  } catch {}
}

const directoryOf = (input: SpawnInput) => (typeof input.directory === "string" ? input.directory.trim() || undefined : undefined)

export async function spawn(ports: CourierPorts, parentID: string, input: SpawnInput, call?: SpawnCall) {
  if (input.isolate && directoryOf(input) !== undefined) throw new Error(DIRECTORY_WITH_ISOLATE)
  const admitted = await admit(ports, parentID)
  try {
    return await start(ports, parentID, input, admitted, call)
  } finally {
    admitted.release()
  }
}

async function start(ports: CourierPorts, parentID: string, input: SpawnInput, admitted: Awaited<ReturnType<typeof admit>>, call?: SpawnCall) {
  const { worktree, placed, handedDown, model, ...child } = await create(ports, parentID, input, call)
  admitted.reservation.sessionID = child.sessionID
  const entry: RosterEntry = {
    ...child,
    parentID,
    isolated: worktree !== undefined,
    createdAt: ports.now(),
    reports: "status",
    ...(worktree ? { source: ports.directory, project: ports.projectID } : {}),
    ...(model ? { model } : {}),
    ...(placed ? { placed } : {}),
  }
  await enrol(ports, entry, worktree)
  await nameBoth(ports, entry, admitted.depth)
  try {
    await handOver(ports, entry, admitted.depth, input.task)
  } finally {
    await syncStanding(ports, parentID)
  }
  return {
    sessionID: entry.sessionID,
    directory: entry.directory,
    ...(handedDown?.from ? { fromParent: true } : {}),
    ...(handedDown?.uncommitted ? { uncommitted: true } : {}),
    ...(model ? { model } : {}),
    ...(admitted.depth > 1 ? { belowTop: true } : {}),
  }
}

async function create(ports: CourierPorts, parentID: string, input: SpawnInput, call?: SpawnCall) {
  const { model, parent } = await chooseModel(ports, parentID, input, input.agent)
  const written = directoryOf(input)
  const folder = written === undefined ? undefined : await place(ports, parentID, written, call)
  const handedDown = input.isolate ? await parentWork(ports, parentID) : undefined
  const worktree = input.isolate
    ? (await ports.worktree.create({ projectID: ports.projectID, ...(handedDown?.from ? { from: handedDown.from.directory, branch: handedDown.from.head } : {}) })).directory
    : undefined
  const location = worktree ?? folder
  const base = worktree ? await ports.head(worktree) : undefined
  const title = input.title ?? titleOf(input.task)
  const child = await ports.session
    .create({
      title,
      ...(input.agent ? { agent: input.agent } : {}),
      ...(model ? { model } : {}),
      ...(location ? { location: { directory: location } } : {}),
      permissions: [...CHILD_RULES],
      metadata: { courier: { parentID } },
    })
    .catch(async (error: unknown) => {
      if (worktree) await dropWorktree(ports, worktree)
      throw error
    })
  return {
    sessionID: child.id,
    title,
    directory: worktree ?? child.location.directory,
    worktree,
    placed: folder === undefined ? undefined : (true as const),
    handedDown,
    ...(base ? { base } : {}),
    ...(model && (!parent || modelName(model) !== modelName(parent)) ? { model: modelName(model) } : {}),
  }
}

async function parentWork(ports: CourierPorts, parentID: string) {
  const parent = await childStore(ports.storage).indexedEntry(parentID)
  const directory = parent?.directory ?? ports.directory
  const from = parent?.isolated || parent?.placed ? await ownCommit(ports, directory, parent.isolated) : undefined
  const uncommitted = (await ports.dirty(directory).catch(() => undefined)) === true
  return { ...(from ? { from } : {}), uncommitted }
}

async function ownCommit(ports: CourierPorts, directory: string, isolated: boolean) {
  const head = await ports.head(directory)
  const root = isolated ? directory : await ports.checkout(directory).catch(() => undefined)
  if (!head || !root) throw new Error(headRefusal(directory, isolated))
  return { directory: root, head }
}

async function enrol(ports: CourierPorts, entry: RosterEntry, worktree: string | undefined) {
  try {
    await childStore(ports.storage).record(entry)
  } catch (error) {
    await ports.session.remove({ sessionID: entry.sessionID }).catch((removal: unknown) =>
      ports.log(`courier_spawn: ${entry.sessionID}, which the roster could not record, was not removed: ${String(removal)}`),
    )
    if (worktree) await dropWorktree(ports, worktree)
    throw describeFailure("roster", error)
  }
}

async function handOver(ports: CourierPorts, entry: RosterEntry, depth: number, task: string) {
  const children = childStore(ports.storage)
  await children.prompted(entry.sessionID, ports.now()).catch(() => undefined)
  try {
    await ports.session.prompt({ sessionID: entry.sessionID, text: childBrief(entry.parentID, task, depth, ports.limits, entry.isolated ? childBranch(entry.sessionID) : undefined), metadata: { source: "courier", task: true } })
  } catch (error) {
    await children.settled(entry.sessionID, "failed", ports.now()).catch(() => undefined)
    throw error
  }
}

async function nameBoth(ports: CourierPorts, child: RosterEntry, depth: number) {
  const { parentID } = child
  await nameRole(ports, child.sessionID, depth)
  const rootNamed = ports.roles.get(parentID)?.entry === true
  const fresh = depth === 1 && !rootNamed
  const renamed = fresh ? await nameRole(ports, parentID, depth - 1) : false
  if (renamed || (depth === 1 && rootNamed)) ports.roles.set(parentID, { depth: depth - 1, entry: true })
  else ports.roles.delete(parentID)
}

async function nameRole(ports: CourierPorts, sessionID: string, depth: number) {
  const entries = ports.session.instructions.entry
  try {
    await entries.put({ sessionID, key: ROLE_KEY, value: rolePart(depth, ports.limits) })
    return true
  } catch (error) {
    ports.log(`courier_spawn: the role entry of ${sessionID} could not be written, so its role goes in a system part: ${String(error)}`)
    return false
  }
}
