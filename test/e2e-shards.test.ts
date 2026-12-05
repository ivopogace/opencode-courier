import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")

const plan = (env: Record<string, string>) => {
  const run = Bun.spawnSync(["bash", "e2e/run.sh"], { cwd: root, env: { ...process.env, E2E_PLAN: "1", ...env } })
  return { code: run.exitCode, groups: run.stdout.toString().split("\n").filter(Boolean), error: run.stderr.toString() }
}

const all = plan({}).groups

describe("e2e/run.sh shards", () => {
  test("every run_<name> function in e2e/run.sh is in SUITE, or a group would silently never run", () => {
    const script = readFileSync(resolve(root, "e2e/run.sh"), "utf8")
    const functions = [...script.matchAll(/^run_(\w+)\(\) \{/gm)].map((match) => match[1]!.replaceAll("_", "-"))
    expect(functions.toSorted()).toEqual([...all, "epilogue"].toSorted())
  })

  test("a run without a shard goes through every group, plugin-add last", () => {
    expect(all.length).toBeGreaterThan(10)
    expect(new Set(all).size).toBe(all.length)
    expect(all.at(-1)).toBe("plugin-add")
  })

  for (const n of [1, 2, 3, 4, 5, 8]) {
    test(`${n} shard(s) partition the groups, keep their order and keep the restarts together`, () => {
      const shards = Array.from({ length: n }, (_, index) => plan({ E2E_SHARD: `${index + 1}/${n}` }).groups)
      expect(shards.flat().toSorted()).toEqual(all.toSorted())
      for (const shard of shards) expect(shard).toEqual(all.filter((group) => shard.includes(group)))
      const restarts = shards.filter((shard) => shard.includes("restart-question") || shard.includes("roster"))
      expect(restarts).toHaveLength(1)
      expect(restarts[0]).toContain("restart-question")
      expect(restarts[0]).toContain("roster")
      for (const shard of shards) {
        if (shard.includes("plugin-add")) expect(shard.at(-1)).toBe("plugin-add")
      }
    })
  }

  test("four shards weigh about the same, but for the one that holds a group longer than a fair share", () => {
    const script = readFileSync(resolve(root, "e2e/run.sh"), "utf8")
    const weights = new Map(
      [...script.match(/^SUITE="([^"]+)"/m)![1]!.matchAll(/(\S+):(\d+)/g)].map((match) => [match[1]!, Number(match[2])] as const),
    )
    const loads = [1, 2, 3, 4].map((k) => plan({ E2E_SHARD: `${k}/4` }).groups.reduce((sum, group) => sum + weights.get(group)!, 0))
    const fair = loads.reduce((sum, load) => sum + load, 0) / loads.length
    const long = Math.max(...weights.values()) > fair
    const even = long ? loads.toSorted((a, b) => a - b).slice(0, -1) : loads
    expect(Math.max(...even) - Math.min(...even)).toBeLessThanOrEqual(Math.max(...even) * 0.15)
    if (long) expect(Math.max(...loads)).toBe(Math.max(...weights.values()))
  })

  test("E2E_GROUPS picks groups, in the order of a full run, and refuses an unknown one", () => {
    expect(plan({ E2E_GROUPS: "skill,depth" }).groups).toEqual(["depth", "skill"])
    expect(plan({ E2E_GROUPS: "skill depth" }).groups).toEqual(["depth", "skill"])
    expect(plan({ E2E_GROUPS: "skill, depth" }).groups).toEqual(["depth", "skill"])
    const unknown = plan({ E2E_GROUPS: "nope" })
    expect(unknown.code).toBe(2)
    expect(unknown.error).toContain("unknown group nope")
  })

  test("E2E_SHARD must be k/n", () => {
    for (const shard of ["0/4", "5/4", "1", "a/b", "1/0"]) expect(plan({ E2E_SHARD: shard }).code).toBe(2)
  })

  test("the CI matrix names every shard of E2E_SHARD's count", () => {
    const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
    const matrix = ci.match(/shard: \[([\d, ]+)\]/)![1]!.split(",").map((value) => Number(value.trim()))
    const count = Number(ci.match(/E2E_SHARD: \$\{\{ matrix\.shard \}\}\/(\d+)/)![1])
    expect(matrix).toEqual(Array.from({ length: count }, (_, index) => index + 1))
    expect(ci).toContain(`shard \${{ matrix.shard }} of ${count}`)
  })
})
