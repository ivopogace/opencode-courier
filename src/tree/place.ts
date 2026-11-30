import { realpath, stat } from "node:fs/promises"
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { isDeclined } from "../kernel/tool.js"
import { obj, str } from "../platform/json.js"
import type { CourierPorts } from "./ports.js"
import {
  fileDirectoryRefusal,
  missingDirectoryRefusal,
  otherRepositoryRefusal,
  outsideDirectoryRefusal,
  ownFolderRefusal,
  relativeDirectoryRefusal,
  rootDirectoryRefusal,
  uncheckedDirectoryRefusal,
} from "./text.js"

export interface SpawnCall {
  readonly messageID: string
  readonly callID: string
}

export type PlacePorts = Pick<CourierPorts, "session" | "assert" | "checkout" | "workspace">

const isRoot = (directory: string) => parse(directory).root === directory

export function contains(parent: string, child: string) {
  const between = relative(parent, child)
  return between === "" || (!isAbsolute(between) && between !== ".." && !between.startsWith(`..${sep}`))
}

const reasonOf = (error: unknown) => str(obj(error).message) || String(error)

export async function place(ports: PlacePorts, parentID: string, written: string, call?: SpawnCall) {
  if (!isAbsolute(written)) throw new Error(relativeDirectoryRefusal(written))
  const directory = resolve(written)
  if (isRoot(directory)) throw new Error(rootDirectoryRefusal(directory))
  if (ports.workspace) throw new Error(ownFolderRefusal("this session runs in a workspace, not in a folder on this machine"))
  const own = await ownFolder(ports, parentID)
  if (!contains(own, directory)) await allowOutside(ports, parentID, { directory, own }, call)
  await existing(directory)
  await sameRepository(ports, own, directory)
  return directory
}

async function ownFolder(ports: PlacePorts, parentID: string) {
  const directory = await ports.session.get({ sessionID: parentID }).then(
    (info) => str(obj(obj(info).location).directory),
    (error: unknown) => {
      throw new Error(ownFolderRefusal(reasonOf(error)))
    },
  )
  if (!directory || !isAbsolute(directory)) throw new Error(ownFolderRefusal(directory ? `${directory} is not an absolute path` : "OpenCode names none"))
  return resolve(directory)
}

async function allowOutside(ports: PlacePorts, parentID: string, folders: { directory: string; own: string }, call?: SpawnCall) {
  try {
    await ports.assert({
      sessionID: parentID,
      action: "external_directory",
      resources: [join(folders.directory, "*").replaceAll("\\", "/")],
      metadata: { source: "courier", tool: "courier_spawn" },
      ...(call ? { source: { type: "tool", messageID: call.messageID, id: call.callID } } : {}),
    })
  } catch (error) {
    if (isDeclined(error)) throw error
    throw new Error(outsideDirectoryRefusal(folders.directory, folders.own, reasonOf(error)))
  }
}

async function existing(directory: string) {
  const unchecked = (error: unknown) => new Error(uncheckedDirectoryRefusal(directory, reasonOf(error)))
  const found = await stat(directory).catch((error: unknown) => {
    const code = str(obj(error).code)
    throw code === "ENOENT" || code === "ENOTDIR" ? new Error(missingDirectoryRefusal(directory)) : unchecked(error)
  })
  if (!found.isDirectory()) throw new Error(fileDirectoryRefusal(directory))
  const real = await realpath(directory).catch((error: unknown) => {
    throw unchecked(error)
  })
  if (isRoot(real)) throw new Error(rootDirectoryRefusal(directory))
}

async function sameRepository(ports: PlacePorts, own: string, directory: string) {
  const [mine, theirs] = await Promise.all([ports.checkout(own), ports.checkout(directory)]).catch((error: unknown) => {
    throw new Error(uncheckedDirectoryRefusal(directory, reasonOf(error)))
  })
  const same = mine ? theirs?.repository === mine.repository : theirs === undefined && contains(own, directory)
  if (!same) throw new Error(otherRepositoryRefusal(directory, own, mine !== undefined))
}
