# Architecture

Why the code is shaped as it is. [CLAUDE.md](../../CLAUDE.md)'s Layout is the short map, and
`test/imports.test.ts` enforces the import rules.

## Modules

`src/` is split by feature: `tree/`, `person/` and `scheduling/`, each hexagonal inside
where it has domain rules (`person/` has no `domain.ts`, `scheduling/` neither `ports.ts` nor `domain.ts`). `kernel/` holds what models see of the protocol; `platform/` the hub, events and
storage helpers. Two composition roots sit on top: `index.ts` (the server plugin) and `tui.tsx`.
The third entrypoint, `rpc.ts`, composes nothing: it only re-exports the modules' RPC contracts.

- **The platform does not import features.** `index.ts` hands it the ordered tick jobs and event
  modules. There is no event bus of our own: OpenCode's event stream is one.
- **Registration lives in closures, not in new hub fields**, so the hub's shape does not change.
  The hub's `subscribe` and its scheduler's `tick` are the last-loaded copy's, and leaving clears
  neither (see Version skew).
- **The silent-turn rule is a query**, `Waits`, which `tree/` declares and `person/` and
  `scheduling/` supply. `index.ts` composes it, so `tree/` does not depend on `person/`.
- **The TUI bundle carries no server wiring** (no `index.ts`, tool, store or hub): the `tui.tsx` and
  `rpc.ts` entrypoints skip the modules' `index.ts` (see the import rules), and a module's `tui.tsx`
  shares with the server only its `rpc.ts`, its `text.ts` and the pure code those import. The TUI
  part goes through the same use cases as the tools, over the RPCs `courier` and `courier-person`.
- **Text lives next to the module that speaks it**, with one snapshot over all of it.

The import rules; `test/imports.test.ts` states them in full, with a few more (no import cycles,
the top-level files of `src/`, which files may import the TUI's packages):

- A module is imported from outside only through its `index.ts`, except by the `tui.tsx` and
  `rpc.ts` entrypoints, which reach only modules' `tui.tsx` and `rpc.ts`. A module's `tui.tsx`
  imports only the TUI's host-provided packages and its own `rpc.ts`, `text.ts` and `mascot.ts`; a
  module's `rpc.ts` only `@opencode/plugin/rpc` and `effect`.
- The only dependency between modules is `person/`'s on `tree/`. Each module may import
  `platform/**` and `kernel/**`; `platform/` imports nothing outside itself.
- What must stay pure does: `kernel/` and `tree/domain.ts` import only `kernel/**` and
  `platform/json.ts`; `skill.ts` only `kernel/**`; a module's `text.ts` those and its own module's
  `ports.ts` and `domain.ts`. `tree/mascot.ts`, `platform/bounded.ts` and `platform/undo.ts` import nothing.
- `tree/store.ts` is the only file that knows its storage keys; no file outside `tree/` imports it,
  and no other file names its key prefixes.
- `effect` is imported only by `person/question/`, the `tools.ts` and the `rpc.ts` files.
- Only `index.ts` imports more than one module's `index.ts`, and nothing imports it.

## Storage

The storage is OpenCode's KV, shared by every location, copy and server on one data directory. So a
key or a stored value never changes shape. It has no compare-and-set, so what two writers could
race on gets keys of its own, one writer each. `test/store.test.ts` pins the tree's keys.

| Key | Holds |
|---|---|
| `roster/<parentID>/<sessionID>` | A child's entry: `sessionID`, `parentID`, title, directory, `isolated` (with `source`, `project` and `base` commit), `createdAt`, `reports: "status"`, `model` (`provider/model#variant`, when not its parent's), `placed: true` (started in a `directory` its parent named; `isolated` is false). |
| `roster-by-child/<sessionID>` | `{ ancestors }`, parent first, top last. Only an index: `roster/` confirms a hit. |
| `report/<sessionID>/prompt` | `{ at }`: when a prompt last reached the session. |
| `report/<sessionID>/settled` | `{ at, by, status, resumesAt }`: when it last reported, failed or was interrupted; `resumesAt` only for a failed turn whose provider limit gave a retry time, the event's `created` plus `retryAfterMs`. |
| `report/<sessionID>/progress` | `{ at }`: when it last messaged its parent without a status. |
| `report/<sessionID>/told` | `{ at }`: when its parent was last told of a silent end. |
| `report/<sessionID>/stopped` | `{ at }`: when `courier_stop` stopped it. |
| `report/<sessionID>/nudged` | `{ at, inboxID, failed }`: when it was last reminded to report, and the reminder's inbox id, by which its delivery is not noted as a prompt when its `enqueued` was missed. One reminder while `nudged` is no earlier than `prompt`, and one more when the first one's call failed (`failed: true`). |
| `report/<sessionID>/restarted` | `{ at, inboxID }`: when courier last started it again after a restart cut its turn off, and that message's inbox id, by which its delivery is not noted as a prompt when its `enqueued` was missed. One such message while `restarted` is no earlier than `prompt`. |
| `report/<sessionID>/withheld` | `{ lines: [{ to, id, at }] }`: the line each session above it last got for text typed into it after the tree finished: the message's id and when it was sent. |
| `later/<id>` | A pending `courier_later` message. |
| `later-failed/<id>` | How many times delivering that message has failed. |
| `question/<requestID>` | A relayed question, until answered, at most 14 days (the 100 newest). |
| `typed/<sessionID>/<inboxID>` | `{ at, text }`: a `user` item typed into a spawned session, from its enqueue until its fan-up is sent or skipped, or the session is forgotten. |
| `passed/<sessionID>/<inboxID>` | `{ at, text, to, ids, delivered }`: text the fan-up passed up, its first 200 characters, the sessions it reached, the id of the message each got and when it was delivered, until a committed revert removes its message or the session is deleted. It outlives the session's roster entry. |
| `wake/<sessionID>/<inboxID>` | A courier message waiting in an inbox: `at`, `text`, `description`, `running`, `idleAt`, `rewoken`, `stalled`. |
| `scheduler/owner` | `{ server, at }`: the server whose scheduler delivers. |

Nothing reads or writes these, which a user's storage may hold: `webhook/<topic>/<sessionID>`,
`memory/<projectID>/<topSessionID>` with its `pin` and `reads/`, and `group/<parentID>/<name>/<sessionID>`
keys, a `group` field on a roster entry, and `native: true` on a roster entry or a stored question. A roster entry with `native: true` is a child like any
other; its session has its parent as OpenCode's `parentID`, so OpenCode
[lists it and reports its turn ends](plugin-api-notes.md#opencodes-subagent-tool) as it does a
subagent's.

A session owes a report while `prompt` is later than `settled`. Its parent waits on it while
`prompt` is later than `told` too. The prompt's time is the event's `created`; the report's is the
server clock as `courier_send` runs, before it delivers, so a late event cannot make a report look
older than its prompt. A note to `prompt`, `settled`, `progress` or `told` keeps the later of two
times, since both hub subscriptions note every event; `stopped`, `nudged` and `restarted` are
overwritten. A failed `courier_send`, silent-end notice or restart message undoes its own note if
the key still holds it.
`pruneExpired` reads `report/` before the roster at load, so a child spawned during the sweep is
never taken for an orphan.

A `passed/` row holds all a take-back needs once `courier_cleanup` or the roster's expiry has
forgotten the session: `to` names the sessions to tell, and the tree that must be at work is the one
under the roster's top for the session, or, without a roster entry, under the top above the highest
session in `to`. Only a committed revert that takes its message and `session.deleted` remove a row;
a compaction that passes its message leaves it. The load sweep drops the `passed/` rows of a session
the host [does not find](plugin-api-notes.md#locations), whatever the roster says, and the
`typed/` rows of a session with no roster entry.

**What a session above has read.** The inbox cannot be listed, so the fan-up reads the receiver's
transcript: a message it sent is read once the transcript holds its id, or starts at a compaction
later than its delivery. From that it derives three things, with nothing counted in storage.
A text is held back from a session where the last three `passed/` rows of the typed-in session are
unread, and the third says so. A take-back goes to every session in `to` and wakes only one that
has read a text taken back, while the tree is at work. A finished tree's line is sent
only to a session whose `withheld` line is read or absent. Where it cannot tell (a row without
`ids`, a transcript that cannot be read), a text or a take-back counts as read, so nothing of the
person's is silenced, and a `withheld` line as unread, so a failing read queues no second line.

**At work.** The fan-up passes text on while the root's turn runs or `live` holds for a session
under it, the typed-in session's own started turn aside. It asks `live` to leave out a session
that owes a report but ended its turn without one (`told` or `stopped` no earlier than `prompt`,
no `settled` since): `endedUnreported` in `report.ts`. The limits count such a session.

## Missed wakes and session state

The host facts behind this are in [plugin-api-notes.md](plugin-api-notes.md#the-inbox-and-wakes).

- **The wake store** (`wake/`) holds courier messages waiting in an inbox, which the limits count
  (`waitsInInbox`). `courier_send` writes that row itself once `synthetic`
  returns (`noteSent`), since the enqueued event is handled apart from the call.
- **Is it running** (`busy` in `src/tree/domain.ts`, `runs` in `src/tree/running.ts`) trusts
  `time.busy` against `time.idle` first and reads the transcript only when they cannot tell, since
  `time.updated` moves for things that are no turn. Each instance caches the answer per session until
  the next stamp; a rest answer is re-read soon after its stamp and kept only briefly, because a
  delivered item stamps nothing until its first step. An unreadable or empty transcript reads
  running.
- **Re-sending** (`wakeAgain`, `src/tree/wake.ts`) reads the session first, in case a turn's
  `started` came before the subscription: a `busy` since the message was last left waiting, and
  later than `idle`, leaves the message to that running turn; otherwise it re-sends. Without `busy`
  only a transcript actually read marks it running, so a failed read re-sends.

- **After a restart** (`src/tree/restart.ts`, `restCutOff` in `src/tree/wake.ts`) the missed-wake
  job does what the background service's sweep does where no sweep runs. It reads only a session
  whose `busy` is earlier than the process's start and later than `idle`: no turn of this server,
  and no turn that ended. One whose transcript ends on the interrupted step is cut off, once
  `RESTART_GRACE_MS` has passed since the process started and since the step ended; by then the
  background service has resumed what it resumes, which a later `busy` shows.
  - A watch such a turn had as `running` becomes a message waiting since the cut, which the same
    tick sends again; one the turn took is dropped.
  - A spawned session that owes its report and was not stopped (`report/` is scanned once a tick
    for these) is sent one message, noted in `restarted` before it goes. It wakes the session, so
    the turn it starts takes every message waiting in the inbox with it. Its delivery is no
    prompt, as the reminder's is not, so `prompt` still names the turn that was cut off.
  - With `restarted` no earlier than `prompt`, a cut later than `restarted` is that turn cut off
    again: the parent gets the silent-end notice by the silent-turn rule (`Waits` included), and
    `told` keeps it to one. A cut earlier than `restarted` is the message still waiting, which
    the wake store watches like any other.

## The question relay

`person/question/` relays a child's `question` call from the events of its form and answers it
through `ctx.session.form`; it wraps no tool. The host facts are in
[plugin-api-notes.md](plugin-api-notes.md#the-question-tool-and-forms).

- **Asked.** `form.created` of kind `question`, for a session on the roster, makes a `Question` in
  the process-wide state (`shared.ts`): its stored record, the note to the top, its unattended
  timer. `forms` and `calls` find it by its form's id and its tool call's.
- **Answered through courier.** `courier_answer`, the asks inbox and the unattended close all go
  through `answerForm`, the one place that replies to or cancels a child's question form by its id.
  `deliver` lets one answer through at a time, and the form's own events wait for it (`passing`), so
  they find the question settled.
- **Settled elsewhere.** `form.replied` settles it as answered in its own session. `form.cancelled`
  takes the form off the question, which is kept as cut off, and the `session.tool.failed` of its
  call says why: dismissed (settled, the top woken), stopped (the top told at once), or a closing
  location (the top told `closingGraceMs` later through any loaded instance, else by `noticeCutOff`
  at the next load). A cancel that no failure follows is told as a closing location's.
- **Cut off.** A question without a form is answered by a message to its session, which wakes it.
- **A failed reply or cancel** reads the form. One that still waits, or cannot be read, throws to
  the caller and the question stays as it was; one settled or gone is settled from the form's state
  (`reconcile`), as every held form is on a (re)subscribe, when the forms of the roster's running
  sessions are listed too.
- **A copy of an earlier release** still loaded in the process holds a question through its wrap of
  the tool: the `call` it left on the shared `Question` answers and closes it, and a form of that
  session is not relayed a second time.

## The form in the top session

`person/mirror.ts` shows each relayed ask as a form of courier's own in the tree's top session, so
OpenCode's clients ask it where the person is. The host facts are in
[plugin-api-notes.md](plugin-api-notes.md#a-plugins-own-form).

- **Shown.** `reportAsked` (a permission request) and `questionAsked` (a question) call
  `showMirror`, once per ask, through the question ports of the instance that saw the event. The
  form's `metadata` is `{ kind: "question", source: "courier", asks, from, requestID }`, with
  `stopped: true` for a question whose call was cut off. A request's form is one `decision` field
  (`once`, `reject`, or the person's own text, a rejection with that reason); a question's has
  the question's own `q<index>` fields. The registry is process-wide memory (`mirrors`): the ask,
  its form's id, and whether the person dismissed it.
- **Answered.** `form.replied` for a registered form goes to `replyForPerson` (the permission
  domain that lists the request) or `answerFromForm` (the question relay's `deliver`), never to the
  form relay or the question relay. An answer that cannot be passed on shows the form again.
- **Withdrawn.** `permission.replied`, the question relay's `drop`, a refusal that finds the
  request gone, the end of a child's turn that took its request with it and `session.deleted`
  call `withdrawMirror`, which cancels the form with `WITHDRAWN` as the message.
- **Cancelled by someone else.** Without a message it is the person's dismissal: the ask waits and
  no form is shown again. With one, a client that could not show it cancelled it (`opencode run`):
  the ask counts as not shown, so a terminal's dialog opens for it.
- **Looked at again** on every (re)subscribe (`reconcileMirrors`): a form that is gone is created
  again, a missed answer is passed on. After a restart the registry is empty and the host's forms
  are gone; `noticeCutOff` shows the stored questions again, and no permission request outlives
  a restart. A child that asks again, as one started again after a restart may, takes the forms of
  its cut-off questions away (`withdrawCutOff`), so the top session shows its new question alone.
- The `asks` RPC marks an ask `mirrored` while its form waits or was dismissed. The terminal part
  then leaves it to OpenCode's own prompt while the top session is on screen.

## Asks without a terminal

`person/presence.ts` decides when nobody is there to answer an ask. It keeps, per process, when a
terminal last read each tree's asks (`terminals`, shared by every copy, keyed by the tree's top),
and one timer per waiting permission request or question form, held by the copy that saw it asked.

- An ask is refused once `UNATTENDED_MS`, ten minutes, has passed since it was asked and since a
  terminal was last seen on its tree, whatever became of its form in the top session. A timer that
  fires earlier sets itself again for the rest.
- The `asks` RPC marks the top as seen. The terminal part calls it for the open session every
  `WATCH_MS`, also while a dialog is open, so an ask the person is looking at is never refused.
- A permission request is refused through the permission domain that lists it, with `UNATTENDED`;
  the `permission.replied` that follows sends the top its note, which names the refusal because the
  request id is in `refused`. A question is closed by cancelling its form with
  `UNATTENDED_QUESTION` as the message, so the child's call fails with it and the child carries on;
  a cancel that fails while the form still waits is tried again after another `UNATTENDED_MS`. A question whose
  call was cut off has no timer: closing it would wake a stopped session.
- A question dismissed in the child's own session ends the child's turn as a stop by the person,
  which the tree tells nobody. Its settled note, like a failed call's, is therefore the one
  question note that wakes the top.
- Requests relayed again on a (re)subscribe get a timer if they have none, counted from then.
- The state is memory, not storage: a server answers only its own requests, so a terminal attached
  to another server on the same data directory could not answer them either.

## Instruction entries

The courier writes two [keyed session instructions](plugin-api-notes.md#keyed-session-instructions):

- `role`: a spawned session's role part (`spawn.ts`, before the first prompt, so it is in the
  baseline and moves no cached prefix), and a root's at its first spawn: that put comes after the
  root's first prompt, so it leaves the baseline and the cached prefix alone and reaches the model
  as one instruction update. A later put of the same value, as after a restart, announces nothing.
  Where an entry cannot be written, `context.ts` adds the same text as a system part.
- `standing`: a parent's children (`tree/standing.ts`, from the tools and events that move a child,
  removed with the last child).

A fork copies a session's entries; `tree/fork.ts` removes `role` and `standing` from it and leaves
any other key as it is.

Each value stays well under 3 KiB. `standing` is `list`ed and compared before a put
that may be the same, so an unchanged value costs one read and no write. The `context` hook lists a
session's entries once per instance and session.

## `courier_later`'s scheduler

`courier_later` keeps its own scheduler rather than OpenCode's
[automations](plugin-api-notes.md#opencodes-automations): a person can turn them off, the plugin API
sends no event for them, and a firing carries no sender's envelope, does not wait for a running
turn to end, tells `Waits` nothing and cannot be cancelled by `courier_stop`. The `experimental.idle`
hook has no clock, so it cannot wake a session later. `e2e/run.sh`'s `schedules` group covers
`CHILD_RULES`.

The hub's tick, every 15 seconds, delivers what is due, and is the only way for a message that fell
due before the plugin loaded. On top of it `scheduling/timer.ts` keeps one timer per message due
within two ticks (`NEAR_MS`), so a message arrives within about a second of its time:

- `schedule` sets the timer of a message that is near, and each tick's scan of `later/` those of
  the messages that have come near, another server's included. `cancel` and the delivery clear it.
- A timer delivers nothing. It asks the hub for a tick at once (`tickNow`, behind a tick under way),
  so the owner key and the claim set decide as at any tick: a server that is not the owner delivers
  nothing, and a message it scheduled under a tick ahead waits for the owner's next tick.
- A timer that fires before the clock reaches its message's time is set again by the tick it asked
  for.
- The timers live in memory, per loaded copy, and do not hold the process open. None runs longer
  than `NEAR_MS`, so a far-away time never meets `setTimeout`'s limit, and the ones a copy leaves
  behind when it unloads fire within that time, each asking for a tick like any other.

## Several copies in one process

OpenCode runs one plugin instance per location, all in one process. After an update it loads the
new copy next to the old one until the old one unloads. All instances share one hub
(`opencode-courier.hub` on `globalThis`), where each scheduled message, missed wake, event,
request, form and question is claimed once before any instance acts on it. The hub runs one
scheduler and follows events through two instances, both active, so an unload leaves no gap.
Spawns under way, inbox item types and shown forms are process-wide under fixed keys of their own.

The hub carries `HUB_VERSION`, changed only when its shape or a field's meaning does. A copy that
finds another version runs its own hub under its version's key and logs one line. The claim sets are
shared across versions under keys whose meaning is fixed for good. A change that needs another
meaning makes a new key and keeps claiming in the old one too.

**Version skew.** A tick or event subscription runs the code of the copy loaded last, through the
instance loaded first, which may be an older copy of the same hub version. So a tick job or event
module may use only ports every hub-v2 member has; needing a new one changes the version. A port
that may be missing is optional and skipped. Every copy's watch session is the host's
`ctx.session`, so an older member's ports carry the keyed session instructions too. The hub
types only what it owns; feature ports and state are typed by their owners through `sharedState`.
Each event module declares the event types it handles (`types`), and both hub subscriptions ask
`event.subscribe` for their union; one module without a declaration leaves them unfiltered.
The shared claim sets stay plain `Set`s and `Map`s, bounded by functions (`platform/bounded.ts`),
since older copies call `.has` and `.add` on them.

On unload OpenCode waits up to 2 seconds for work the instance leaves behind.

## Two servers

Two servers on one data directory share the storage but not the hub. The owner key,
`scheduler/owner`, picks the one whose scheduler delivers, re-sends missed wakes and starts
cut-off children again. It reads a session as cut off only where its last execution started before
the owner's own process did, so a turn another server's shutdown stopped later than that waits
for a message:

- The owner renews the key as it delivers. Others skip their tick while the key is under 60 seconds
  old (four ticks).
- A missing or expired key is written, then read back after a random wait of 0.5 to 1 second, so
  of two servers only one wins.
- The owner renews without reading back only while the key is under 30 seconds old.
- A graceful stop releases the key. After a crash, another server takes over within about 75
  seconds.

A double delivery needs a stall of half a second or more between two storage calls, or a delivery
running over a minute.
`e2e/two-servers.sh` checks that no message is delivered twice.
