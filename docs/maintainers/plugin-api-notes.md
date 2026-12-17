# Plugin API traps

What the OpenCode V2 plugin API and host do that the plugin works around or relies on, at
`@opencode/plugin@2.6.1` and OpenCode 2.6.1. Only two kinds are listed: traps no unit or e2e test
catches, and facts a pin bump must re-check. A trap a test fails on lives in that test. OpenCode's
source is on the `v2` branch of https://github.com/anomalyco/opencode, each release tagged
(`v2.6.1`); a host path is given where a pin bump must find the code again. Each release is pinned
to one host version, so no trap says since when it holds. How the modules fit together:
[architecture.md](architecture.md).

Each trap: **its name**, what the host does and what courier does about it, then `Where:` when
code handles it.

## Tools

- **The host decodes tool input** with its own `effect`, so a plugin schema's checks and
  transformations are not run. Tool inputs use plain schemas and validate values themselves. Where:
  `src/*/tools.ts`.
- **Undeclared keys are deleted** before a tool runs (`tool-input-repair`), so a renamed optional key
  stays declared under its old name while it is accepted, and a key a tool does not declare, as
  `native` on `courier_spawn`, never reaches it. When a required key is missing they are kept, so the
  decode error names the keys the model sent, and the call fails before the tool runs. Where:
  `src/*/tools.ts`.
- **Reading `context.signal` opts into a cooperative stop**: the tool's return becomes its result
  on the person's stop. Courier's tools read only `sessionID`, `id` and `messageID` and never spread
  the context, so a stop interrupts them. Where: `src/*/tools.ts`.
- **A decline stops the step's other calls**: when one tool call of a step fails with a plain
  decline or a dismissed question, the host stops the calls still running beside it, each settled
  as `aborted`, and ends the turn as a stop by the person (the `joined` race in `attempt`,
  `packages/core/src/session/runner/step.ts`). `courier_spawn` and `courier_answer` rethrow the
  person's plain decline of their own permission prompt, so a call the model made in the same step
  is interrupted with them. A request pending when its location shuts down fails with
  `Permission.CancelledError` instead, which the host ends the step on as its own stop, not the
  person's (`classifyInteraction`); the two tools rethrow it untouched as well. A pin bump re-checks
  both. Where: `src/kernel/tool.ts`.

## Events

- **Events reach every location's instance**, with the same id, but only while it is subscribed
  (`permission.*`, `form.*`, `session.execution.*`, `session.tool.failed`). The hub keeps a standby
  subscription for hand-over and relays pending requests and open questions on every (re)subscribe.
  Where: `src/platform/hub.ts`, `relayOpen` in `src/person/events.ts`.
- **`subscribe({ types })`** filters the stream, but courier still
  drops other types itself. `server.connected` never reaches a plugin and the adapter does not pass
  `onActivity`, so nothing tells a plugin that its subscription is connected: what a module does on
  a (re)subscribe (`subscribed`) starts as the stream is asked for. Where: `src/platform/events.ts`.
- **An execution is one busy period**: `session.execution.started`, then one `.succeeded`,
  `.failed` or `.interrupted` (`reason` `user` or `shutdown`) however many prompts were steered in.
  A steer is `inbox.enqueued` (`delivery: "steer"`), `inbox.delivered` at the next step, one
  `.succeeded`; an interrupt with `resume` while a steer waits gives `.interrupted`, `.started`, then
  the steer's `delivered`. The schema's `inactivity` and `superseded` reasons are never published. A
  pin bump re-checks these shapes. Where: `src/tree/events.ts`.
- **`retryAfterMs` can overflow a `Date`**: it counts from the event's `created`, and a provider
  header is clamped to 2^53 ms. Courier ignores a wait over 30 days. Where: `src/tree/domain.ts`.
- **Closing a stream can hang** while a location closes, so courier does not await `return()`.
  Where: `src/platform/events.ts`.
- **`session.status` and `session.idle` are never published** in core; courier does not use them.

## The inbox and wakes

- **Only `enqueued` says what an item is.** `session.inbox.enqueued` carries the type (`user`,
  `synthetic`, `compaction`, `move`) and a synthetic item's `payload.metadata`; `delivered` carries
  only `inboxID`, and the `synthetic` call's returned id may arrive after it. The runner's own
  compactions and its output-limit continuation skip the inbox. Courier keeps each item's kind until
  delivery, and `notePrompt` tells its own messages apart by metadata: the report reminder by
  `reminder: "report"`, whether or not its id was noted. Where: `src/tree/events.ts`.
- **A `user` item does not say where it came from**: the API, `opencode run`, `/init`, `/review`, a
  prompt with a skill attached and a `subagent` follow-up all arrive with `metadata: null`; only another
  session's `opencode.session.prompt` names its sender, in `metadata.sessionOrigin`. The
  fan-up of typed text goes by item kind. Where: `src/tree/relay.ts`.
- **What the TUI sends** (`packages/tui/src/component/prompt/index.tsx`): typed text through
  `data.session.prompt`, a slash command through `session.command`; `!` calls `session.shell`, which
  admits no `user` item. A pin bump re-checks each. Where: `src/tree/relay.ts`.
- **The TUI's stop can take the prompt back** (`interrupt` in
  `packages/tui/src/component/prompt/index.tsx`): with an empty composer and nothing pending, an
  interrupt before the model's first text or tool call is followed by `revert.stage` and
  `revert.commit` on the last `user` message, which goes back to the composer. `/undo` only stages;
  the next prompt or compaction commits. `session.revert.committed` carries `to`, a message id, and
  its projector (`packages/core/src/session/projector.ts`) has deleted that message and every later
  one by the time the event is published. A delivered item's message keeps the item's `inboxID` as
  its id, so courier matches the text it fanned up by id: `to` itself, and any other whose id the
  transcript no longer has, unless it predates the compaction the transcript starts at. A pin bump
  re-checks each. Where: `relayWithdrawn` in `src/tree/relay.ts`.
- **`/goal`'s kickoff** (`packages/core/src/plugin/goal.ts`, `source: "goal"`) is `synthetic`, or a
  `user` prompt when it has attachments, which the fan-up passes up. A pin bump re-checks which.
  Where: `src/tree/relay.ts`.
- **`session.inbox.cancelled`** (`packages/core/src/session/inbox.ts`) comes for an item withdrawn
  before delivery; courier drops a typed-in item's stored text on it. A pin bump re-checks it.
  Where: `src/tree/relay.ts`.
- **A healthy wake** is `enqueued → started → delivered → … → succeeded`; only a new synthetic,
  prompt, compaction, skill or resume rings the run coordinator again. Where: `src/tree/wake.ts`.
- **A lost wake is silent**: `enqueued` with no `started`, when a revert is staged or an interrupt
  falls between the doorbell and the stop. Neither reproduces on demand, so `watchWake` keys on the
  signature. A wake lost to a shutdown or crash is the host's to replay, in the background service
  only: `session.synthetic` marks its row `wake_on_restart` unless `resume: false` or a revert is
  staged, a person's stop and the turn's end retire the mark, and the boot sweep wakes each session
  that still holds one (`packages/core/src/session/synthetic.ts`,
  `packages/core/src/session/execution/restart.ts`). Where: `src/tree/wake.ts`.
- **A waiting item is invisible**: it is not in the transcript until delivered, and the plugin API
  cannot list the inbox. `session.synthetic` with the id of a waiting or delivered item returns it
  and wakes the session again, so a re-sent wake adds no message. Where: `src/tree/wake.ts`.
- **`resume: false` is the only way to send without starting a turn**, and `enqueued` does not carry
  it, so courier marks such messages in their metadata and `watchWake` skips them. Such a message
  is delivered at the first step of the session's next turn, whatever starts it; one that arrives
  while a turn runs is taken at that turn's next step, which costs the turn a model call. Where:
  `src/tree/wake.ts`.
- **A waiting item is final**: `admit` in `packages/core/src/session/inbox.ts` keeps the first item
  admitted under an id, and the plugin API can neither remove nor rewrite one. So courier bounds
  what it queues unread where it would otherwise pile up: the fan-up's three texts a session, and
  one line for text typed into a finished tree. A pin bump re-checks it. Where: `src/tree/relay.ts`.
- **A message carries no time to the model**: a synthetic message reaches it as its text alone, and
  the host's own instructions give the day at most (`packages/core/src/session/context.ts`). A
  notice can say when its text arrived and whether the receiver was idle then, not how old it is
  when read. Where: `typedNotice` in `src/tree/text.ts`.
- **A resumed turn keeps queued prompts parked**: the turn a restart picks up again
  (`resume` with `continued` in `packages/core/src/session/execution.ts`) takes steered items at its
  next step and leaves `queue` items waiting until it ends. `courier_later` is courier's one `queue`
  delivery, so a check-in due across a restart is taken after the resumed turn, as after any running
  turn. Where: `src/scheduling/later.ts`.

## Is a session running

- **`time.updated` is no sign of activity**: renames, metadata, permissions, agent and model
  switches, moves, archive, reverts, `enqueued` and step boundaries stamp it; a turn's tool and text
  events and its end do not. Where: `src/tree/running.ts`.
- **`time.idle` and `time.busy`.** `idle` is the last turn's end, never from a shutdown; `busy`
  the latest execution's start, and a stored session no execution has stamped goes by `updated`
  in its place. `busy` after `idle` is running, or at rest after a shutdown; only the transcript
  tells which. Where: `src/tree/running.ts`.
- **The transcript** starts at the last compaction. A turn ends on an `idle` message, which a stop
  by the person, a plain decline and a dismissed question put right after the `aborted` assistant
  message (`STEP_INTERRUPTED`) of the step they interrupted. A shutdown mid-step leaves that
  `aborted` message last, with no `idle` one; `agent-switched`, `model-switched`,
  `location-switched` and `shell` are no turn. Where: `turnEnd` in `src/tree/domain.ts`.
- **Only the background service resumes a turn a shutdown stopped**: the server started with
  `--service` sweeps at boot (`installRestartContinuity` in `packages/server/src/process.ts`, given a
  `lifecycle` in `packages/cli/src/server-process.ts`), adds a `synthetic` restart notice after the
  interrupted step and starts the execution again, which stamps `busy`; after ten resumes of one
  turn it fails it instead (`packages/core/src/session/execution/restart.ts`). The sweep is forked
  before the server answers and waits on no timer: it gets to a session within a second of the
  process's start, later the more jobs and locations it has to recover first. A plain
  `opencode serve` never sweeps: the session stays as the shutdown left it, `busy` after `idle` and
  no terminal event, until its next prompt. A plugin cannot tell which server it runs in, and a
  closing location unloads its plugins before its executions settle, so an instance sees no
  `interrupted` event for a shutdown of its own location's sessions. So courier reads the state: a
  transcript that ends on the `aborted` message, with no `busy` later than that step, is a turn cut
  off and not resumed, at rest with its report still owed. `RESTART_GRACE_MS` after the process
  started (`performance.timeOrigin`), the sweep's time, the missed-wake job takes such a session
  for one nobody resumes
  ([architecture.md](architecture.md#missed-wakes-and-session-state)). The job runs only once a
  location has [loaded courier](#locations) again, which a plain server does at the first request
  that boots one, a session's own routes not among them: where that comes later than the grace,
  the first tick acts. A pin bump re-checks these
  with the `restart` group of `e2e/run.sh`, and the sweep's timing against `RESTART_GRACE_MS`.
  Where: `cutOffAt` in `src/tree/domain.ts`, `src/tree/restart.ts`, `noteInterrupted` in
  `src/tree/events.ts`, `restCutOff` and `runsNow` in `src/tree/wake.ts`.
- **A delivered item stamps nothing until its first step**, so a session about to run can read at
  rest. Where: `src/tree/running.ts`.

## The idle hook

`experimental.idle` runs in `packages/core/src/session/runner/llm.ts` when a session
that ran the model would go idle. A pin bump re-checks its name, its shape (courier reads only
`sessionID` and each `background` item's `sessionID`) and its order.

- **Admitted input keeps the execution going**, so a hook that always admits loops forever. The
  reminder goes with `resume: false`, and the `nudged` note bounds it to one per prompt, or two when
  the first call failed. The hook is
  awaited before delivery, but a `synthetic` call that fails after admitting the item, or a stop
  before its id is noted, still delivers it; `notePrompt` skips it by its enqueued metadata, and by
  the noted id for an instance that missed `enqueued`. Where: `src/tree/nudge.ts`,
  `src/tree/events.ts`.
- **It does not run** after an interruption, a failure or control-only work; those ends are told
  without a reminder. A throw fails the execution, so `onIdle` logs every failure. Where:
  `src/tree/nudge.ts`.
- **Unknown hook names are accepted**: `session.hook` registers any name and never runs one the
  host does not know, so a renamed hook fails nowhere: the reminder stops, and the parent is told
  of a silent end instead. Where: `src/index.ts`.
- **Order:** each loaded instance's callback runs, in registration order, after `pre` built-ins such
  as `/goal`'s; the hub's claim keeps it to one reminder. A goal's continuation may already be
  pending, and both go in the next step. Where: `src/tree/nudge.ts`.

## Permission requests

- **Requests are per location**: an instance answers only its own, so an isolated child's request
  goes through the instance in its worktree. Where: `src/person/permission.ts`.
- **A rejection without a message ends the asking turn**; with one, only the call fails. Every
  courier rejection carries one. Where: `src/person/permission.ts`.
- **A plain decline is a user stop**, and so is a dismissed question: `interrupted` with
  `reason: "user"`, `time.idle` stamped with outcome `interrupted`, the session's pending wakes
  retired, nothing resumed on the next boot (`stopReason` in
  `packages/core/src/session/runner/step.ts`, `stop` in `packages/core/src/session/execution.ts`).
  Courier cannot tell it from the person's interrupt and treats it as one; a courier message waiting
  in the session is sent again by the missed-wake check. A request cancelled by its location's
  shutdown is no user stop (`classifyInteraction`): the call fails `aborted`, and the turn goes on
  in the reloaded location or ends `interrupted` with `reason: "shutdown"`, its wakes kept. So
  `reason: "shutdown"` is a server shutdown, a hand-over or a location closing under a pending
  request, and nothing else. A pin bump re-checks it with the `archive` group of
  `e2e/run.sh`. Where: `noteInterrupted` in `src/tree/events.ts`, `wakeEnded` in `src/tree/wake.ts`.
- **Deleting or moving a session rejects its requests**: on `session.deleted`, and on
  `session.moved` in the location it left, the host replies `reject` to the session's pending
  permission requests and cancels its forms (`packages/core/src/session/interaction-settlement.ts`),
  after `session.deleted` itself is published. So `permission.replied` settles a deleted child's
  relayed request like any other reply: the watch and the waiting note go, and the top session is
  told only where the child's roster entry outlived the delete (an isolated child, or one with
  sessions of its own). Courier keeps nothing of its own for a deleted session's request. Where:
  `reportReplied` in `src/person/events.ts`.
- **`permission.assert` resolves with nothing**: the request's id and `once` or `always` come only
  from the events, and with `save` an `always` saves a project-wide rule, so `courier_answer`
  asserts without it. A refusal is a `Tool.Error` whose `message` holds the person's feedback; a
  plain rejection throws `Permission.DeclinedError`, and a location's shutdown
  `Permission.CancelledError`; each ends the step only if rethrown untouched.
  Where: `refusalOf` in `src/person/permission.ts`.
- **`opencode run --auto` replies `once`** to every request in its session, asserted ones included,
  and rejects one whose `metadata.required` is `true` (`packages/cli/src/run/noninteractive.ts`),
  which courier never sets. So the scenario that holds the top's prompt drives the parent through
  the API. A pin bump re-checks it. Where: `e2e/run.sh`.
- **The TUI's prompt shows little of a plugin's action** (`Tool: <action>`), and `assert` cannot set
  a `message`. `permission.list` returns `metadata` and `source`, from which the asks inbox reads
  which child a top prompt is for. Where: `src/person/tui.tsx`.

## The question tool and forms

- **A session's forms are a plugin's to answer** (`ctx.session.form`: `list`, `create`, `get`,
  `reply`, `cancel`), from any location's instance: the host finds a form in the location that owns
  its session, and `get`, `reply` and `cancel` only one of the `sessionID` given. A reply is checked
  against the form's fields and gives the `question` call OpenCode's own result (`content` "User has
  answered your questions: …", `metadata.answers`). A question's field is `q<index>`: a `string` for
  one label or the person's own text (`custom: true`), a `multiselect` for a list, no value for no
  answer. A cancel with a `message` fails only the call, with that message as the model's feedback,
  and the turn goes on; one without is a dismissal. So courier wraps no tool of OpenCode's, and its
  default export is a promise plugin. Where: `answerForm` in `src/person/question/answer.ts`.
- **`form.created` carries the question**: `metadata.kind: "question"`, `metadata.tool`
  (`messageID` and the call's `id`, the enclosing `execute` call's when a Code Mode script asks) and
  the fields. `form.replied` carries the answer;
  `form.cancelled` only the form's id, not why. Why is in the `session.tool.failed` that follows for
  that call id: `error.type` `aborted` with the message "The user dismissed this question", "Tool
  execution interrupted" (the turn was stopped) or "Interaction cancelled because the location shut
  down"; `tool.execution` with the cancel's own message. The relay matches the first and the last
  of these strings (`DISMISSED`, `LOCATION_CLOSED`) and reads any other `aborted` as a stopped turn.
  `e2e/run.sh`'s `questions-more` and `restart-question` groups fail when one changes; a pin bump
  re-checks them. Where: `endedBy` in `src/person/question/pure.ts`, `src/person/question/relay.ts`.
- **No call lists every pending form**: `form.list` takes a session, and asked through another
  location's instance it boots that session's location. A form's events are missed while no
  subscription is up, so on every (re)subscribe the relay lists the forms of the roster's sessions
  that read busy, and reads again each form it holds (`form.get` answers for 10 minutes after a form
  settles). Where: `relayOpenQuestions` in `src/person/question/relay.ts`.
- **Forms live in memory**: a restart drops them, and a dismissal kills the call with
  `QuestionTool.CancelledError`, ending the turn as a plain decline does. Where:
  `src/person/question/pure.ts`.
- **A deleted or moved session's forms are cancelled** by the host, as its permission requests are
  rejected ([Permission requests](#permission-requests)): `form.cancelled` settles the form courier
  told the top session of. Where: `reportFormSettled` in `src/person/form.ts`.
- **A hidden field is not asked**: a condition on an unanswered field is false, and OpenCode's form
  view submits a hidden field's default. The asks inbox does the same. Where: `src/person/tui.tsx`.

## A plugin's own form

`ctx.session.form.create` puts a form into any session. Courier shows each relayed ask that way in
the tree's top session. A pin bump re-checks each trap below with the `unattended` group of
`e2e/run.sh` and `e2e/tui.sh`.

- **A form is memory and an event, nothing else** (`packages/core/src/form.ts`): `create` caches it
  and publishes `form.created`. It admits no inbox item, starts no execution and stamps none of the
  session's times, `session.wait` still returns at once, and `/goal`'s idle hook reads only host
  jobs. A cancel without a message is a dismissal only to the `question` tool, which awaits its own
  form; behind a plugin's form no call waits, so a dismissal ends nobody's turn.
- **The kind decides who is told, not what is shown.** The desktop and web app's dock shows a
  session's first pending form of any kind but `env-secret` (`asking` in
  `packages/desktop/crates/session-view/src/dock/question/mod.rs`), with each field's `description`,
  else its `title`, and neither the form's title nor `when` conditions; it notifies only for
  `question`, `mcp-elicitation` and `websearch.provider` (`form_kind_notice` in
  `packages/desktop/features/notifications/src/events.rs`). The TUI's form prompt renders any form, with its title
  (`packages/tui/src/routes/session/form.tsx`), in place of the session's composer. So courier's
  form is of kind `question`, of question-shaped fields, and names the child in each description.
- **`opencode run` cancels the forms of its session**, those pending when it is admitted and each
  created while it is attached (`packages/cli/src/run/noninteractive.ts`): one of kind `question`
  with a message, any other without, and then the run fails ("Cancelled a request for input this
  run cannot answer"). An ACP client that cannot show a form does the same
  (`packages/cli/src/acp/elicitation.ts`). So the kind must be `question`, and a cancel with a
  message is no dismissal. Where: `mirrorCancelled` in `src/person/mirror.ts`.
- **The phone is told of a `question` form** in its own session (`question` in
  `packages/core/src/push/watcher.ts`), so courier's form would be a second notification of an ask
  the child's own request or form already sent. The push hook reads the form (`data.formID`) and
  skips courier's, except one marked `stopped`, whose child shows nothing. Where: `ownForm` in
  `src/tree/push.ts`.
- **An interrupted permission request is deleted without an event** (`assert` in
  `packages/core/src/permission.ts`): no `permission.replied` follows a stop of the asking turn. So
  the end of a child's turn lists its requests again and withdraws the form of one that is gone.
  Where: `requestsGone` in `src/person/events.ts`.

## Phone notifications

OpenCode pushes to registered phones from `packages/core/src/push/watcher.ts`, and only while a
phone is registered (`list.hasDevices()`), a paused one included. `experimental.push.hook("send")`
lets a plugin change a notification before it goes. A pin bump re-checks each trap below.

- **Courier children are top-level to the host**: their parent is only in
  `metadata.courier.parentID`. `finished` skips only a session with a `parentID`, so every turn end
  of a child would be pushed, and `topLevel` stops at the child, so its permission request and
  question form carry the child's `sessionID` and title. The hook skips a `turn` notification of a
  session with a roster entry, and puts the top session's title before the child's on a
  `permission` or `form` one, also on [courier's own form](#a-plugins-own-form) of a cut-off
  question. Where: `src/tree/push.ts`.
- **`finished` holds a turn only for the host's own subagents**: it sends nothing while a `subagent`
  job of the session is outstanding, since its report starts another turn. A courier child is no
  host job, so every turn of the top session would be pushed while its children work. The hook
  skips one while a direct child's state is `working` (`stateOf` in `src/tree/standing.ts`),
  whoever opened the turn, as `finished` does, unless `data.outcome` is `failed` or the turn's
  final assistant message has a question mark. Only direct children count: a child that reported
  while its own children run may never message the top again, and a turn end held for them could
  be the tree's last. Where: `src/tree/push.ts`.
- **`data` names the turn**: `idleMessageID` is the id of the turn's `idle` message
  (`SessionMessage.ID.fromEvent` of the execution's event, in
  `packages/core/src/session/message-updater.ts`), projected before the event is published, and
  `text` is the last 500 characters of the final assistant message's text, which can leave out a
  question asked before a list of options, so the hook reads the whole message from the
  transcript. The turn is the transcript from the `idle` message before that one up to it; where
  it is not in the transcript, the push goes. A phone builds a `turn` notification from `data` and
  falls back to `body`, so a reworded `body` may never be shown. A pin bump re-checks each. Where:
  `turnEndedBy` in `src/tree/domain.ts`.
- **The hook cannot change `sessionID`**: only `title`, `body`, `attention`, `data` and `skip` are
  read back, so a child's notification still opens the child. Courier can drop or reword one, not
  point it at the top session. Where: `src/tree/push.ts`.
- **The hook runs in the session's location**, on a fiber of its own: an isolated child's
  notification goes through the instance in its worktree, which reads the shared roster. A `clear`
  that comes meanwhile stops the send. The callbacks share one event, in registration order, and a
  rejected one drops the notification, so `onPush` catches every failure. Where:
  `src/tree/push.ts`.
- **A paused phone still runs the hooks**, so the live scenario registers one paused, nothing reaches
  the relay, and the probe plugin, loaded after courier, logs what the hook left. Where:
  `e2e/run.sh`, `e2e/probe-plugin/index.js`.

## Locations

- **A closing location cancels its forms as a dismissal does**, without a message, then sends
  `location.shutdown`. The failed call says which it was: "Interaction cancelled because the
  location shut down" ([the question tool and forms](#the-question-tool-and-forms)). Where:
  `src/person/question/pure.ts`.
- **A gone directory answers 404 `LocationNotFoundError`** on routes that boot its location, so a
  `NotFound` tag test for a deleted session matches it too. Where: `isNotFound` in
  `src/platform/json.ts`.
- **A deleted session's own tag** is `SessionNotFoundError`, from the plugin's `session.get`, at load
  too, as over HTTP: the Promise adapter maps the host's `Session.NotFoundError` to it
  (`adaptApiMethod` in `packages/plugin/src/promise/adapter.ts`). What must not be dropped for a session whose directory
  is gone, as a worktree is after `courier_cleanup`, tests that tag alone. Where:
  `isSessionNotFound` in `src/platform/json.ts`, `pruneExpired` in `src/tree/roster.ts`.
- **Directories are canonical**: ones that differ by a trailing slash or `..` are one location, and
  `session.create` stores the normalized one (`LocationServiceMap.canonical`,
  `packages/core/src/location-service-map.ts`), links not followed. `courier_spawn`'s `directory` is
  resolved the same way before it is compared, by path component, and passed on. Where: `place` in
  `src/tree/place.ts`.
- **`session.create` checks nothing about a `location`**: a missing folder fails only when the
  location boots. Without a `location` the plugin's
  `session.create` uses its own instance's (`packages/core/src/plugin/host.ts`), which is how a
  child's own sessions land in its folder. Courier checks a `directory` before it creates anything.
  Where: `src/tree/place.ts`.
- **The host's own boundary is lexical** (`packages/core/src/file-access.ts`): a path is internal
  when it is inside the working directory or the project directory as written, and `cd`
  (`packages/core/src/tool/plugin/cd.ts`) asserts `external_directory` on `<directory>/*` for any
  other, before it reads the disk, exempting the project's recorded worktrees. Courier does the
  same for a `directory` outside the calling session's own folder, read from `session.get`, without
  the exemption and without `save`, so the person can allow it once. A pin bump re-checks the
  action and the resource's shape. Where: `allowOutside` in `src/tree/place.ts`.
- **A project is not a repository**: the host's project id is the git remote's URL, else the id
  cached in the common directory's `opencode` file, else the root commit
  (`packages/core/src/project.ts`), so two clones share one, and each folder outside a repository is
  a project of its own. Nothing tells a plugin a folder's project before a session is created
  there, and courier does not ask: a `directory` may be in any project.
- **A session in another project is reached by its id**: `session.prompt`, `synthetic`, `get`,
  `interrupt` and the instruction entries take no location, plugin storage is one KV for every
  project, and a session's events reach every instance, so a child in another project is
  briefed, woken, listed, stopped and told of like any other. `worktree.create` and `remove` take a
  `projectID` and load that project's main checkout, so an isolated session's entry records its own
  (`project`). A pin bump re-checks these with the `directory` group of `e2e/run.sh`.
- **Plugins load per location**, from the global config and that location's project
  (`packages/core/src/plugin/`). Courier's tools, its `context` and
  `experimental.idle` hooks, and the answer to a permission request run in the instance of the
  session's own location. In a folder that does not load courier a child gets its brief and its
  role entry but none of the tools, so it cannot report; its turn's end still reaches the parent's
  instance, which tells the parent it ended without a report. `plugin.list` takes no location, so a
  spawn cannot ask the host what a folder loads.
- **A session's `location` carries no workspace**: `session.get` returns the public ref, a
  directory alone. `ctx.location.workspaceID` says whether the instance runs in a workspace, whose
  paths are not this machine's, so `directory` is refused there. Where: `src/index.ts`.

## Installing and loading a plugin

- **Nothing checks the version**: neither `opencode plugin add` nor the loader reads
  `peerDependencies` or `engines`. Courier warns in the server log on another version. Where:
  `src/platform/version.ts`.
- **An entry that follows a version updates itself**: `name@latest`, a range or a Git branch is
  installed and reloaded at a start and every 24 hours (`packages/core/src/plugin/supervisor.ts`),
  whatever host the new release is pinned to; a bare name, as `opencode plugin add opencode-courier`
  writes it, is only reported as outdated. The docs install the bare name.
- **The host's copies run**: `ensurePluginRuntime` (`packages/plugin/src/runtime.ts`) resolves
  `effect` and `@opencode/plugin*` to OpenCode's own, so the relay's timers and the tools' schemas
  run on the host's `effect` version. Where: `package.json`.
- **The peers stay exact**: a range would install an untested newest match on an older host. Where:
  `package.json`.

## Managed policy

- **A `skill.use` deny removes `courier-orchestrate`** after courier registers it; the tools and the
  role part work without it. Where: `src/skill.ts`.

## Console event watches

- **A watch is invisible to the plugin**: no API, event or `Waits` supplier, so a child that waits
  on one reads as ended without a report. The brief asks it to schedule a `courier_later` check-in,
  which `isScheduled` supplies to `Waits`; denying the tools made children look for another way and
  never report. Where: `childBrief` in `src/tree/text.ts`.

## Feature flags

- **Console watches are a flag**, off in a release build and turned on by
  `experimental.<key>: true`, `experimental.all_flags` or `OPENCODE_FLAGS=all`
  (`packages/schema/src/config/flag.ts`). Automations are no flag: they are on unless the config
  says `"automations": false` (`packages/core/src/automation.ts`). A pin bump re-checks the list.

## OpenCode's subagent tool

- **`subagent`** (`packages/core/src/tool/plugin/subagent.ts`) creates a child with `parentID` and
  runs it in the background. Given the id of the caller's child it prompts it as a plain `user`
  item, which the fan-up passes up; a pin bump re-checks it. Where: `src/tree/relay.ts`.
- **OpenCode reports every turn end to the parent**: when the execution of a session with a
  `parentID` succeeds, fails or is interrupted by the person, the host admits
  `<background-result kind="subagent" sessionID="…" state="completed|error|cancelled|running">` with its last text
  (`packages/core/src/session/subagent-completion.ts`, `metadata.source: "subagent"` and `childID`, `steer`, no `resume: false`) and wakes the parent. Nothing opts
  out; with the `subagent_join` flag a succeeded turn's report waits for the child's own jobs,
  subagents and waiting inbox items, never says `running`, and a held child is woken for any
  waiting item, a `resume: false` one included
  (`packages/core/src/session/execution/subagent-report.ts`). So `courier_stop` waits (`SETTLE_MS`) for the report its interrupt of a background subagent
  brings, and interrupts again the parent it woke. A spawned session counts the report as a
  prompt, except the report of a session on its own roster, which a
  [roster entry with `native: true`](architecture.md#storage) brings: that session reports with
  `courier_send`. A pin bump re-checks the metadata. Where: `src/tree/stop.ts`, `reportOfOwnChild`
  in `src/tree/events.ts`.
- **`opencode run` owns the family**: it answers the asks of its session's children by `parentID`
  and cancels their forms, and re-checks for exit only when a turn ends in the root or a job
  (`packages/cli/src/run/noninteractive.ts`). A subagent the run's own prompt started, still
  running or with input waiting, holds the run; a child of an earlier prompt does not. So a
  scenario prompts a session that has such a child through the API. Where: `api_prompt` in
  `e2e/run.sh`.
- **`opencode_session_interrupt`** (`packages/core/src/tool/plugin/session-interrupt.ts`, on every
  host, no flag) stops any session of the project but the caller and the sessions above
  it by `parentID`, and that session's children by `parentID`. `CHILD_RULES` denies it on `*`, as
  it does `automation_*`, so a spawned session cannot stop its courier parent or a sibling; a root
  keeps it.
- **`opencode.session.create` and `opencode.session.prompt`**
  (`packages/core/src/tool/plugin/cross-session.ts`, Code Mode tools on every local session, no
  flag; `create` is pinned in the catalog) start a session with no `parentID` in any existing
  folder, with the caller's permission rules, and prompt any session by id, steered or queued. The
  prompt is a plain `user` item whose metadata is `sessionOrigin: { sessionID }`, and the tools'
  own `context` hook puts a `[From session …]` line before it. Courier has no rule for either: a
  session one starts is in no tree, and a prompt one sends counts as typed text, which the fan-up
  passes up. A pin bump re-checks the metadata key. Where: `typedText` in `src/tree/relay.ts`.
- **Two levels of subagents**: `experimental.subagent_depth` is 2 unless the config says otherwise
  (`packages/core/src/session/subagent-depth.ts`), so a subagent may start its own. Where:
  `src/tree/subtree.ts`.
- **Code Mode's `agent()`** (`packages/core/src/tool/plugin/codemode-agents.ts`, only with the
  `codemode_agents` flag) asserts `subagent` and creates a child with `parentID`, which it runs
  inside the script: no job, so no `<background-result>`. `courier_tree` lists it as a subagent, and
  `courier_stop` interrupts it without waiting for a report, since no `subagent` tool call names it.
  The child's metadata copies its parent's, a spawned session's `courier` key included; courier
  reads that key only in the `fork` hook, which `session.create` does not run. A pin bump re-checks
  both. Where: `src/tree/stop.ts`, `startedBy` in `src/tree/fork.ts`.
- **`cancel`** (`packages/core/src/tool/plugin/cancel.ts`, only with the `full_codemode` flag)
  stops the caller's own background jobs and its own subagents, found by `parentID`. A courier
  child has no `parentID`, so its id reads as missing to its parent's `cancel`, and a spawned
  session can cancel nothing of its parent or a sibling: `CHILD_RULES` has no rule for it. A pin
  bump re-checks whose work it reaches.
- **`session.list({ parentID })`** lists children from any location, 50 by default. Where:
  `src/tree/subtree.ts`.

## Background jobs outlive an interrupt

- **`session.interrupt`** ends the running turn and cancels no background job: a shell command run
  with `background: true` (`packages/core/src/tool/plugin/shell.ts`), a Code Mode script, an image
  or video job. At an interrupted turn's end the host cancels only the job whose id is the session
  itself, its own subagent job (`settled` in `packages/core/src/session/execution.ts`); only a
  session's removal calls `jobs.cancelSession`. `opencode_session_interrupt` cancels the session's
  jobs before and after its interrupt, and the plugin context has no job domain to do the same.
- **A job that ends later** posts `<background-result kind="shell" … state="completed">` as a
  synthetic item, which wakes the session into a new turn. Courier counts that item as a new
  prompt, so the stop note does not silence the session: its turn end gets the report reminder,
  and its parent, the caller of `courier_stop` included, is told `ended="without-report"`. The
  `subtree` group of `e2e/run.sh` pins this; issue #666 tracks cancelling the jobs. Where:
  `src/tree/stop.ts`.

## Models and variants

- **A session's model wins over its agent's variant**, so courier passes the agent's variant with its
  model. Where: `src/tree/model.ts`.
- **A wrong model fails the first turn**, so `courier_spawn` checks against `model.list()`;
  `"default"` is no variant. Where: `src/tree/model.ts`.
- **A session may name no model**: it then runs on its agent's model, else on the model
  its latest assistant message ran on, else on `model.default()` (`select` in
  `packages/core/src/session/runner/model.ts`). With no configured default, `model.default()` follows
  the latest unarchived top-level session of any project (`packages/core/src/model.ts`), and courier
  children are top-level to the host. So courier reads such a parent's latest assistant message in
  its transcript, else the default, and pins the child to it. Where: `src/tree/model.ts`.
- **A request's model can differ from the session's** (`experimental.model.resolve`); courier reads
  and sets only the session's selection. Where: `src/tree/model.ts`.

## Creating a worktree from a given commit

- **`worktree.create`'s `from` is a source directory and `branch` a starting ref**: it runs
  `git worktree add --detach`, so a commit works and uncommitted changes stay behind. A nested
  isolated child gets its parent's worktree and HEAD. Where: `src/tree/spawn.ts`.
- **`from` must be a directory the host has recorded for the project**
  (`Worktree.SourceDirectoryNotFoundError`, `packages/core/src/worktree.ts`): the main checkout, a
  worktree the host made, or the root of a checkout a location was resolved in, never a folder
  inside one. So the isolated session of a child started in a `directory` gets the root of the
  checkout that folder is in, with the folder's HEAD. Where: `ownCommit` in `src/tree/spawn.ts`.

## Keyed session instructions

`ctx.session.instructions.entry.put`, `.list` and `.remove`. The
SDK's `client.session.instructions` is a deprecated alias, and the plugin context's path may move
with it: a pin bump checks `packages/core/src/session/instruction-entry.ts`. Which entries courier
writes: [architecture.md](architecture.md#instruction-entries).

- **An entry renders as one `<context key="…">` block** in the *baseline*, the second system part.
  Only the selected agent's `instructions` (`core/agent`, `packages/core/src/instructions/agent.ts`;
  Plan mode's rules are one) come after the entries there, and an agent switch is announced as an
  instruction update, so it moves no entry. A part a `context` hook pushes comes after the baseline.
  Where: `src/tree/context.ts`.
- **The baseline is fixed at the first step**, moved only by a compaction or by a revert that takes
  the baseline's start, which is that step or the last compaction: any other revert keeps it and
  folds the updates that survive, unless one of them was stored without its delta, as a host
  before 2.5.0 stored it (`rewind` in `packages/core/src/session/instruction-state.ts`). So `role`,
  put before the first prompt, costs no cached prefix. A later `put` is announced at the next step
  by `session.instructions.updated`: the block for a new key, "The context under "<key>" changed and
  supersedes the previous value:" and the block for a changed one, "The context under "<key>" no
  longer applies. Disregard it." for a removal. It is stored as one `system` message for every key
  changed since the last step (`Instructions updated: api/role, api/standing`, sorted) and sent in
  place as a **user** `<system-update>` message, escaped, so the prefix before it holds and a mock
  keyed on "the last message is a tool result" must skip it. A pin bump re-checks these cache rules. Where: `src/tree/spawn.ts`, `src/tree/standing.ts`.
- **A compaction folds the current value into the baseline**, and its request runs the `compaction`
  hook, not `context`, so a leaf's compaction model sees every tool.
- **A fork copies the entries and takes the original's baseline**, with the updates announced in
  the copied history folded in, so its prompt matches the original's up to the fork
  (`projectFork` in `packages/core/src/session/projector.ts`); a copy that ends before the
  original's last compaction, or holds an update stored without its delta, is seeded from the
  entries' current values instead. `session.create`
  copies nothing. The `fork` session hook runs after the copy;
  `onFork` removes `role` and `standing`, announced as one update where the fork's state holds
  them, and admits a `resume: false` notice. The stale block stays until a compaction, so `context.ts` adds no part. Where:
  `src/tree/fork.ts`, `src/index.ts`.
- **`put`, `list` and `remove` boot no location**, but need the session to exist. Where:
  `src/tree/context.ts`.

## Skills

- **A skill without files gives its own path**, `skill://courier-orchestrate/SKILL.md`, which `read`
  serves from the registry; the plugin API passes no extra files. Where: `src/skill.ts`.
- **A person's own skills load after the server answers**, so a list read at once can lack them.

## OpenCode's automations

- **An automation sends the plugin no event**: `ctx.experimental.automation` creates, lists and
  deletes them, and courier reads none, so a child that sets one to
  wake itself and ends its turn would read as ended without a report. Every spawned session gets
  `CHILD_RULES`, `automation_*` denied on `*`: the tools are `create`, `update`, `list`, `pause`,
  `resume` and `delete` in the `automation` namespace (`packages/core/src/tool/plugin/automation.ts`), their ids
  and permission actions `automation_<name>`, which a pin bump re-checks. As Code Mode tools in `execute`'s catalog only
  a rule drops them (`Tool.snapshot`, `packages/core/src/tool.ts`), not the `context` hook. The
  catalog a model is sent names a namespace on one line, `- automation // …`, without its tools or
  their number (`packages/core/src/codemode/catalog.ts`), and lists a tool only when it is pinned;
  the rest are found with `search`, which is how the `schedules` group of `e2e/run.sh` reads what a
  session is offered. Hence
  `courier_later`'s own scheduler ([architecture.md](architecture.md#courier_laters-scheduler)).
  Where: `src/tree/spawn.ts`.
- **A firing is a `synthetic` item with `metadata.source: "automation"`** and `metadata.automation`,
  steered into its own session, another of the project or a child it creates (`admit` in
  `packages/core/src/automation.ts`); a pause notice is one with `metadata.automation` and no
  `source`. Neither is a `user` item, so the fan-up of typed text never sees one, and courier
  counts each as a new prompt. Where: `kindOf` in `src/tree/events.ts`.

## `/goal`'s idle reviewer

- **`/goal` cannot see courier children**: its `background` lists only host jobs, a plugin cannot
  add one, and its idle hook runs before courier's. A fix needs
  [an upstream request](https://github.com/anomalyco/opencode/issues/60860); users are told in
  [reference.md](../reference.md#goal-and-courier-children).

## Web search's form

- **With no provider chosen, web search shows a form** (`metadata.kind: "websearch.provider"`, a
  `choice` of `allow`, `choose` or `disable`, then a `provider` field on `choose`). After a minute or
  a dismissal only the call fails; the choice is global. Courier relays it to the top session. Where: `src/person/form.ts`.

## Two servers on one data directory

Plugin storage is a shared slice of the one SQLite database; process memory is not
([architecture.md](architecture.md#two-servers)). `e2e/two-servers.sh` (not in CI) checks these.

- **Both schedulers deliver** a due message without a lock, so one server owns the scheduler
  (`OWNER_KEY`). Where: `src/platform/hub.ts`.
- **A turn's events stay in its server**: only the server that queued the prompt sees its
  `permission.asked`, `execution.failed` and inbox events, and only it can answer the request.
  Where: `src/person/events.ts`, `src/tree/relay.ts`.

## TUI and RPC packaging

- **The host provides the TUI's imports** without resolving them on disk: `effect`,
  `@opencode/plugin/*`, `@opentui/core`, `@opentui/solid` with its `components` and JSX runtimes,
  `solid-js` (patched) and `solid-js/store`. Nothing else is imported at runtime. A pin bump
  re-checks the list. Where: `src/tui.tsx`, `src/*/tui.tsx`.
- **No peers for them**: an exact optional `@opentui/core` peer broke `opencode plugin add`, so they
  are devDependencies at the pinned tag's catalog versions. Where: `package.json`.
- **JSX must be compiled before publishing**: the host transforms `.tsx` only outside
  `node_modules`. Where: `script/build-tui.ts`.
- **`rpc.call` does not wait for plugins** and answers `rpc.unavailable` until they load, so the
  footer asks again each `UNAVAILABLE_MS`. Where: `whenLoaded` in `src/tree/tui.tsx`.

## The TUI plugin API

- **Options**: `ctx.options` is the TUI's own `cli.json` entry; `opencode.json` options never reach
  it. Where: `animationsOn` in `src/tree/tui.tsx`.
- **`data.session.permission` has no `reply`** and `data.session.form.reply` resolves only once the
  form is gone, so the inbox uses `client`. `ctx.location` may be `undefined`. Where:
  `src/person/tui.tsx`.
- **A dialog replaces the one open**, whose `select` resolves `undefined`. Where:
  `src/person/tui.tsx`.
- **`keymap.mode.current()` says who has the keyboard**: `base` at rest, `modal` while a dialog is
  open, and `autocomplete`, `menu`, `composer` or `find` while those are. No event says a dialog
  opened or closed. So the asks dialog opens by itself only at `base`, and looks again each second
  until then. A pin bump re-checks the names. Where: `atRest` in `src/person/tui.tsx`.
- **Nothing says a client attached or left**: the server gets no event and no call of its own. The
  terminal part reads `courier-person`'s `asks` for the open session at least every `WATCH_MS`,
  and each read is the server's sign that a terminal has that tree open. Where:
  `src/person/presence.ts`, `src/person/tui.tsx`.
- **The panel belongs to one session** and closes when the route leaves it, so the tree panel
  reopens itself and hands the keyboard back. Where: `src/tree/tui.tsx`.
- **Keys OpenCode takes after `<leader>`** (`packages/tui/src/config/keybind.ts`):
  `a b c e g i l m n q r s t u w x y`, the digits, `return` and the arrows. The inbox takes
  `<leader>k`; a pin bump re-checks the list. Where: `src/person/tui.tsx`.
- **`undefined` does not clear a span's colour** in `@opentui/solid`, so every Digby cell gets a
  `bg`. Where: `DIGBY_UNDER` in `src/tree/tui.tsx`.
