import { describe, expect, test } from "bun:test"
import { createPresence, refusedUnattended, stopWatching, terminalSeen, UNATTENDED_MS, watchUnattended } from "../src/person/presence.js"
import { fakeClock } from "./fixtures/clock.js"

function setUp() {
  const time = fakeClock()
  const presence = createPresence(time.clock, new Map())
  const refused: string[] = []
  const watch = (id = "per_1", top = "ses_top") =>
    watchUnattended(presence, time.now, { id, top, since: time.now() }, () => void refused.push(`${id} at ${time.now() - 1_000_000}`))
  return { ...time, presence, refused, watch }
}

describe("an ask nobody answers", () => {
  test("is refused ten minutes after it was asked when no terminal was seen on its tree", () => {
    const { presence, refused, watch, advance } = setUp()
    expect(UNATTENDED_MS).toBe(600_000)
    watch()

    advance(UNATTENDED_MS - 1)
    expect(refused).toEqual([])
    advance(1)

    expect(refused).toEqual(["per_1 at 600000"])
    expect(presence.watches.size).toBe(0)
    advance(10 * UNATTENDED_MS)
    expect(refused).toHaveLength(1)
  })

  test("a terminal seen before it was asked gives it no more than the ten minutes from when it was asked", () => {
    const { presence, refused, watch, advance, now } = setUp()
    terminalSeen(presence, "ses_top", now() - 5_000)
    watch()

    advance(UNATTENDED_MS)

    expect(refused).toEqual(["per_1 at 600000"])
  })

  test("a terminal seen while it waits moves the refusal to ten minutes after that", () => {
    const { presence, refused, watch, advance, now } = setUp()
    watch()

    advance(45_000)
    terminalSeen(presence, "ses_top", now())
    advance(UNATTENDED_MS - 1)
    expect(refused).toEqual([])
    advance(1)

    expect(refused).toEqual(["per_1 at 645000"])
  })

  test("waits for as long as a terminal is seen every 15 seconds, then ten minutes past the last time", () => {
    const { presence, refused, watch, advance, now, waiting } = setUp()
    watch()

    for (let seen = 0; seen < 240; seen++) {
      advance(15_000)
      terminalSeen(presence, "ses_top", now())
    }
    expect(refused).toEqual([])
    expect(waiting()).toBe(1)

    advance(UNATTENDED_MS - 1)
    expect(refused).toEqual([])
    advance(1)
    expect(refused).toEqual([`per_1 at ${240 * 15_000 + UNATTENDED_MS}`])
  })

  test("a terminal on another tree does not count", () => {
    const { presence, refused, watch, advance, now } = setUp()
    watch()

    advance(300_000)
    terminalSeen(presence, "ses_other", now())
    advance(300_000)

    expect(refused).toEqual(["per_1 at 600000"])
  })

  test("a sighting never moves back in time", () => {
    const { presence } = setUp()

    terminalSeen(presence, "ses_top", 2_000)
    terminalSeen(presence, "ses_top", 1_000)

    expect(presence.seen.get("ses_top")).toBe(2_000)
  })

  test("stopping the watch cancels it, by the function it returned or by its id", () => {
    const { presence, refused, watch, advance, waiting } = setUp()
    const stop = watch()
    watch("per_2")
    expect(waiting()).toBe(2)

    stop()
    stopWatching(presence, "per_2")
    stopWatching(presence, "per_unknown")

    expect(waiting()).toBe(0)
    expect(presence.watches.size).toBe(0)
    advance(10 * UNATTENDED_MS)
    expect(refused).toEqual([])
  })

  test("watching the same ask twice keeps one watch, from the first time it was watched", () => {
    const { presence, refused, watch, advance, waiting } = setUp()
    const first = watch()
    advance(20_000)

    expect(watch()).toBe(first)

    expect(waiting()).toBe(1)
    expect(presence.watches.size).toBe(1)
    advance(UNATTENDED_MS - 20_000)
    expect(refused).toEqual(["per_1 at 600000"])
  })

  test("each ask is watched on its own, and an ask refused can be watched again", () => {
    const { refused, watch, advance } = setUp()
    watch("per_1")
    advance(10_000)
    watch("per_2", "ses_elsewhere")

    advance(UNATTENDED_MS - 10_000)
    expect(refused).toEqual(["per_1 at 600000"])
    watch("per_1")
    advance(10_000)
    expect(refused).toEqual(["per_1 at 600000", "per_2 at 610000"])
    advance(UNATTENDED_MS - 10_000)
    expect(refused).toEqual(["per_1 at 600000", "per_2 at 610000", "per_1 at 1200000"])
  })

  test("an ask stopped from inside its own refusal leaves nothing behind", () => {
    const time = fakeClock()
    const presence = createPresence(time.clock, new Map())
    let refusals = 0
    watchUnattended(presence, time.now, { id: "per_1", top: "ses_top", since: time.now() }, () => {
      refusals++
      stopWatching(presence, "per_1")
    })

    time.advance(UNATTENDED_MS)

    expect(refusals).toBe(1)
    expect(presence.watches.size).toBe(0)
    expect(time.waiting()).toBe(0)
  })
})

describe("what courier refused itself", () => {
  test("is noted once per ask", () => {
    const { presence } = setUp()

    expect(refusedUnattended(presence, "per_1")).toBe(true)
    expect(refusedUnattended(presence, "per_1")).toBe(false)

    expect(presence.refused).toEqual(new Set(["per_1"]))
  })
})

describe("the presence of a plugin copy", () => {
  test("shares what terminals were seen with every copy in the process, and keeps its watches to itself", () => {
    const registry = { seen: new Map<string, number>() }
    const one = createPresence(fakeClock().clock, registry.seen)
    const other = createPresence(fakeClock().clock, registry.seen)

    terminalSeen(one, "ses_top", 5)

    expect(other.seen.get("ses_top")).toBe(5)
    expect(other.watches).not.toBe(one.watches)
    expect(createPresence().seen).toBe(createPresence().seen)
    expect(createPresence().seen).not.toBe(registry.seen)
  })

  test("the real clock runs the refusal after the wait, and not once cancelled", async () => {
    const presence = createPresence(undefined, new Map())
    let ran = 0
    const cancel = presence.clock.after(5, () => ran++)
    presence.clock.after(5, () => ran++)
    cancel()

    await Bun.sleep(30)

    expect(ran).toBe(1)
  })
})
