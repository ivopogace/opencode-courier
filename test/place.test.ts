import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
import { checkoutOf, cleanup } from "../src/tree/cleanup.js"
import { DEFAULT_LIMITS } from "../src/tree/domain.js"
import { contains, place } from "../src/tree/place.js"
import type { Checkout, CleanupPorts, CourierPorts } from "../src/tree/ports.js"
import { spawn } from "../src/tree/spawn.js"
import { childStore, rosterKey } from "../src/tree/store.js"
import {
  DIRECTORY_WITH_ISOLATE,
  fileDirectoryRefusal,
  headRefusal,
  missingDirectoryRefusal,
  otherRepositoryRefusal,
  outsideDirectoryRefusal,
  ownFolderRefusal,
  relativeDirectoryRefusal,
  rootDirectoryRefusal,
  spawnText,
  uncheckedDirectoryRefusal,
} from "../src/tree/text.js"

type Call = { method: string; input: any }

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function folders() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "courier-place-")))
  dirs.push(base)
  const own = join(base, "repo")
  const inside = join(own, "packages", "app")
  const prepared = join(base, "prepared")
  const other = join(base, "repo-other")
  for (const dir of [inside, prepared, other]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(own, "file.txt"), "f\n")
  return { base, own, inside, prepared, other }
}

const REPO: Checkout = { repository: "/git/repo/.git", root: "/git/repo" }

function fakePorts(
  own: string,
  overrides: {
    checkouts?: (directory: string) => Checkout | undefined
    assert?: (input: any) => void
    info?: () => unknown
    head?: (directory: string) => string | undefined
    directory?: string
    workspace?: boolean
  } = {},
) {
  const calls: Call[] = []
  const store = new Map<string, unknown>()
  const record = (method: string, result: (input: any) => unknown) => async (input: any) => {
    calls.push({ method, input })
    return result(input)
  }
  const ports = {
    directory: overrides.directory ?? own,
    workspace: overrides.workspace ?? false,
    projectID: "proj_1",
    now: () => 1_000,
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      create: record("session.create", (input) => ({ id: "ses_child", location: { directory: input.location?.directory ?? overrides.directory ?? own } })),
      prompt: record("session.prompt", () => ({ id: "msg_1" })),
      synthetic: record("session.synthetic", () => ({ id: "msg_2" })),
      get: record("session.get", () => (overrides.info ? overrides.info() : { id: "ses_parent", location: { directory: own }, time: { created: 1, updated: 5, idle: 5 } })),
      context: record("session.context", () => []),
    },
    agent: { get: record("agent.get", () => ({ data: { id: "build" } })) },
    defaultModel: async () => undefined,
    models: async () => [],
    worktree: {
      create: record("worktree.create", () => ({ directory: "/data/worktree/new" })),
      remove: record("worktree.remove", () => undefined),
    },
    assert: record("permission.assert", (input) => overrides.assert?.(input)),
    checkout: record("checkout", (directory) => (overrides.checkouts ? overrides.checkouts(directory) : REPO)),
    head: async (directory: string) => (overrides.head ? overrides.head(directory) : "abc123"),
    dirty: async () => false,
    pending: async () => [],
    forms: async () => [],
    limits: DEFAULT_LIMITS,
    gate: { reserved: new Set(), turn: Promise.resolve() },
    roles: new Map(),
    log: () => undefined,
  } as unknown as CourierPorts
  const made = () => calls.filter((call) => ["session.create", "session.prompt", "worktree.create"].includes(call.method))
  const asserted = () => calls.filter((call) => call.method === "permission.assert").map((call) => call.input)
  return { ports, calls, store, made, asserted }
}

const denied = (message: string) => Object.assign(new Error(message), { _tag: "Tool.Error", error: { _tag: "Permission.BlockedError" } })
const declined = () => Object.assign(new Error(""), { _tag: "Permission.DeclinedError" })

describe("contains", () => {
  test("compares by path component, never by the string's prefix", () => {
    expect(contains("/a/repo", "/a/repo")).toBe(true)
    expect(contains("/a/repo", "/a/repo/packages/app")).toBe(true)
    expect(contains("/a/repo", "/a/repo-other")).toBe(false)
    expect(contains("/a/repo", "/a/repository/x")).toBe(false)
    expect(contains("/a/repo", "/a")).toBe(false)
    expect(contains("/a/repo", "/a/repo/../other")).toBe(false)
    expect(contains("/a/repo", "/a/repo/..hidden")).toBe(true)
  })
})

describe("courier_spawn with a directory", () => {
  test("a folder inside the caller's own folder is accepted as it is: no permission is asked, and the session starts there", async () => {
    const { own, inside } = folders()
    const { ports, calls, store, asserted } = fakePorts(own)

    const child = await spawn(ports, "ses_parent", { task: "t", directory: inside })

    expect(asserted()).toEqual([])
    expect(calls.find((call) => call.method === "session.create")!.input).toMatchObject({ location: { directory: inside } })
    expect(child).toEqual({ sessionID: "ses_child", directory: inside })
    expect(spawnText(child)).toStartWith(`Started session ses_child in ${inside}.`)
    expect(store.get(rosterKey("ses_parent", "ses_child"))).toMatchObject({ directory: inside, isolated: false, placed: true })
    expect(store.get(rosterKey("ses_parent", "ses_child"))).not.toHaveProperty("source")
  })

  test("the caller's own folder itself is accepted", async () => {
    const { own } = folders()
    const { ports, asserted } = fakePorts(own)

    expect(await spawn(ports, "ses_parent", { task: "t", directory: own })).toMatchObject({ directory: own })
    expect(asserted()).toEqual([])
  })

  test("the path checked is the path passed on: .. and a trailing slash are resolved first", async () => {
    const { own, inside } = folders()
    const { ports, calls, asserted } = fakePorts(own)

    await spawn(ports, "ses_parent", { task: "t", directory: `${own}/packages/../packages/app/` })

    expect(calls.find((call) => call.method === "session.create")!.input.location).toEqual({ directory: inside })
    expect(calls.filter((call) => call.method === "checkout").map((call) => call.input)).toEqual([own, inside])
    expect(asserted()).toEqual([])
  })

  test("the caller's folder is its session's own location, not the plugin instance's", async () => {
    const { own, inside, prepared } = folders()
    const { ports, asserted } = fakePorts(own, { directory: prepared })

    await spawn(ports, "ses_parent", { task: "t", directory: inside })
    expect(asserted()).toEqual([])

    await spawn(ports, "ses_parent", { task: "t", directory: prepared })
    expect(asserted()).toHaveLength(1)
  })

  test("a folder outside it asserts the caller's external_directory permission on <folder>/*, and starts when allowed", async () => {
    const { own, prepared } = folders()
    const { ports, calls, store, asserted } = fakePorts(own)

    const child = await spawn(ports, "ses_parent", { task: "t", directory: prepared }, { messageID: "msg_p", callID: "call_1" })

    expect(asserted()).toEqual([
      {
        sessionID: "ses_parent",
        action: "external_directory",
        resources: [`${prepared}/*`],
        metadata: { source: "courier", tool: "courier_spawn" },
        source: { type: "tool", messageID: "msg_p", id: "call_1" },
      },
    ])
    expect(calls.find((call) => call.method === "session.create")!.input.location).toEqual({ directory: prepared })
    expect(child.directory).toBe(prepared)
    expect(store.get(rosterKey("ses_parent", "ses_child"))).toMatchObject({ isolated: false, placed: true })
  })

  test("a folder whose name only starts like the caller's is outside it", async () => {
    const { own, other } = folders()
    const { ports, asserted } = fakePorts(own)

    await spawn(ports, "ses_parent", { task: "t", directory: other })

    expect(asserted().map((input) => input.resources)).toEqual([[`${other}/*`]])
  })

  test("a .. that leaves the caller's folder is outside it", async () => {
    const { own, prepared } = folders()
    const { ports, asserted } = fakePorts(own)

    await spawn(ports, "ses_parent", { task: "t", directory: `${own}/../prepared` })

    expect(asserted().map((input) => input.resources)).toEqual([[`${prepared}/*`]])
  })

  test("a deny rule refuses the spawn with its reason, and nothing is created or rostered", async () => {
    const { own, prepared } = folders()
    const { ports, store, made } = fakePorts(own, {
      assert: () => {
        throw denied("Permission denied: external_directory")
      },
    })

    await expect(spawn(ports, "ses_parent", { task: "t", directory: prepared })).rejects.toThrow(
      outsideDirectoryRefusal(prepared, own, "Permission denied: external_directory"),
    )
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
    expect(ports.gate.reserved.size).toBe(0)
  })

  test("the person's plain decline is rethrown as it is", async () => {
    const { own, prepared } = folders()
    const plain = declined()
    const { ports, store, made } = fakePorts(own, {
      assert: () => {
        throw plain
      },
    })

    const failure = await spawn(ports, "ses_parent", { task: "t", directory: prepared }).then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(failure).toBe(plain)
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
  })

  test("the permission is asked before the disk is read, so a refused caller learns nothing of a folder outside its own", async () => {
    const { own, base } = folders()
    const missing = join(base, "no-such-folder")
    const { ports, calls } = fakePorts(own, {
      assert: () => {
        throw denied("no")
      },
    })

    await expect(spawn(ports, "ses_parent", { task: "t", directory: missing })).rejects.toThrow(outsideDirectoryRefusal(missing, own, "no"))
    expect(calls.map((call) => call.method)).not.toContain("checkout")
  })

  test("a relative path is refused before anything is read", async () => {
    const { own } = folders()
    const { ports, calls } = fakePorts(own)

    for (const given of ["packages/app", "./packages", "~/work"]) {
      const before = calls.length
      await expect(place(ports, "ses_parent", given)).rejects.toThrow(relativeDirectoryRefusal(given))
      expect(calls).toHaveLength(before)
    }
  })

  test("the filesystem root is refused, also through a link to it", async () => {
    const { own } = folders()
    const { ports, store, made } = fakePorts(own)
    const root = parse(own).root
    symlinkSync(root, join(own, "everything"))

    await expect(spawn(ports, "ses_parent", { task: "t", directory: root })).rejects.toThrow(rootDirectoryRefusal(root))
    await expect(spawn(ports, "ses_parent", { task: "t", directory: join(own, "packages", "..", "..", "..", "..", "..", "..", "..", "..") })).rejects.toThrow(
      rootDirectoryRefusal(root),
    )
    await expect(spawn(ports, "ses_parent", { task: "t", directory: join(own, "everything") })).rejects.toThrow(rootDirectoryRefusal(join(own, "everything")))
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
  })

  test("a missing path and a file are refused, and nothing is created or rostered", async () => {
    const { own } = folders()
    const { ports, store, made } = fakePorts(own)

    await expect(spawn(ports, "ses_parent", { task: "t", directory: join(own, "nowhere") })).rejects.toThrow(missingDirectoryRefusal(join(own, "nowhere")))
    await expect(spawn(ports, "ses_parent", { task: "t", directory: join(own, "file.txt", "below") })).rejects.toThrow(
      missingDirectoryRefusal(join(own, "file.txt", "below")),
    )
    await expect(spawn(ports, "ses_parent", { task: "t", directory: join(own, "file.txt") })).rejects.toThrow(fileDirectoryRefusal(join(own, "file.txt")))
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
    expect(ports.gate.reserved.size).toBe(0)
  })

  test("a folder of another repository is refused with a message that says so, inside the caller's folder or outside it", async () => {
    const { own, inside, prepared } = folders()
    const elsewhere: Checkout = { repository: "/git/other/.git", root: "/git/other" }
    const { ports, store, made } = fakePorts(own, { checkouts: (directory) => (directory === own ? REPO : elsewhere) })

    await expect(spawn(ports, "ses_parent", { task: "t", directory: prepared })).rejects.toThrow(otherRepositoryRefusal(prepared, own, true))
    await expect(spawn(ports, "ses_parent", { task: "t", directory: inside })).rejects.toThrow(otherRepositoryRefusal(inside, own, true))
    expect(otherRepositoryRefusal(prepared, own, true)).toContain("a folder of another repository is refused")
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
  })

  test("a folder in no repository is refused when the caller is in one", async () => {
    const { own, prepared } = folders()
    const { ports, made } = fakePorts(own, { checkouts: (directory) => (directory === own ? REPO : undefined) })

    await expect(spawn(ports, "ses_parent", { task: "t", directory: prepared })).rejects.toThrow(otherRepositoryRefusal(prepared, own, true))
    expect(made()).toEqual([])
  })

  test("a worktree of the caller's repository is the same repository, whatever its own root", async () => {
    const { own, prepared } = folders()
    const { ports } = fakePorts(own, { checkouts: (directory) => (directory === own ? REPO : { repository: REPO.repository, root: prepared }) })

    expect(await spawn(ports, "ses_parent", { task: "t", directory: prepared })).toMatchObject({ directory: prepared })
  })

  test("a caller in no repository may name only a folder inside its own that is in none either", async () => {
    const { own, inside, prepared } = folders()
    const none = fakePorts(own, { checkouts: () => undefined })
    expect(await spawn(none.ports, "ses_parent", { task: "t", directory: inside })).toMatchObject({ directory: inside })
    await expect(spawn(none.ports, "ses_parent", { task: "t", directory: prepared })).rejects.toThrow(otherRepositoryRefusal(prepared, own, false))

    const nested = fakePorts(own, { checkouts: (directory) => (directory === own ? undefined : REPO) })
    await expect(spawn(nested.ports, "ses_parent", { task: "t", directory: inside })).rejects.toThrow(otherRepositoryRefusal(inside, own, false))
    expect(nested.made()).toEqual([])
  })

  test("a repository that cannot be read refuses the spawn", async () => {
    const { own, inside } = folders()
    const { ports, store, made } = fakePorts(own, {
      checkouts: (directory) => {
        if (directory === inside) throw new Error("git rev-parse in x: detected dubious ownership")
        return REPO
      },
    })

    await expect(spawn(ports, "ses_parent", { task: "t", directory: inside })).rejects.toThrow(
      uncheckedDirectoryRefusal(inside, "git rev-parse in x: detected dubious ownership"),
    )
    expect(made()).toEqual([])
    expect(store.size).toBe(0)
  })

  test("a caller whose own folder cannot be read is refused, as is one in a workspace", async () => {
    const { own, inside } = folders()
    const unread = fakePorts(own, {
      info: () => {
        throw new Error("Session not found")
      },
    })
    await expect(place(unread.ports, "ses_parent", inside)).rejects.toThrow(ownFolderRefusal("Session not found"))

    const nameless = fakePorts(own, { info: () => ({ id: "ses_parent" }) })
    await expect(place(nameless.ports, "ses_parent", inside)).rejects.toThrow(ownFolderRefusal("OpenCode names none"))

    const workspace = fakePorts(own, { workspace: true })
    await expect(place(workspace.ports, "ses_parent", inside)).rejects.toThrow("this session runs in a workspace")
    expect(workspace.calls).toEqual([])
  })

  test("with isolate it is refused before anything is reserved or read", async () => {
    const { own, inside } = folders()
    const { ports, calls } = fakePorts(own)

    await expect(spawn(ports, "ses_parent", { task: "t", directory: inside, isolate: true })).rejects.toThrow(DIRECTORY_WITH_ISOLATE)
    expect(calls).toEqual([])
    expect(ports.gate.reserved.size).toBe(0)
  })

  test("an empty directory is no directory: the session starts where its parent runs, with isolate too", async () => {
    const { own } = folders()
    const { ports, calls, store, asserted } = fakePorts(own)

    for (const directory of ["", "   "]) await spawn(ports, "ses_parent", { task: "t", directory })
    expect(calls.filter((call) => call.method === "session.create").map((call) => "location" in call.input)).toEqual([false, false])
    expect(store.get(rosterKey("ses_parent", "ses_child"))).not.toHaveProperty("placed")
    expect(asserted()).toEqual([])

    expect(await spawn(ports, "ses_parent", { task: "t", directory: "", isolate: true })).toMatchObject({ directory: "/data/worktree/new" })
  })

  test("a wrong model is refused before the person is asked for the folder", async () => {
    const { own, prepared } = folders()
    const { ports, asserted } = fakePorts(own)

    await expect(spawn(ports, "ses_parent", { task: "t", directory: prepared, model: "nonsense" })).rejects.toThrow("model must be provider/model")
    expect(asserted()).toEqual([])
  })
})

describe("a child started in a directory", () => {
  const placedChild = (ports: CourierPorts, directory: string) =>
    childStore(ports.storage).record({ sessionID: "ses_placed", parentID: "ses_root", title: "P", directory, isolated: false, createdAt: 1, placed: true })

  test("is only forgotten by courier_cleanup, which neither inspects nor removes its folder", async () => {
    const { own, prepared } = folders()
    const { ports, store } = fakePorts(own)
    await spawn(ports, "ses_parent", { task: "t", directory: prepared })
    const touched: string[] = []
    const cleanupPorts: CleanupPorts = {
      ...ports,
      inspect: async () => {
        touched.push("inspect")
        return { changes: ["dirty.txt"], commits: ["abc Work"] }
      },
      worktree: {
        remove: async () => {
          touched.push("remove")
        },
      },
    }

    for (const force of [false, true]) {
      expect(await cleanup(cleanupPorts, "ses_parent", { sessionID: "ses_child", force })).toEqual({ sessionID: "ses_child", directory: prepared, outcome: "forgotten" })
      expect(store.has(rosterKey("ses_parent", "ses_child"))).toBe(false)
      await spawn(ports, "ses_parent", { task: "t", directory: prepared })
    }
    expect(touched).toEqual([])
    expect(realpathSync(prepared)).toBe(prepared)
  })

  test("starts its own sessions in its folder: courier names no location, so OpenCode uses the calling instance's", async () => {
    const { prepared } = folders()
    const { ports, calls, store } = fakePorts(prepared)
    await placedChild(ports, prepared)

    const child = await spawn(ports, "ses_placed", { task: "t" })

    expect(calls.find((call) => call.method === "session.create")!.input).not.toHaveProperty("location")
    expect(child).toMatchObject({ directory: prepared, belowTop: true })
    expect(store.get(rosterKey("ses_placed", "ses_child"))).toMatchObject({ directory: prepared, isolated: false })
    expect(store.get(rosterKey("ses_placed", "ses_child"))).not.toHaveProperty("placed")
  })

  test("hands an isolated session the commit its folder is on, from the checkout that folder is in", async () => {
    const { prepared } = folders()
    const sub = join(prepared, "packages")
    mkdirSync(sub)
    const heads: string[] = []
    const { ports, calls, store } = fakePorts(sub, {
      checkouts: () => ({ repository: REPO.repository, root: prepared }),
      head: (directory) => {
        heads.push(directory)
        return directory === sub ? "wt777" : "new000"
      },
    })
    await placedChild(ports, sub)

    const child = await spawn(ports, "ses_placed", { task: "t", isolate: true })

    expect(calls.find((call) => call.method === "worktree.create")!.input).toEqual({ projectID: "proj_1", from: prepared, branch: "wt777" })
    expect(heads).toEqual([sub, "/data/worktree/new"])
    expect(child).toMatchObject({ directory: "/data/worktree/new", fromParent: true })
    expect(store.get(rosterKey("ses_placed", "ses_child"))).toMatchObject({ isolated: true, base: "new000" })
    expect(store.get(rosterKey("ses_placed", "ses_child"))).not.toHaveProperty("placed")
  })

  test("refuses an isolated session when its folder's commit or checkout cannot be read, and makes no worktree", async () => {
    const { prepared } = folders()
    const headless = fakePorts(prepared, { head: () => undefined })
    await placedChild(headless.ports, prepared)
    await expect(spawn(headless.ports, "ses_placed", { task: "t", isolate: true })).rejects.toThrow(headRefusal(prepared, false))

    const lost = fakePorts(prepared, {
      checkouts: () => {
        throw new Error("git is gone")
      },
    })
    await placedChild(lost.ports, prepared)
    await expect(spawn(lost.ports, "ses_placed", { task: "t", isolate: true })).rejects.toThrow(headRefusal(prepared, false))

    const none = fakePorts(prepared, { checkouts: () => undefined })
    await placedChild(none.ports, prepared)
    await expect(spawn(none.ports, "ses_placed", { task: "t", isolate: true })).rejects.toThrow("HEAD of your folder")

    for (const { made } of [headless, lost, none]) expect(made()).toEqual([])
  })

  test("a plain child's isolated session still starts from the project, without reading a checkout", async () => {
    const { own } = folders()
    const { ports, calls } = fakePorts(own)
    await childStore(ports.storage).record({ sessionID: "ses_plain", parentID: "ses_root", title: "P", directory: own, isolated: false, createdAt: 1 })

    const child = await spawn(ports, "ses_plain", { task: "t", isolate: true })

    expect(calls.find((call) => call.method === "worktree.create")!.input).toEqual({ projectID: "proj_1" })
    expect(calls.map((call) => call.method)).not.toContain("checkout")
    expect(child).not.toHaveProperty("fromParent")
  })
})

describe("checkoutOf", () => {
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" })

  function repositories() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "courier-checkout-")))
    dirs.push(base)
    const repo = join(base, "repo")
    const worktree = join(base, "worktree")
    const clone = join(base, "clone")
    const plain = join(base, "plain")
    execFileSync("git", ["init", "-q", repo])
    mkdirSync(join(repo, "packages"))
    writeFileSync(join(repo, "packages", "a.txt"), "a\n")
    run(repo, "add", ".")
    run(repo, "commit", "-q", "-m", "first")
    run(repo, "worktree", "add", "-q", "--detach", worktree)
    execFileSync("git", ["clone", "-q", repo, clone])
    mkdirSync(plain)
    return { repo, worktree, clone, plain }
  }

  test("a repository's worktrees and their subfolders share its repository, each with its own root", async () => {
    const { repo, worktree } = repositories()

    const main = await checkoutOf(repo)
    expect(main).toEqual({ repository: join(repo, ".git"), root: repo })
    expect(await checkoutOf(join(repo, "packages"))).toEqual(main)
    expect(await checkoutOf(worktree)).toEqual({ repository: join(repo, ".git"), root: worktree })
    expect(await checkoutOf(join(worktree, "packages"))).toEqual({ repository: join(repo, ".git"), root: worktree })
  })

  test("a clone is another repository, and a folder in none has no checkout", async () => {
    const { repo, clone, plain } = repositories()

    expect((await checkoutOf(clone))!.repository).toBe(join(clone, ".git"))
    expect((await checkoutOf(clone))!.repository).not.toBe((await checkoutOf(repo))!.repository)
    expect(await checkoutOf(plain)).toBeUndefined()
  })

  test("a folder git cannot be run in is an error, not a folder in no repository", async () => {
    const { repo } = repositories()

    await expect(checkoutOf(join(repo, "gone"))).rejects.toThrow("git rev-parse")
  })

  test("place takes a prepared worktree of the caller's repository and refuses its clone", async () => {
    const { repo, worktree, clone } = repositories()
    const ports = {
      workspace: false,
      session: { get: async () => ({ location: { directory: repo } }) },
      assert: async () => undefined,
      checkout: checkoutOf,
    } as unknown as CourierPorts

    expect(await place(ports, "ses_parent", worktree)).toBe(worktree)
    expect(await place(ports, "ses_parent", join(repo, "packages"))).toBe(join(repo, "packages"))
    await expect(place(ports, "ses_parent", clone)).rejects.toThrow(otherRepositoryRefusal(clone, repo, true))
  })
})
