import { afterEach, describe, expect, test } from "bun:test"
import { envelope } from "../src/kernel/protocol.js"
import { isMirrored, permissionFields, WITHDRAWN } from "../src/person/mirror.js"
import { stopRelay } from "../src/person/question/runtime.js"
import { formNotice, formSettledNotice, permissionNotice, permissionSettledNotice as settledNotice, REJECTED, UNATTENDED } from "../src/person/text.js"
import { terminalSeen, UNATTENDED_MS } from "../src/person/presence.js"
import { relayPending, reportAsked, reportReplied } from "../src/person/events.js"
import { formsShown, reportForm, reportFormSettled } from "../src/person/form.js"
import { childStore } from "../src/tree/store.js"
import { fakeClock } from "./fixtures/clock.js"
import { asked, child, fakePorts, fresh, replied, request, settled, shown, webForm } from "./fixtures/events.js"
import { topForms, type FormHost } from "./fixtures/forms.js"
import { resetHub } from "./fixtures/reset.js"

describe("reportAsked", () => {
  test("tells the parent what the child asks the person for, without waking it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    const told = await reportAsked(ports, state, asked())

    expect(told).toEqual(["ses_parent"])
    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        text: envelope("ses_child", permissionNotice("Fix the bug", request), { asks: "permission", request: "per_1" }),
        description: "Fix the bug asks for permission",
        metadata: { source: "courier", from: "ses_child", asks: "permission", requestID: "per_1", resume: false },
        delivery: "steer",
        resume: false,
      },
    ])
    expect(state.waiting).toEqual(new Set(["per_1"]))
  })

  test("releases its claims when the notice cannot be sent, so the relay of waiting requests tells the top (#748)", async () => {
    const { ports, sent } = fakePorts([], [request])
    await childStore(ports.storage).record(child())
    const state = fresh()
    const synthetic = ports.session.synthetic
    ;(ports.session as any).synthetic = async () => Promise.reject(new Error("inbox closed"))

    await expect(reportAsked(ports, state, asked())).rejects.toThrow("inbox closed")
    expect(state.waiting.size).toBe(0)
    expect(state.seen.has("evt_a")).toBe(false)
    ;(ports.session as any).synthetic = synthetic

    await relayPending(ports, state)
    expect(sent.map((notice: any) => notice.metadata.requestID)).toEqual(["per_1"])
    expect(state.waiting).toEqual(new Set(["per_1"]))
    await reportReplied(ports, state, replied())
    expect(sent[1].description).toBe("Fix the bug no longer asks for permission")
  })

  test("names a child without a title by its id", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record({ ...child(), title: "" })
    const state = fresh()

    await reportAsked(ports, state, asked())
    await reportReplied(ports, state, replied())

    expect(sent.map((notice: any) => notice.description)).toEqual(["ses_child asks for permission", "ses_child no longer asks for permission"])
  })

  test("tells the session at the top, where the person is, about a request of a child's child", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_root"), sessionID: "ses_parent", title: "Lead" })

    expect(await reportAsked(ports, fresh(), asked())).toEqual(["ses_root"])

    expect(sent[0].sessionID).toBe("ses_root")
    expect(sent[0].text).toBe(
      envelope("ses_child", permissionNotice("Fix the bug", request, "ses_parent"), { asks: "permission", request: "per_1" }),
    )
    expect(sent[0].text).toContain('This session, "Fix the bug", which ses_parent started with courier_spawn, a session started from yours,')
  })

  test("a roster entry with native: true, as 1.1.0 wrote it, is asked for like any child: the top is told the person answers it, whatever is above it", async () => {
    const cases = [
      [{ ...child(), native: true as const }],
      [{ ...child(), native: true as const }, { ...child("ses_root"), sessionID: "ses_parent", title: "Lead", native: true as const }],
      [{ ...child(), native: true as const }, { ...child("ses_root"), sessionID: "ses_parent", title: "Lead", isolated: true }],
      [{ ...child(), isolated: true }],
    ]
    for (const entries of cases) {
      const { ports, sent } = fakePorts()
      for (const entry of entries) await childStore(ports.storage).record(entry)
      const top = entries.length > 1 ? "ses_root" : "ses_parent"

      expect(await reportAsked(ports, fresh(), asked())).toEqual([top])

      expect(sent[0].text).toBe(
        envelope("ses_child", permissionNotice("Fix the bug", request, entries.length > 1 ? "ses_parent" : undefined), { asks: "permission", request: "per_1" }),
      )
      expect(sent[0].text).toContain("The person answers it themselves: the request opens by itself in their terminal, and OpenCode shows it to them as a form in your session")
      expect(sent[0].metadata).toEqual({ source: "courier", from: "ses_child", asks: "permission", requestID: "per_1", resume: false })
    }
  })

  test("does not tell anyone about a request answered while its roster was looked up", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    const telling = reportAsked(ports, state, asked())
    await reportReplied(ports, state, replied())
    await telling

    expect(sent).toEqual([])
    expect(state.waiting.size).toBe(0)
  })

  test("ignores a request of a session that courier_spawn did not start, and a repeated event", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    expect(await reportAsked(ports, state, asked("evt_a", { ...request, sessionID: "ses_other" }))).toEqual([])
    expect(state.waiting.size).toBe(0)
    await Promise.all([reportAsked(ports, state, asked("evt_b")), reportAsked(ports, state, asked("evt_b"))])
    expect(sent).toHaveLength(1)
  })
})

describe("reportReplied", () => {
  test("tells the parent that a request it was told about was answered without it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    await reportAsked(ports, state, asked())

    expect(await reportReplied(ports, state, replied())).toEqual(["ses_parent"])

    expect(sent[1]).toEqual({
      sessionID: "ses_parent",
      text: envelope("ses_child", settledNotice("Fix the bug", "per_1", "once"), { answered: "once", request: "per_1" }),
      description: "Fix the bug no longer asks for permission",
      metadata: { source: "courier", from: "ses_child", answered: "once", requestID: "per_1", resume: false },
      delivery: "steer",
      resume: false,
    })
    expect(state.waiting.size).toBe(0)
  })

  test("sends the asked notice and the settled one without a wake, each marked so that no missed wake is watched for it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    await reportAsked(ports, state, asked())
    await reportReplied(ports, state, replied())

    expect(sent.map((notice: any) => [notice.delivery, notice.resume, notice.metadata.resume])).toEqual([
      ["steer", false, false],
      ["steer", false, false],
    ])
  })

  test("says nothing about a request the parent was not told about or has answered itself", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())

    expect(await reportReplied(ports, fresh(), replied())).toEqual([])
    expect(sent).toEqual([])
  })
})

describe("a request nobody answers", () => {
  async function waiting(pending = [{ ...request }]) {
    const time = fakeClock()
    const fake = fakePorts([], pending)
    fake.time.now = time.now
    await childStore(fake.ports.storage).record(child())
    const state = fresh(time.clock)
    const flush = async () => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    }
    return { ...fake, state, clock: time, flush }
  }

  test("is refused after ten minutes with no terminal seen on its tree, where it is pending, and the top is told so without a wake", async () => {
    const { ports, state, sent, replies, clock, flush } = await waiting()
    await reportAsked(ports, state, asked())

    clock.advance(UNATTENDED_MS - 1)
    await flush()
    expect(replies).toEqual([])
    clock.advance(1)
    await flush()

    expect(replies).toEqual([{ sessionID: "ses_child", requestID: "per_1", decision: "reject", message: UNATTENDED }])
    expect(state.presence.refused).toEqual(new Set(["per_1"]))
    expect(await reportReplied(ports, state, replied("evt_r", "reject"))).toEqual(["ses_parent"])
    expect(sent[1]).toEqual({
      sessionID: "ses_parent",
      text: envelope("ses_child", settledNotice("Fix the bug", "per_1", "unattended"), { answered: "reject", request: "per_1", unattended: "true" }),
      description: "Fix the bug no longer asks for permission",
      metadata: { source: "courier", from: "ses_child", answered: "reject", requestID: "per_1", unattended: true, resume: false },
      delivery: "steer",
      resume: false,
    })
    expect(sent[1].text).toStartWith('<courier from="ses_child" answered="reject" request="per_1" unattended="true">')
    expect(sent[1].text).toContain("was refused by courier: nobody answered it in ten minutes, and no terminal had a session of this tree open")
    expect(state.presence.refused.size).toBe(0)
    expect(state.presence.watches.size).toBe(0)
    expect(state.waiting.size).toBe(0)
  })

  test("waits as long as a terminal is seen on its tree, and is refused ten minutes after the last time one was", async () => {
    const { ports, state, replies, clock, flush } = await waiting()
    await reportAsked(ports, state, asked())

    for (let seen = 0; seen < 40; seen++) {
      clock.advance(15_000)
      terminalSeen(state.presence, "ses_parent", clock.now())
      await flush()
    }
    expect(replies).toEqual([])
    expect(state.presence.watches.size).toBe(1)

    clock.advance(UNATTENDED_MS - 1)
    await flush()
    expect(replies).toEqual([])
    clock.advance(1)
    await flush()
    expect(replies.map((reply: any) => reply.message)).toEqual([UNATTENDED])
  })

  test("a terminal on another tree does not keep it waiting, and one on the top keeps a request of a child's child", async () => {
    const { ports, state, replies, clock, flush } = await waiting()
    await childStore(ports.storage).record({ ...child("ses_root"), sessionID: "ses_parent", title: "Lead" })
    await reportAsked(ports, state, asked())

    clock.advance(UNATTENDED_MS - 10_000)
    terminalSeen(state.presence, "ses_parent", clock.now())
    terminalSeen(state.presence, "ses_elsewhere", clock.now())
    clock.advance(10_000)
    await flush()
    expect(replies).toHaveLength(1)

    const again = await waiting()
    await childStore(again.ports.storage).record({ ...child("ses_root"), sessionID: "ses_parent", title: "Lead" })
    await reportAsked(again.ports, again.state, asked())
    again.clock.advance(UNATTENDED_MS - 10_000)
    terminalSeen(again.state.presence, "ses_root", again.clock.now())
    again.clock.advance(UNATTENDED_MS - 1)
    await again.flush()
    expect(again.replies).toEqual([])
  })

  test("answered before the ten minutes are up, it is never refused, and its settled note says who answered", async () => {
    const { ports, state, sent, replies, clock, flush } = await waiting()
    await reportAsked(ports, state, asked())
    expect(clock.waiting()).toBe(1)

    clock.advance(30_000)
    await reportReplied(ports, state, replied())
    expect(clock.waiting()).toBe(0)
    expect(state.presence.watches.size).toBe(0)
    clock.advance(10 * UNATTENDED_MS)
    await flush()

    expect(replies).toEqual([])
    expect(sent[1].text).toBe(envelope("ses_child", settledNotice("Fix the bug", "per_1", "once"), { answered: "once", request: "per_1" }))
    expect(sent[1].metadata).not.toHaveProperty("unattended")
  })

  test("a relay of the requests that already wait adds no second watch, and starts one for a request this copy was not watching", async () => {
    const { ports, state, sent, replies, clock, flush } = await waiting()
    await reportAsked(ports, state, asked())
    clock.advance(20_000)

    await relayPending(ports, state)
    await relayPending(ports, state)
    expect(clock.waiting()).toBe(1)
    expect(sent).toHaveLength(1)
    clock.advance(UNATTENDED_MS - 20_000)
    await flush()
    expect(replies).toHaveLength(1)

    const other = await waiting()
    other.state.waiting.add("per_1")
    await relayPending(other.ports, other.state)
    expect(other.sent).toEqual([])
    expect(other.clock.waiting()).toBe(1)
    other.clock.advance(UNATTENDED_MS)
    await other.flush()
    expect(other.replies).toHaveLength(1)
  })

  test("a request that no longer waits when the ten minutes are up is left alone", async () => {
    const { ports, state, replies, clock, flush, logged } = await waiting([])
    await reportAsked(ports, state, asked())

    clock.advance(UNATTENDED_MS)
    await flush()

    expect(replies).toEqual([])
    expect(logged).toEqual([])
    expect(state.presence.refused.size).toBe(0)
    expect(state.presence.watches.size).toBe(0)
  })

  test("a refusal that fails is logged, and a later answer is not taken for courier's refusal", async () => {
    const { ports, state, sent, clock, flush, logged } = await waiting()
    const domain = [...ports.permissions()][0]!
    ;(domain as any).reply = async () => {
      throw new Error("database is locked")
    }
    ;(ports as any).permissions = () => [domain]
    await reportAsked(ports, state, asked())

    clock.advance(UNATTENDED_MS)
    await flush()

    expect(logged).toEqual(["courier watch: could not refuse per_1, which nobody answered: Error: database is locked"])
    expect(state.presence.refused.size).toBe(0)
    await reportReplied(ports, state, replied())
    expect(sent[1].text).toStartWith('<courier from="ses_child" answered="once" request="per_1">')
  })

  test("a request of a session courier_spawn did not start is not watched", async () => {
    const { ports, state, clock } = await waiting()

    await reportAsked(ports, state, asked("evt_a", { ...request, sessionID: "ses_other" }))

    expect(clock.waiting()).toBe(0)
  })
})

describe("reportForm", () => {
  test("tells the parent which form its child shows and that only the person can answer it, waking it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    expect(await reportForm(ports, state, shown())).toEqual(["ses_parent"])

    expect(sent).toEqual([
      {
        sessionID: "ses_parent",
        text: envelope("ses_child", formNotice("Fix the bug", webForm), { asks: "form", form: "frm_1", kind: "websearch.provider" }),
        description: "Fix the bug shows a form",
        metadata: { source: "courier", from: "ses_child", asks: "form", formID: "frm_1", kind: "websearch.provider" },
        delivery: "steer",
      },
    ])
    const text = sent[0].text as string
    expect(text).toContain('shows a form, "Web Search", and waits until it is answered.')
    expect(text).toContain("- Allow OpenCode to search the web for up-to-date information?\n  - Allow search via Courier Search\n  - Choose another provider\n  - Disable web search")
    expect(text).toContain('fails with "Web search cancelled"')
    expect(text).toContain("once it is made, in any session, no session is asked again")
    expect(text).toContain("only the person you are working with can, in session ses_child itself")
    expect([...state.forms.told.keys()]).toEqual(["frm_1"])
  })

  test("names a child without a title by its id on both form lines", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record({ ...child(), title: "" })
    const state = fresh()

    await reportForm(ports, state, shown())
    await reportFormSettled(ports, state, settled())

    expect(sent.map((notice: any) => notice.description)).toEqual(["ses_child shows a form", "ses_child no longer shows a form"])
  })

  test("sends the person to the session that shows the form, for a roster entry with native: true, as 1.1.0 wrote it, too", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record({ ...child(), native: true })

    await reportForm(ports, fresh(), shown())
    expect(sent[0].text).toBe(envelope("ses_child", formNotice("Fix the bug", webForm), { asks: "form", form: "frm_1", kind: "websearch.provider" }))
    expect(sent[0].text).toContain("only the person you are working with can, in session ses_child itself.")
    expect(sent[0].text).toContain("Tell them that session shows this form")
  })

  test("tells about another kind of form without the web search note, and shows each kind of field", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const many = Array.from({ length: 22 }, (_, index) => ({ value: `v${index}`, label: `Option ${index}` }))
    const form = {
      id: "frm_2",
      sessionID: "ses_child",
      title: "Sign in",
      fields: [
        { key: "name", type: "string" },
        { key: "count", type: "integer", title: "How many?" },
        { key: "link", type: "external", url: "https://example.com/login" },
        { key: "pick", type: "multiselect", description: "Pick some", options: many },
      ],
    }

    await reportForm(ports, fresh(), shown("evt_f", form))

    expect(sent[0].metadata).toEqual({ source: "courier", from: "ses_child", asks: "form", formID: "frm_2" })
    const text = sent[0].text as string
    expect(text).toStartWith('<courier from="ses_child" asks="form" form="frm_2">')
    expect(text).toContain("- name (string)\n- How many? (integer)\n- link, opens https://example.com/login\n- Pick some\n  - Option 0")
    expect(text).toContain("  - Option 19\n  - and 2 more")
    expect(text).not.toContain("Web search cancelled")
  })

  test("names a field by its title and description, leaves hidden fields out and says when there are more", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const extra = Array.from({ length: 21 }, (_, index) => ({ key: `f${index}`, type: "boolean" }))
    const form = {
      ...webForm,
      metadata: {},
      fields: [
        { key: "secret", type: "string", title: "Secret", hidden: true },
        { key: "provider", type: "string", title: "Provider", description: "Pick one.", when: [{ key: "choice", op: "eq", value: "choose" }] },
        ...extra,
      ],
    }

    await reportForm(ports, fresh(), shown("evt_f", form))

    const text = sent[0].text as string
    expect(text).not.toContain("Secret")
    expect(text).toContain("- Provider: Pick one. (string) (only for some earlier answers)\n- f0 (boolean)")
    expect(text).toContain("- f18 (boolean)\n- and 2 more fields")
  })

  test("leaves a kind that cannot go in the envelope out of it", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())

    await reportForm(ports, fresh(), shown("evt_f", { ...webForm, metadata: { kind: 'x" y' } }))

    expect(sent[0].text).toStartWith('<courier from="ses_child" asks="form" form="frm_1">')
  })

  test("tells the session at the top about a form of a child's child", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child("ses_root"), sessionID: "ses_parent", title: "Lead" })

    expect(await reportForm(ports, fresh(), shown())).toEqual(["ses_root"])
    expect(sent[0].text).toContain("which ses_parent started with courier_spawn, a session started from yours,")
  })

  test("leaves a question's form to the question relay", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const question = { ...webForm, title: "Questions", metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } } }

    expect(await reportForm(ports, fresh(), shown("evt_f", question))).toEqual([])
    expect(sent).toEqual([])
  })

  test("ignores a form of a session courier_spawn did not start, and tells each form once", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    expect(await reportForm(ports, state, shown("evt_o", { ...webForm, sessionID: "ses_other" }))).toEqual([])
    expect(state.forms.told.size).toBe(0)
    await Promise.all([reportForm(ports, state, shown("evt_f")), reportForm(ports, state, shown("evt_f"))])
    await reportForm(ports, state, shown("evt_g"))
    expect(sent).toHaveLength(1)
  })

  test("does not tell anyone about a form settled while its roster was looked up", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    const telling = reportForm(ports, state, shown())
    await reportFormSettled(ports, state, settled())
    await telling

    expect(sent).toEqual([])
    expect(state.forms.told.size).toBe(0)
  })
})

describe("reportFormSettled", () => {
  test("tells the parent that a form it was told about was answered, or withdrawn", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    await reportForm(ports, state, shown())
    await reportForm(ports, state, shown("evt_g", { ...webForm, id: "frm_2" }))

    expect(await reportFormSettled(ports, state, settled())).toEqual(["ses_parent"])
    expect(await reportFormSettled(ports, state, settled("evt_t", "form.cancelled", "frm_2"))).toEqual(["ses_parent"])

    expect(sent[2]).toEqual({
      sessionID: "ses_parent",
      text: envelope("ses_child", formSettledNotice("Fix the bug", "frm_1", "answered"), { settled: "answered", form: "frm_1" }),
      description: "Fix the bug no longer shows a form",
      metadata: { source: "courier", from: "ses_child", settled: "answered", formID: "frm_1" },
      delivery: "steer",
    })
    expect(sent[2].text).toContain("has been answered, so it no longer waits")
    expect(sent[3].text).toStartWith('<courier from="ses_child" settled="cancelled" form="frm_2">')
    expect(sent[3].text).toContain("has been withdrawn unanswered")
    expect(state.forms.told.size).toBe(0)
  })

  test("says nothing about a form no one was told about, or about one event twice", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()

    expect(await reportFormSettled(ports, state, settled())).toEqual([])
    await reportForm(ports, state, shown("evt_f", { ...webForm, id: "frm_2" }))
    await Promise.all([
      reportFormSettled(ports, state, settled("evt_t", "form.cancelled", "frm_2")),
      reportFormSettled(ports, state, settled("evt_t", "form.cancelled", "frm_2")),
    ])
    expect(sent).toHaveLength(2)
  })

  test("waits for the notice that the form is shown, which another instance may still be sending", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    let deliver: () => void = () => undefined
    ;(ports.session as any).synthetic = (input: any) =>
      input.metadata.asks
        ? new Promise((resolve) => (deliver = () => resolve(sent.push(input))))
        : Promise.resolve(sent.push(input))

    const telling = reportForm(ports, state, shown())
    while (!state.forms.told.size) await Bun.sleep(1)
    const settling = reportFormSettled(ports, state, settled())
    await Bun.sleep(5)
    expect(sent).toEqual([])
    deliver()
    await Promise.all([telling, settling])

    expect(sent.map((notice: any) => notice.metadata.asks ?? notice.metadata.settled)).toEqual(["form", "answered"])
  })

  test("says nothing of the settling when the notice that the form is shown did not go out", async () => {
    const { ports, sent } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    state.forms.told.set("frm_1", Promise.reject(new Error("parent is gone")))

    expect(await reportFormSettled(ports, state, settled())).toEqual([])
    expect(sent).toEqual([])
  })

  test("says nothing when the session is no longer on a roster", async () => {
    const { ports, sent } = fakePorts()
    const state = fresh()
    state.forms.told.set("frm_1", Promise.resolve())

    expect(await reportFormSettled(ports, state, settled())).toEqual([])
    expect(sent).toEqual([])
  })
})

describe("formsShown", () => {
  test("lists the forms a session shows from their creation to their settling, not a question's or one settled before it was seen", async () => {
    const { ports } = fakePorts()
    await childStore(ports.storage).record(child())
    const state = fresh()
    const question = { ...webForm, id: "frm_q", title: "Questions", metadata: { kind: "question" } }

    await reportForm(ports, state, shown("evt_f"))
    await reportForm(ports, state, shown("evt_g", { ...webForm, id: "frm_2", title: "Choose a web search provider" }))
    await reportForm(ports, state, shown("evt_q", question))
    await reportForm(ports, state, shown("evt_o", { ...webForm, id: "frm_o", sessionID: "ses_other" }))
    expect(formsShown(state.shown, "ses_child")).toEqual([
      { id: "frm_1", title: "Web Search" },
      { id: "frm_2", title: "Choose a web search provider" },
    ])
    expect(formsShown(state.shown, "ses_other")).toEqual([{ id: "frm_o", title: "Web Search" }])

    await reportFormSettled(ports, state, settled("evt_s"))
    await reportFormSettled(ports, state, { ...settled("evt_t", "form.cancelled", "frm_o"), data: { id: "frm_o", sessionID: "ses_other" } })
    expect(formsShown(state.shown, "ses_child")).toEqual([{ id: "frm_2", title: "Choose a web search provider" }])
    expect(formsShown(state.shown, "ses_other")).toEqual([])

    await reportFormSettled(ports, state, settled("evt_u", "form.cancelled", "frm_3"))
    await reportForm(ports, state, shown("evt_h", { ...webForm, id: "frm_3" }))
    expect(formsShown(state.shown, "ses_child")).toHaveLength(1)
  })
})

describe("relayPending", () => {
  test("relays the requests spawned sessions already wait on, once, alongside the events", async () => {
    const other = { ...request, id: "per_2", sessionID: "ses_other" }
    const { ports, sent } = fakePorts([], [request, other])
    await childStore(ports.storage).record(child())
    const state = fresh()

    await Promise.all([relayPending(ports, state), reportAsked(ports, state, asked())])
    await relayPending(ports, state)

    expect(sent.map((notice: any) => notice.metadata.requestID)).toEqual(["per_1"])
  })
})

describe("relayPending, across locations", () => {
  test("relays the requests pending in every loaded location, each once", async () => {
    const isolated = { ...request, id: "per_2" }
    const { ports, sent } = fakePorts([], [request])
    const here = [...ports.permissions()][0]!
    const worktree = { list: async ({ sessionID }: { sessionID: string }) => [isolated, request].filter((item) => item.sessionID === sessionID) }
    ;(ports as any).permissions = () => [here, worktree]
    await childStore(ports.storage).record(child())

    await relayPending(ports, fresh())

    expect(sent.map((notice: any) => notice.metadata.requestID).sort()).toEqual(["per_1", "per_2"])
  })
})

describe("relayPending, concurrency", () => {
  test("a notice slow to go out does not hold up the others", async () => {
    const second = { ...request, id: "per_2", sessionID: "ses_child2" }
    const { ports, sent } = fakePorts([], [request, second])
    await childStore(ports.storage).record(child())
    await childStore(ports.storage).record({ ...child(), sessionID: "ses_child2" })
    let secondSent: () => void = () => undefined
    const told = new Promise<void>((resolve) => (secondSent = resolve))
    ;(ports.session as any).synthetic = async (input: any) => {
      if (input.metadata.requestID === "per_1") await Promise.race([told, new Promise((resolve) => setTimeout(resolve, 200))])
      sent.push(input)
      if (input.metadata.requestID === "per_2") secondSent()
      return { id: "msg_1" }
    }

    await relayPending(ports, fresh())

    expect(sent.map((notice: any) => notice.metadata.requestID)).toEqual(["per_2", "per_1"])
  })
})

describe("a request shown as a form in the top session", () => {
  afterEach(async () => {
    await stopRelay()
    resetHub()
  })

  const mirror = (host: FormHost, top = "ses_parent") => host.waitingIn(top)[0]!
  const answer = (host: FormHost, decision: string, top = "ses_parent") => host.form.reply({ sessionID: top, formID: mirror(host, top).id, answer: { decision } })

  test("every request courier relays becomes one form there, named after the child and marked as courier's, and that form is not relayed as a child's", async () => {
    const { handle, host, sent, flush, state } = await topForms()

    await handle(asked())
    await handle(asked("evt_again"))
    await flush()

    expect(host.waitingIn("ses_parent")).toEqual([
      {
        id: "frm_1",
        sessionID: "ses_parent",
        title: "courier · Fix the bug asks permission",
        metadata: { kind: "question", source: "courier", asks: "permission", from: "ses_child", requestID: "per_1" },
        fields: permissionFields({ title: "Fix the bug", sessionID: "ses_child" }, request),
      },
    ])
    expect(isMirrored("per_1")).toBe(true)
    expect(sent.map((notice: any) => notice.description)).toEqual(["Fix the bug asks for permission"])
    expect(state.shown.size).toBe(0)
    expect(state.forms.told.size).toBe(0)
  })

  test("a request of a child's child is shown in the session at the top", async () => {
    const { handle, host, ports, flush } = await topForms()
    await childStore(ports.storage).record({ ...child("ses_root"), sessionID: "ses_parent", title: "Lead" })

    await handle(asked())
    await flush()

    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(mirror(host, "ses_root").metadata).toMatchObject({ from: "ses_child", requestID: "per_1" })
  })

  test("Allow once in the form allows the child's own request once, Reject refuses it with courier's reason, and the person's own text with theirs", async () => {
    const cases = [
      ["once", { sessionID: "ses_child", requestID: "per_1", decision: "once" }],
      ["reject", { sessionID: "ses_child", requestID: "per_1", decision: "reject", message: REJECTED }],
      ["  not on main  ", { sessionID: "ses_child", requestID: "per_1", decision: "reject", message: "not on main" }],
    ] as const
    for (const [decision, passed] of cases) {
      const { handle, host, replies, flush, logged, leave } = await topForms()
      await handle(asked())
      await flush()

      await answer(host, decision)
      await flush()

      expect(replies).toEqual([passed])
      expect(logged).toEqual([])
      leave()
      resetHub()
    }
  })

  test("the reply settles the request like any answer: the top is told once, and no form is left", async () => {
    const { handle, host, sent, flush } = await topForms()
    await handle(asked())
    await flush()
    await answer(host, "once")
    await flush()

    await handle(replied())
    await flush()

    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(isMirrored("per_1")).toBe(false)
    expect(sent.map((notice: any) => notice.description)).toEqual(["Fix the bug asks for permission", "Fix the bug no longer asks for permission"])
    expect(sent[1].text).toBe(envelope("ses_child", settledNotice("Fix the bug", "per_1", "once"), { answered: "once", request: "per_1" }))
  })

  test("a request answered elsewhere withdraws the form, with a message that says so", async () => {
    const { handle, host, flush, state } = await topForms()
    await handle(asked())
    await flush()

    await handle(replied("evt_r", "always"))
    await flush()

    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(isMirrored("per_1")).toBe(false)
    expect(state.presence.watches.size).toBe(0)
  })

  test("a dismissal of the form leaves the request waiting and watched, answers nothing, and the form is not shown again", async () => {
    const { handle, host, replies, flush, state, events, ports, clock } = await topForms()
    await handle(asked())
    await flush()

    await host.form.cancel({ sessionID: "ses_parent", formID: "frm_1" })
    await flush()
    await events.subscribed!(ports)

    expect(replies).toEqual([])
    expect(host.waitingIn("ses_parent")).toEqual([])
    expect(host.calls).toEqual(["create ses_parent", "cancel frm_1"])
    expect(isMirrored("per_1")).toBe(true)
    expect(state.presence.watches.size).toBe(1)
    expect(clock.waiting()).toBe(1)
  })

  test("a form a client cancels with a message, as opencode run does with one it cannot show, was not shown to the person: the request waits, a terminal still opens its dialog, and the next subscription shows the form again", async () => {
    const { handle, host, replies, flush, events, ports } = await topForms()
    await handle(asked())
    await flush()

    await host.form.cancel({ sessionID: "ses_parent", formID: "frm_1", message: "This non-interactive run cannot ask the user questions" })
    await flush()

    expect(replies).toEqual([])
    expect(isMirrored("per_1")).toBe(false)
    expect(host.waitingIn("ses_parent")).toEqual([])

    await events.subscribed!(ports)
    await flush()
    expect(host.waitingIn("ses_parent").map((form) => form.id)).toEqual(["frm_2"])
    expect(isMirrored("per_1")).toBe(true)
  })

  test("a cancelled form that can no longer be read counts as dismissed", async () => {
    const { handle, host, flush } = await topForms()
    await handle(asked())
    await flush()
    host.failing.get = new Error("location busy")

    await host.form.cancel({ sessionID: "ses_parent", formID: "frm_1", message: "cannot show" })
    await flush()

    expect(isMirrored("per_1")).toBe(true)
  })

  test("nobody answering the form for ten minutes with no terminal refuses the request, and the form goes with it", async () => {
    const { handle, host, replies, flush, clock } = await topForms()
    await handle(asked())
    await flush()

    clock.advance(UNATTENDED_MS - 1)
    await flush()
    expect(replies).toEqual([])
    expect(host.waitingIn("ses_parent")).toHaveLength(1)
    clock.advance(1)
    await flush()
    await handle(replied("evt_r", "reject"))
    await flush()

    expect(replies).toEqual([{ sessionID: "ses_child", requestID: "per_1", decision: "reject", message: UNATTENDED }])
    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
  })

  test("a request gone when the ten minutes are up takes its form with it", async () => {
    const pending = [{ ...request }]
    const { handle, host, replies, flush, clock } = await topForms(pending)
    await handle(asked())
    await flush()
    pending.length = 0

    clock.advance(UNATTENDED_MS)
    await flush()

    expect(replies).toEqual([])
    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
  })

  test("the end of the child's turn withdraws the form of a request that no longer waits, as a stop leaves it, and keeps one that does", async () => {
    for (const type of ["session.execution.interrupted", "session.execution.failed", "session.execution.succeeded"]) {
      const pending = [{ ...request }]
      const { handle, host, flush, state, leave } = await topForms(pending)
      await handle(asked())
      await flush()

      await handle({ id: "evt_end", type, data: { sessionID: "ses_child" } })
      await flush()
      expect(host.waitingIn("ses_parent")).toHaveLength(1)
      expect(state.presence.watches.size).toBe(1)

      pending.length = 0
      await handle({ id: "evt_other", type, data: { sessionID: "ses_other" } })
      await flush()
      expect(host.waitingIn("ses_parent")).toHaveLength(1)
      await handle({ id: "evt_end_2", type, data: { sessionID: "ses_child" } })
      await flush()

      expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
      expect(state.presence.watches.size).toBe(0)
      expect(state.waiting.size).toBe(0)
      leave()
      resetHub()
    }
  })

  test("a request list that cannot be read at the end of a turn keeps the form", async () => {
    const { handle, host, flush, ports } = await topForms()
    await handle(asked())
    await flush()
    ;(ports as any).permissions = () => [
      {
        list: async () => {
          throw new Error("location busy")
        },
      },
    ]

    await handle({ id: "evt_end", type: "session.execution.interrupted", data: { sessionID: "ses_child" } })
    await flush()

    expect(host.waitingIn("ses_parent")).toHaveLength(1)
  })

  test("deleting the child withdraws its form, and deleting the top session forgets it", async () => {
    const { handle, host, flush, state, leave } = await topForms()
    await handle(asked())
    await flush()

    await handle({ id: "evt_del", type: "session.deleted", data: { sessionID: "ses_child" } })
    await flush()

    expect(host.stateOf("frm_1")).toEqual({ status: "cancelled", message: WITHDRAWN })
    expect(state.presence.watches.size).toBe(0)
    leave()
    resetHub()

    const other = await topForms()
    await other.handle(asked())
    await other.flush()
    other.host.settleQuietly("frm_1", { status: "cancelled" })
    await other.handle({ id: "evt_del", type: "session.deleted", data: { sessionID: "ses_parent" } })
    await other.flush()
    expect(isMirrored("per_1")).toBe(false)
    expect(other.logged).toEqual([])
  })

  test("an answer in the form to a request that is gone passes nothing on and drops the form", async () => {
    const pending = [{ ...request }]
    const { handle, host, replies, flush, logged } = await topForms(pending)
    await handle(asked())
    await flush()
    pending.length = 0

    await answer(host, "once")
    await flush()

    expect(replies).toEqual([])
    expect(logged).toEqual([])
    expect(isMirrored("per_1")).toBe(false)
  })

  test("an answer that cannot be passed on is logged and the form is shown again, since the request still waits", async () => {
    const { handle, host, flush, logged, ports } = await topForms()
    await handle(asked())
    await flush()
    const domain = [...ports.permissions()][0]!
    ;(domain as any).reply = async () => {
      throw new Error("database is locked")
    }
    ;(ports as any).permissions = () => [domain]

    await answer(host, "once")
    await flush()

    expect(logged).toEqual(["courier form: could not pass on the answer to per_1 of ses_child, so its form is shown again: Error: database is locked"])
    expect(host.waitingIn("ses_parent").map((form) => form.id)).toEqual(["frm_2"])
  })

  test("a new subscription shows again a form that went away unseen, as a closing location takes it, and passes on an answer it missed", async () => {
    const lost = await topForms()
    await lost.handle(asked())
    await lost.flush()
    lost.host.lose("frm_1")

    await lost.events.subscribed!(lost.ports)
    await lost.flush()

    expect(lost.host.waitingIn("ses_parent").map((form) => form.id)).toEqual(["frm_2"])
    lost.leave()
    resetHub()

    const missed = await topForms()
    await missed.handle(asked())
    await missed.flush()
    missed.host.settleQuietly("frm_1", { status: "answered", answer: { decision: "once" } })

    await missed.events.subscribed!(missed.ports)
    await missed.flush()

    expect(missed.replies).toEqual([{ sessionID: "ses_child", requestID: "per_1", decision: "once" }])
    expect(missed.host.waitingIn("ses_parent")).toEqual([])
  })

  test("with no courier instance to show it through, the request is relayed as before, without a form", async () => {
    const { handle, host, sent, flush, leave } = await topForms()
    leave()

    await handle(asked())
    await flush()

    expect(host.calls).toEqual([])
    expect(sent).toHaveLength(1)
    expect(isMirrored("per_1")).toBe(false)
  })
})
