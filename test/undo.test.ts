import { describe, expect, test } from "bun:test"
import { undoOnFailure } from "../src/platform/undo.js"

describe("undoOnFailure", () => {
  test("returns what the work returns and undoes nothing", async () => {
    const undone: string[] = []

    expect(await undoOnFailure(async () => 7, () => undone.push("undo"))).toBe(7)
    expect(undone).toEqual([])
  })

  test("undoes, then rethrows the work's own failure", async () => {
    const claims = new Set(["evt_1"])

    await expect(
      undoOnFailure(
        async () => Promise.reject(new Error("inbox closed")),
        () => claims.delete("evt_1"),
      ),
    ).rejects.toThrow("inbox closed")
    expect(claims.size).toBe(0)
  })

  test("waits for an asynchronous undo before it rethrows", async () => {
    const undone: string[] = []

    await expect(
      undoOnFailure(
        async () => Promise.reject(new Error("work")),
        async () => {
          await Promise.resolve()
          undone.push("undo")
        },
      ),
    ).rejects.toThrow("work")
    expect(undone).toEqual(["undo"])
  })

  test("rethrows the work's failure, not the undo's", async () => {
    await expect(
      undoOnFailure(
        async () => Promise.reject(new Error("work")),
        async () => Promise.reject(new Error("undo")),
      ),
    ).rejects.toThrow("work")
    await expect(
      undoOnFailure(
        async () => Promise.reject(new Error("work")),
        () => {
          throw new Error("undo")
        },
      ),
    ).rejects.toThrow("work")
  })
})
