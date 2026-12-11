#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OPENCODE=${OPENCODE_BIN:-opencode}
MOCK_PORT=${MOCK_PORT:-4599}
SERVER_PORT=${SERVER_PORT:-4600}
WEBHOOK_PORT=${WEBHOOK_PORT:-4601}
REGISTRY_PORT=${REGISTRY_PORT:-4602}
CHILD_DELAY_MS=${CHILD_DELAY_MS:-5000}
WORK=${E2E_WORK:-$(mktemp -d)}
MOCK_PID=
REGISTRY_PID=
# shellcheck source=e2e/lib.sh
source "$ROOT/e2e/lib.sh"

cleanup() {
  end_scenario
  print_timings
  stop_server
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null
  if [ -n "$REGISTRY_PID" ]; then
    kill "$REGISTRY_PID" 2>/dev/null || true
    "$OPENCODE" service stop >/dev/null 2>&1 </dev/null || true
  fi
  if [ "${KEEP:-}" = 1 ]; then echo "kept $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

SCENARIO=
SCENARIO_START=0
TIMINGS=$WORK/timings.tsv
end_scenario() {
  [ -n "$SCENARIO" ] || return 0
  local seconds=$((SECONDS - SCENARIO_START))
  printf '%s\t%s\n' "$seconds" "$SCENARIO" >>"$TIMINGS"
  echo "  (${seconds} s)"
  SCENARIO=
}
scenario() {
  end_scenario
  SCENARIO=$1
  SCENARIO_START=$SECONDS
  child_delay "$CHILD_DELAY_MS"
  echo "$1"
}
child_delay() { printf '%s' "$1" >"$WORK/child-delay"; }
print_timings() {
  [ -s "$TIMINGS" ] || return 0
  echo
  echo "scenario timings, slowest first (total $(awk -F'\t' '{ sum += $1 } END { print sum }' "$TIMINGS") s)"
  sort -t$'\t' -k1,1nr "$TIMINGS" | awk -F'\t' '{ printf "%5d s  %s\n", $1, $2 }'
}

PROMPT_LIMIT=${PROMPT_LIMIT:-240}
bounded_run() {
  local directory=$1 out status=0 session
  shift
  out=$(cd "$directory" && timeout -k 5 "$PROMPT_LIMIT" "$OPENCODE" run --server "$SERVER" --auto --format json "$@" </dev/null) || status=$?
  if [ "$status" = 124 ] || [ "$status" = 137 ]; then
    session=$(jq -r 'select(.sessionID? != null) | .sessionID' <<<"$out" 2>/dev/null | head -1) || true
    echo "  FAIL $SCENARIO: opencode run did not end in $PROMPT_LIMIT s (session ${session:-unknown}); killed it" >&2
    echo "$SCENARIO" >>"$WORK/stalled"
    status=0
  fi
  printf '%s\n' "$out"
  return "$status"
}
prompt() { bounded_run "$WORK/project" "$1"; }
prompt_in() { bounded_run "$WORK/project" --session "$1" "$2"; }
now_ms() { node -e 'console.log(Date.now())'; }
failures=0
check() {
  if [ "$2" = true ]; then echo "  PASS $1"; else echo "  FAIL $1"; failures=$((failures + 1)); fi
}
reply_time() {
  for _ in $(seq 1 "${3:-30}"); do
    local found
    found=$(api "session/$1/message" | jq -r --arg text "$2" \
      '[.data[] | select(.type == "assistant") | select([.content[]? | select(.type == "text") | .text] | join("") | contains($text)) | .time.created] | first // empty')
    if [ -n "$found" ]; then echo "$found"; return; fi
    sleep 1
  done
}

tool_state() { jq -c --arg tool "$1" 'select(.type == "tool_use" and .part.tool == $tool) | .part.state'; }
notices_with() { api "session/$1/message" | jq -c --arg attribute " $2=" '[.data[] | select(.type == "synthetic") | .text | select(contains($attribute))]'; }
descriptions_with() { api "session/$1/message" | jq -c --arg attribute " $2=" '[.data[] | select(.type == "synthetic" and (.text | contains($attribute))) | .description]'; }
kv() { XDG_DATA_HOME=$XDG_DATA_HOME bun "$ROOT/e2e/kv.ts" "$@"; }
probe_log() { whole_lines "$WORK/probe.log"; }
texts() {
  api "session/$1/message" |
    jq -r '.data[] | (.text // empty), (.content[]? | (.text // empty), (.state.content[]?.text // empty),
      (.state.output? // empty | if type == "string" then . else tojson end))'
}
turn_ended() {
  for _ in $(seq 1 $((${2:-30} * 2))); do
    [ "$(finished "$1")" = true ] && { sleep 1; [ "$(finished "$1")" = true ] && return 0; }
    sleep 0.5
  done
  echo "turn_ended: session $1 did not end its turn in ${2:-30} s" >&2
}
end_handled() {
  local marker
  marker=$(api_post session "{\"location\":{\"directory\":\"$WORK/project\"}}" | jq -r '.data.id // empty')
  if [ -n "$marker" ]; then
    kv set "roster-by-child/$marker" '{"ancestors":["ses_handled_marker"]}' @courier
    kv set "roster/ses_handled_marker/$marker" "{\"sessionID\":\"$marker\",\"parentID\":\"ses_handled_marker\",\"title\":\"marker\",\"directory\":\"$WORK/project\",\"isolated\":false,\"createdAt\":$(now_ms),\"reports\":\"status\"}" @courier
    curl -s -o /dev/null -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$marker"
    for _ in $(seq 1 $((${3:-30} * 2))); do
      [ -z "$(kv get "roster/ses_handled_marker/$marker")" ] && return 0
      sleep 0.5
    done
  fi
  echo "end_handled: the courier did not handle the events up to the turn end of $1 in ${3:-30} s" >&2
  return 1
}
wait_log() {
  for _ in $(seq 1 "${2:-30}"); do
    if grep -qF -- "$1" "$WORK/server.log"; then echo true; return; fi
    sleep 1
  done
  echo false
}

has_text() {
  for _ in $(seq 1 "${3:-30}"); do
    if texts "$1" | grep -qF -- "$2"; then echo true; return; fi
    sleep 1
  done
  echo false
}

model_requests() { jq -sr --arg session "$1" '[.[] | select(.session == $session)] | length' <(model_log); }
request_of() {
  for _ in $(seq 1 "${2:-45}"); do
    local id
    id=$(api "session/$1/permission" | jq -r '.data[0].id // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
question_of() {
  for _ in $(seq 1 "${2:-30}"); do
    local id
    id=$(inbox asks "{\"sessionID\":\"$1\"}" | jq -r --arg child "$1" '[.output.questions[]? | select(.sessionID == $child) | .requestID] | first // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
unwoken() {
  sleep 2
  [ "$(finished "$1")" = true ] && [ "$(model_requests "$1")" = "$2" ] && echo true || echo false
}
woken_once() {
  turn_ended "$1" "${3:-30}"
  [ "$(model_requests "$1")" = "$(($2 + 1))" ] && echo true || echo false
}
told_with_report() {
  api "session/$1/message" | jq -r --arg request "$2" --arg report "${3:-CHILD DONE}" '.data | sort_by(.id) as $m |
    ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains(" asks=\"") and contains("request=\"" + $request + "\"")))] | first) as $a |
    ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains(" answered=\"") and contains("request=\"" + $request + "\"")))] | first) as $s |
    ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains($report)))] | first) as $r |
    $a != null and $s != null and $r != null and $a < $s and $s < $r and ([$m[$a:$r][] | select(.type == "assistant")] | length == 0)'
}
ask_permission() {
  local out
  out=$(prompt "COURIER-ASK $1")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  asked_requests=$(model_requests "$parent")
  request=$(request_of "$child" 45)
  check "the child's request waits, and woke nothing: the parent's turn had ended and its model is not called" \
    "$([ -n "$request" ] && unwoken "$parent" "$asked_requests" || echo false)"
}
form_of() {
  for _ in $(seq 1 "${3:-30}"); do
    local id
    id=$(api "session/$1/form" | jq -r --arg old "$2" '[.data[] | select(.id != $old) | .id] | first // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
forms_of() { api "session/$1/form" | jq -r '.data | length'; }
own_forms() { api "session/$1/form" | jq -r '[.data[] | select(.metadata.source != "courier")] | length'; }
top_form() {
  for _ in $(seq 1 "${3:-15}"); do
    local id
    id=$(api "session/$1/form" | jq -r --arg from "$2" '[.data[] | select(.metadata.source == "courier" and .metadata.kind == "question" and .metadata.from == $from) | .id] | first // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
no_forms() {
  for _ in $(seq 1 "${2:-15}"); do
    [ "$(forms_of "$1")" = 0 ] && { echo true; return; }
    sleep 1
  done
  echo false
}
form_state() { api "session/$1/form/$2" | jq -c '.data.state'; }
WITHDRAWN='{"status":"cancelled","message":"Courier withdrew this form: what it asked is settled."}'
withdrawn() {
  for _ in $(seq 1 "${3:-15}"); do
    [ "$(form_state "$1" "$2")" = "$WITHDRAWN" ] && { echo true; return; }
    sleep 1
  done
  echo false
}
answer_top() { [ "$(person "session/$1/form/$2/reply" "{\"answer\":$3}")" = 204 ] && echo true || echo false; }
fields_of() { api "session/$1/form" | jq -c '.data[0].fields'; }
person() {
  local body=${2:-'{}'}
  curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X POST -H 'content-type: application/json' --data "$body" "$SERVER/api/$1"
}
api_post() { curl -sf -u "opencode:$OPENCODE_PASSWORD" -X POST -H 'content-type: application/json' --data "$2" "$SERVER/api/$1"; }
api_prompt() {
  curl -sf -m 30 -u "opencode:$OPENCODE_PASSWORD" -X POST -H 'content-type: application/json' --data "{\"text\":\"$2\"}" \
    "$SERVER/api/session/$1/prompt" >/dev/null || echo "  api_prompt: session $1 was not prompted in $SCENARIO" >&2
}
dismiss_form() {
  curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -G -X DELETE ${3:+--data-urlencode "message=$3"} "$SERVER/api/session/$1/form/$2"
}
question_call() { api "session/$1/message" | jq -c '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "question") | .state] | last // empty'; }
answer_form() { [ "$(person "session/$1/form/$2/reply" "{\"answer\":{\"q0\":$3}}")" = 204 ] && echo true || echo false; }
ask_question() {
  local out
  out=$(prompt "$1")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  asked_requests=$(model_requests "$parent")
  child_form=$(form_of "$child" "" 45)
  check "the child asks, and woke nothing: the parent's turn had ended, its model is not called and it asks the person nothing itself, showing only courier's form of the child's question" \
    "$([ -n "$child_form" ] && [ "$(unwoken "$parent" "$asked_requests")" = true ] && [ -n "$(top_form "$parent" "$child")" ] && [ "$(own_forms "$parent")" = 0 ] && echo true || echo false)"
}
answer_question() { inbox answer "{\"sessionID\":\"$1\",\"requestID\":\"$2\",\"answers\":$3}" | jq -c '.output'; }
finished() {
  [ "$(api "session/$1" | jq -r '(.data // .) | .time.idle != null and (.time.busy // .time.updated) <= .time.idle')" = true ] && { echo true; return; }
  [ "$(api "session/$1/context" | jq -r '[.data[] | select(.type | IN("agent-switched", "model-switched", "location-switched", "shell") | not)] | last |
    .type == "idle" or (.type == "assistant" and .error.type == "aborted")')" = true ] && echo true || echo false
}
reported() {
  local prompted settled
  prompted=$(kv get "report/$1/prompt" | jq -r '.at // empty')
  settled=$(kv get "report/$1/settled" | jq -r 'select(.by == "report") | .at // empty')
  [ -n "$prompted" ] && [ -n "$settled" ] && [ "$settled" -ge "$prompted" ] && echo true || echo false
}
settled_with_report() {
  api "session/$1/message" | jq -r --arg request "$2" '.data | sort_by(.id) as $m |
    ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains(" answered=\"") and contains("request=\"" + $request + "\"")))] | first) as $s |
    ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains("CHILD DONE")))] | first) as $r |
    $s != null and $r != null and $r > $s and ([$m[$s:$r][] | select(.type == "assistant")] | length == 0)'
}
answer_state() {
  api "session/$1/message" | jq -c '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_answer") | .state] | last // empty'
}
own_request() {
  for _ in $(seq 1 "${3:-30}"); do
    local id
    id=$(api "session/$1/permission" | jq -r --arg request "$2" '[.data[] | select(.metadata.requestID == $request) | .id] | first // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
indexed_under() { kv get "roster-by-child/$1" | jq -r '.ancestors[0] // empty'; }
passed_up() {
  for _ in $(seq 1 "${5:-30}"); do
    [ "$(kv get "passed/$1/$2" | jq -r --arg mid "$3" --arg root "$4" '.to == [$mid, $root] and (.ids | length == 2)' 2>/dev/null)" = true ] && { echo true; return; }
    sleep 1
  done
  echo false
}
spawn_isolated() {
  local out
  out=$(prompt "COURIER-TEST isolate")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  directory=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.directory')
  check "the isolated child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
}
child_listing() {
  prompt "COURIER-TREE-OF $1" | tool_state courier_tree |
    jq -r --arg child "$2" 'if .status != "completed" then "error" elif any(.metadata.metadata.sessions[]; .sessionID == $child) then "listed" else "unlisted" end'
}
inbox() {
  curl -s -u "opencode:$OPENCODE_PASSWORD" -X POST "$SERVER/api/rpc/courier-person/$1?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" \
    -H 'content-type: application/json' -d "{\"input\":$2}"
}
session_info() { api "session/$1" | jq -c '.data // .'; }
patch_session() {
  [[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X PATCH -H 'content-type: application/json' --data "$2" "$SERVER/api/session/$1") == 20* ]] &&
    echo true || echo false
}
spawned_by() {
  for _ in $(seq 1 "${2:-30}"); do
    local id
    id=$(api "session/$1/message" | jq -r '[.data[] | .content[]? | select(.type == "tool" and .name == "courier_spawn") | .. | strings | capture("Started session (?<id>ses_\\w+) in ").id] | first // empty')
    if [ -n "$id" ]; then echo "$id"; return; fi
    sleep 1
  done
}
register_phone() {
  local key
  key=$(node -e 'const ecdh = require("node:crypto").createECDH("prime256v1"); ecdh.generateKeys(); console.log(ecdh.getPublicKey("base64"))')
  curl -sf -o /dev/null -u "opencode:$OPENCODE_PASSWORD" -X PUT -H 'content-type: application/json' \
    --data "{\"callbackURL\":\"https://opencode-notify-relay.anomalyco.workers.dev/v2/notify/courier-e2e\",\"expiresAt\":$(($(now_ms) + 3600000)),\"publicKey\":\"$key\",\"platform\":\"android\",\"name\":\"courier e2e\"}" \
    "$SERVER/api/experimental/push/device/$PHONE" &&
    curl -sf -o /dev/null -u "opencode:$OPENCODE_PASSWORD" -X PATCH -H 'content-type: application/json' --data '{"paused":true}' "$SERVER/api/experimental/push/device/$PHONE" &&
    api experimental/push | jq -r --arg phone "$PHONE" '[.data.devices[] | select(.id == $phone and .paused)] | length == 1' || echo false
}
remove_phone() {
  curl -sf -o /dev/null -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/experimental/push/device/$PHONE" &&
    api experimental/push | jq -r '.data.devices | length == 0' || echo false
}
status_of() { curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" "$SERVER/api/session/$1"; }
SUITE="reports:130 deleted:10 reminder:22 pass-on:28 person-message:7 permission:32 depth:4 role-entry:6 fork:10 entries:7 spawn-model:20 answer:54 search:11 questions:69 questions-more:41 restart-question:16 probe:26 skill:8 later:50 schedules:8 wake:50 roster:35 webhook:0 cleanup:5 dirty-root:2 subtree:30 failed-live:11 subagent:2 subagent-role:6 archive:150 restart:85 nest:6 directory:21 stall:84 inbox:27 unattended:630 busy:45 spawn-native:12 stored-native:15 total-refusal:23 early-report:34 own-checkin:41 idle-stop:40 rolling-slot:33 person-up:42 plugin-add:16"
BOUND="restart-question roster"

shard_groups() {
  printf '%s\n' $SUITE | awk -F: -v k="$1" -v n="$2" -v bound="$BOUND" '
    BEGIN { nb = split(bound, b, " ") }
    {
      name[NR] = $1; unit[NR] = $1
      for (i = 1; i <= nb; i++) if ($1 == b[i]) unit[NR] = b[1]
      weight[unit[NR]] += $2
      if (!(unit[NR] in seen)) { seen[unit[NR]] = 1; order[++units] = unit[NR] }
    }
    END {
      for (i = 1; i <= units; i++) {
        top = i
        for (j = i + 1; j <= units; j++) if (weight[order[j]] > weight[order[top]]) top = j
        swap = order[i]; order[i] = order[top]; order[top] = swap
      }
      for (s = 1; s <= n; s++) load[s] = 0
      for (i = 1; i <= units; i++) {
        lightest = 1
        for (s = 2; s <= n; s++) if (load[s] < load[lightest]) lightest = s
        shard[order[i]] = lightest
        load[lightest] += weight[order[i]]
      }
      for (i = 1; i <= NR; i++) if (shard[unit[i]] == k) print name[i]
    }'
}
selected_groups() {
  local all group
  all=$(printf '%s\n' $SUITE | cut -d: -f1)
  if [ -n "${E2E_GROUPS:-}" ]; then
    for group in ${E2E_GROUPS//,/ }; do
      grep -qxF -- "$group" <<<"$all" || { echo "E2E_GROUPS: unknown group $group; the groups are: $(tr '\n' ' ' <<<"$all")" >&2; exit 2; }
    done
    grep -xF -f <(tr -s ', ' '\n' <<<"$E2E_GROUPS") <<<"$all" || true
  elif [ -n "${E2E_SHARD:-}" ]; then
    [[ $E2E_SHARD =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ && ${BASH_REMATCH[1]} -le ${BASH_REMATCH[2]} ]] ||
      { echo "E2E_SHARD must be k/n with 1 <= k <= n, not $E2E_SHARD" >&2; exit 2; }
    shard_groups "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  else
    echo "$all"
  fi
}
GROUP_LIST=$(selected_groups) || exit 2
if [ "${E2E_PLAN:-}" = 1 ]; then
  trap - EXIT
  [ -n "${E2E_WORK:-}" ] || rm -rf "$WORK"
  echo "$GROUP_LIST"
  exit 0
fi
echo "live suite${E2E_GROUPS:+, groups $E2E_GROUPS}${E2E_GROUPS:-${E2E_SHARD:+, shard $E2E_SHARD}}: $(tr '\n' ' ' <<<"$GROUP_LIST") epilogue"

mkdir -p "$WORK/project" "$HOME"
WEBHOOK_SECRET=courier-e2e-webhook-secret
printf '%s\n' "$WEBHOOK_SECRET" >"$WORK/webhook-secret"
build_plugin

COURIER_TYPES='["form.cancelled","form.created","form.replied","permission.asked","permission.replied","session.deleted","session.execution.failed","session.execution.interrupted","session.execution.started","session.execution.succeeded","session.inbox.cancelled","session.inbox.delivered","session.inbox.enqueued","session.revert.committed","session.tool.failed"]'

cat >"$WORK/project/opencode.json" <<EOF
{
  "plugins": [
    { "package": "$ROOT/dist", "options": { "maxDepth": 2, "memory": true, "nativeChildren": true, "webhook": { "port": $WEBHOOK_PORT, "secretFile": "$WORK/webhook-secret" } } },
    "$ROOT/e2e/search-plugin",
    { "package": "$ROOT/e2e/probe-plugin", "options": { "log": "$WORK/probe.log", "types": $COURIER_TYPES } }
  ],
  "providers": {
    "mock": {
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$MOCK_PORT/v1", "apiKey": "mock" },
      "models": { "chat": {}, "other": {} }
    }
  },
  "model": "mock/chat",
  "update": "disable",
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" },
    { "action": "shell", "resource": "echo courier-asks*", "effect": "ask" }
  ]
}
EOF
commit_config

MOCK_PORT=$MOCK_PORT MOCK_CHILD_DELAY_MS=$CHILD_DELAY_MS MOCK_CHILD_DELAY_FILE=$WORK/child-delay MOCK_LOG=$WORK/model.log \
  node "$ROOT/e2e/mock-model.mjs" >"$WORK/model.out" 2>&1 </dev/null &
MOCK_PID=$!
start_server
echo "OpenCode $("$OPENCODE" --version) on $SERVER"

run_reports() {
  for mode in shared isolate; do
    scenario "spawn, then wake the idle parent ($mode)"
    message="COURIER-TEST"
    [ "$mode" = isolate ] && message="COURIER-TEST isolate"
    out=$(prompt "$message")
    turn_ended=$(now_ms)
    spawn=$(jq -c 'select(.type == "tool_use" and .part.tool == "courier_spawn") | .part.state' <<<"$out")
    parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
    directory=$(jq -r '.metadata.metadata.directory // empty' <<<"$spawn")
    child=$(jq -r '.metadata.metadata.sessionID' <<<"$spawn")
    check "courier_spawn completed" "$(jq -r '.status == "completed"' <<<"$spawn")"
    if [ "$mode" = isolate ]; then
      check "child runs in its own worktree" "$([[ $directory == */worktree/* ]] && echo true || echo false)"
    fi
    woke=$(reply_time "$parent" "PARENT WOKE")
    check "parent got a new turn after its own had ended" "$([ -n "$woke" ] && [ "$woke" -gt "$turn_ended" ] && echo true || echo false)"
    check "the report carries its status as an attribute, and its artifacts in the body" \
      "$(api "session/$parent/message" | jq -r --arg child "$child" '[.data[] | select(.type == "synthetic") | .text] | any(. ==
        "<courier from=\"" + $child + "\" status=\"done\">\nCHILD DONE\n\nArtifacts:\n- branch: child/work\n- commits: abc1234 Do the task\n- files: README.md\n- checks:\n  - echo ok: ok\n</courier>")')"
    check "which settled the child's report, with the status" "$(kv get "report/$child/settled" | jq -r '.by == "report" and .status == "done"')"
    check "and no notice of a turn without a report, since the child reported" \
      "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains(" ended="))] | length == 0')"
    scenario "a top session whose child reported ends its turn with the child still listed ($mode)"
    check "the parent ended that turn on its reply, calling no courier_cleanup" \
      "$(api "session/$parent/message" | jq -r '[.data | sort_by(.time.created)[] | select(.type == "assistant")] as $turns | ($turns | last | [.content[]? | select(.type == "text") | .text] | join("") | contains("PARENT WOKE")) and ([$turns[].content[]? | select(.type == "tool" and .name == "courier_cleanup")] | length == 0)')"
    check "and the child that reported stays listed under it" \
      "$([ -n "$(kv get "roster/$parent/$child")" ] && [ "$(kv get "report/$child/settled" | jq -r '.status')" = done ] && echo true || echo false)"
    if [ "$mode" = isolate ]; then
      check "with its worktree still there" "$([ -d "$directory" ] && echo true || echo false)"
    fi
  done

  scenario "courier_tree reports each child's state and last reply"
  check "with the child's last turn and its reply" "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree | jq -r --arg child "$child" '.status == "completed" and
    (.metadata.metadata.sessions[] | select(.sessionID == $child) | .outcome == "succeeded" and (.lastText | contains("TOOL DONE courier_send")) and (.idle | type == "number"))')"
  check "and lists none for an unknown session" "$(prompt "COURIER-TREE-OF ses_missing" | tool_state courier_tree | jq -r '.status == "completed" and (.metadata.metadata.sessions | length == 0)')"

  scenario "a child runs on its parent's model, not the default one"
  out=$(bounded_run "$WORK/project" --model mock/other "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
  check "every reply of the child came from the parent's model"   "$(api "session/$child/message" | jq -r '[.data[] | select(.type == "assistant") | .model.id] | length > 0 and all(. == "other")')"

  scenario "a child whose turn fails is reported to its idle parent"
  out=$(prompt "COURIER-FAIL")
  turn_ended=$(now_ms)
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "courier_spawn completed" "$(tool_state courier_spawn <<<"$out" | jq -r '.status == "completed"')"
  woke=$(reply_time "$parent" "PARENT WOKE")
  check "the failure started a new turn after the parent's had ended"   "$([ -n "$woke" ] && [ "$woke" -gt "$turn_ended" ] && echo true || echo false)"
  notices=$(api "session/$parent/message" | jq -c '[.data[] | select(.type == "synthetic") | .text]')
  check "the parent was told once" "$(jq -r 'length == 1' <<<"$notices")"
  check "which child failed, and with what error"   "$(jq -r --arg child "$child" 'join("") | contains("<courier from=\"" + $child + "\" failed=") and contains("not available in your country")' <<<"$notices")"

  failed_parent=$parent failed_child=$child
  scenario "a child that hit a quota limit is reported with when it lifts, and the panel shows it"
  out=$(prompt "COURIER-LIMIT")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the parent was woken by the failure" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  notices=$(api "session/$parent/message" | jq -c '[.data[] | select(.type == "synthetic") | .text]')
  echo "  $notices"
  check "the notice names the quota error and says to wait about 30 minutes" \
    "$(jq -r 'join("") | contains("provider.quota") and contains("asked to wait about 30 minutes before trying again, until about") and contains("UTC")' <<<"$notices")"
  check "and says not to message the child before then" "$(jq -r 'join("") | contains("Do not message it with courier_send before then")' <<<"$notices")"
  settled=$(kv get "report/$child/settled")
  echo "  $settled"
  check "the child's settled note keeps when the limit lifts, the failure plus 30 minutes" \
    "$(jq -r '.by == "failed" and (.resumesAt - .at) == 1800000' <<<"$settled")"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$child" '.output.rows[] | select(.sessionID == $id) | {state, outcome, resumes}')
  echo "  $row"
  check "the panel's row is idle and failed, with a resume time 30 minutes after the failure" \
    "$(jq -r --argjson settled "$settled" '.state == "idle" and .outcome == "failed" and .resumes == $settled.resumesAt' <<<"$row")"
  check "while the child that failed without a retry time has a row without one" \
    "$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$failed_parent\"}}" |
      jq -r --arg id "$failed_child" '[.output.rows[] | select(.sessionID == $id) | select(.outcome == "failed" and (has("resumes") | not))] | length == 1')"

  scenario "a child whose turn ends without a report is reported to its idle parent"
  out=$(prompt "COURIER-SILENT")
  turn_ended=$(now_ms)
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  woke=$(reply_time "$parent" "PARENT TOLD SILENT" 45)
  check "the silent end started a new turn after the parent's had ended" \
    "$([ -n "$woke" ] && [ "$woke" -gt "$turn_ended" ] && echo true || echo false)"
  notice=$(notices_with "$parent" ended)
  check "the parent was told once, which child it was, and its last reply" "$(jq -r --arg child "$child" 'length == 1 and (.[0] |
    contains("<courier from=\"" + $child + "\" ended=\"without-report\">") and contains("CHILD SILENT REPLY") and contains("Decide what it needs"))' <<<"$notice")"
  check "the child owes its parent a report" \
    "$([ "$(kv get "report/$child/prompt" | jq -r '.at | type == "number"')" = true ] && [ -z "$(kv get "report/$child/settled")" ] && echo true || echo false)"
  prompt_in "$parent" "COURIER-NUDGE $child" >/dev/null
  check "told to report, the child did" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "which settled its report" "$(kv get "report/$child/settled" | jq -r '.by == "report"')"
  check "and its reported turn was not told as one without a report" \
    "$(turn_ended "$child"; end_handled "$child" "$parent" && notices_with "$parent" ended | jq -r 'length == 1' || echo false)"

  scenario "a queue a model still passes to courier_send is dropped: the report is steered in"
  out=$(prompt "COURIER-QUEUED")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the report woke the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the child's courier_send, called with queue: true, completed as a report" \
    "$(api "session/$child/message" | jq -r '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send") | .state] | length == 1 and (.[0].status == "completed")')"
  check "OpenCode admitted it steered, as every courier message is" \
    "$(jq -sr --arg parent "$parent" --arg child "$child" '[.[] | select(.type == "session.inbox.enqueued" and .sessionID == $parent and .item.metadata.from == $child and .item.metadata.status == "done")] | length > 0 and all(.item.delivery == "steer")' <(probe_log))"

  scenario "a message without a status is progress: a child that then ends its turn is reported, and the notice says so"
  out=$(prompt "COURIER-PROGRESS")
  turn_ended=$(now_ms)
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  woke=$(reply_time "$parent" "PARENT WOKE" 45)
  check "the message started a new turn after the parent's had ended" \
    "$([ -n "$woke" ] && [ "$woke" -gt "$turn_ended" ] && echo true || echo false)"
  check "without a status attribute" "$(api "session/$parent/message" | jq -r --arg child "$child" \
    '[.data[] | select(.type == "synthetic") | .text | select(startswith("<courier from=\"" + $child + "\">") and contains("CHILD HALFWAY"))] | length == 1')"
  check "then the parent was told the child ended without a report, and that its last message had no status" \
    "$([ -n "$(reply_time "$parent" "PARENT TOLD SILENT" 45)" ] && notices_with "$parent" ended | jq -r --arg child "$child" 'length == 1 and (.[0] |
    contains("<courier from=\"" + $child + "\" ended=\"without-report\">") and contains("Its last message to you had no status"))')"
  check "the child owes its parent a report, its message noted as progress" \
    "$([ -z "$(kv get "report/$child/settled")" ] && [ "$(kv get "report/$child/progress" | jq -r '.at | type == "number"')" = true ] && echo true || echo false)"
  prompt_in "$parent" "COURIER-NUDGE $child" >/dev/null
  check "told to report, the child did, with a status" "$(has_text "$parent" "<courier from=\"$child\" status=\"done\">" 45)"
  check "which settled its report, with the status" "$(kv get "report/$child/settled" | jq -r '.by == "report" and .status == "done"')"
  check "and its reported turn was not told as one without a report" "$(turn_ended "$child"; end_handled "$child" "$parent" && notices_with "$parent" ended | jq -r 'length == 1' || echo false)"

  scenario "a child an older release briefed, whose roster entry says nothing of statuses, reports without one, as before"
  out=$(prompt "COURIER-SILENT")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the parent was told it ended without a report" "$([ -n "$(reply_time "$parent" "PARENT TOLD SILENT" 45)" ] && echo true || echo false)"
  entry=$(kv get "roster/$parent/$child")
  check "its roster entry is rewritten as an older release wrote it, without reports" \
    "$([ "$(jq -r '.reports' <<<"$entry")" = status ] && kv set "roster/$parent/$child" "$(jq -c 'del(.reports)' <<<"$entry")" "roster/$parent/$child" && echo true || echo false)"
  prompt_in "$parent" "COURIER-NUDGE-PLAIN $child" >/dev/null
  check "told to report, the child did, without a status" "$(has_text "$parent" "CHILD DONE WITHOUT STATUS" 45)"
  check "which settled its report, with no status" "$(kv get "report/$child/settled" | jq -r '.by == "report" and (has("status") | not)')"
  check "and its parent was not told again" "$(turn_ended "$child"; end_handled "$child" "$parent" && notices_with "$parent" ended | jq -r 'length == 1' || echo false)"

  scenario "what the person types in a child that has reported does not make it owe a report"
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
  prompt_in "$child" "PERSON-ASKS" >/dev/null
  check "the child answered the person in its own session" "$([ -n "$(reply_time "$child" "CHILD ANSWERS PERSON")" ] && echo true || echo false)"
  check "and its parent was not told it ended without a report" "$(turn_ended "$child"; end_handled "$child" "$parent" && notices_with "$parent" ended | jq -r 'length == 0' || echo false)"

  scenario "a group a model still passes to courier_spawn, and a finding to courier_send, are dropped: each child's report reaches the parent alone, when it is sent"
  child_delay 15000
  out=$(prompt "COURIER-OLD-PARAMETERS")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  quick=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.input.task == "CHILD-QUICK") | .metadata.metadata.sessionID')
  slow=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.input.task == "CHILD-SENDS-FINDING") | .metadata.metadata.sessionID')
  check "both spawns, called with group pair, completed, their results naming no group and saying each child reports back by itself" \
    "$([ -n "$quick" ] && [ -n "$slow" ] && tool_state courier_spawn <<<"$out" | jq -sr 'length == 2 and all(.status == "completed" and (.metadata.metadata | has("group") | not) and
      (.output | contains("It will report back with courier_send, which starts a new turn for you.") and (contains("group") | not)))')"
  check "the roster entries carry no group, and no group key was written" \
    "$(for id in $quick $slow; do [ "$(kv get "roster/$parent/$id" | jq -r 'has("group") | not')" = true ] && [ -z "$(kv get "group/$parent/pair/$id")" ] || { echo false; exit; }; done; echo true)"
  check "the first child's report reached the parent in a message of its own, while the second had not reported" \
    "$([ "$(has_text "$parent" "<courier from=\"$quick\" status=\"done\">" 30)" = true ] && [ -z "$(kv get "report/$slow/settled")" ] && echo true || echo false)"
  check "the second child's report came by itself too, once it was sent" "$(has_text "$parent" "<courier from=\"$slow\" status=\"done\">" 60)"
  check "the parent got two messages, one report each, neither under a group's envelope nor with a finding in it" \
    "$(api "session/$parent/message" | jq -r --arg quick "$quick" --arg slow "$slow" '[.data[] | select(.type == "synthetic") | .text] |
      length == 2 and all((contains(" group=") or contains(" finding=") or contains("the shared API returns cents")) | not) and
      any(. == "<courier from=\"" + $quick + "\" status=\"done\">\nCHILD DONE QUICKLY\n</courier>") and
      any(. == "<courier from=\"" + $slow + "\" status=\"done\">\nCHILD DONE WITH FINDING\n</courier>")')"
  check "the second child's courier_send, called with a finding, completed as a report, its result naming neither a finding nor a group" \
    "$(api "session/$slow/message" | jq -r '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send") | .state] |
      length == 1 and (.[0] | .status == "completed" and ((.metadata.metadata // .metadata) | .report == true and (has("finding") | not) and (has("held") | not)) and
        (tostring | contains("Delivered to") and (contains("held with group") | not)))')"
  check "both reports are settled with their status" \
    "$(for id in $quick $slow; do [ "$(kv get "report/$id/settled" | jq -r '.by == "report" and .status == "done"')" = true ] || { echo false; exit; }; done; echo true)"
  check "courier_tree lists both children without a group" "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree |
    jq -r '.status == "completed" and (.metadata.metadata.sessions | length == 2 and all(has("group") | not))')"

  scenario "with a phone registered, a child's turn ends are not pushed, its permission request is pushed under the top session's title, and the top session's turn end is held while the child has yet to report"
  PHONE=$(node -e 'console.log(crypto.randomUUID())')
  check "a phone is registered, and paused, so nothing reaches the relay while OpenCode still runs the push hooks" "$(register_phone)"
  ask_permission ""
  out=$(prompt_in "$parent" "COURIER-LATER 0.05")
  check "prompted while the child's request waits, the top session schedules itself a message" \
    "$(tool_state courier_later <<<"$out" | jq -r '.status == "completed"')"
  check "which wakes it while the child has yet to report" \
    "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && [ -z "$(kv get "report/$child/settled")" ] && echo true || echo false)"
  turn_ended "$parent"
  prompt_in "$parent" "COURIER-SAY Which branch should it take?" >/dev/null
  check "prompted again, the top session ends its turn asking the person something" "$([ -n "$(reply_time "$parent" "Which branch should it take?" 5)" ] && echo true || echo false)"
  check "the person allows the child's request once" \
    "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "the child reported back, which woke the parent" "$(has_text "$parent" "<courier from=\"$child\" status=\"done\">" 45)"
  turn_ended "$parent"
  turn_ended "$child"
  title="$(session_info "$parent" | jq -r '.title') › $(session_info "$child" | jq -r '.title')"
  pushes=$(jq -sc --arg parent "$parent" --arg child "$child" '[.[] | select(.type == "probe.push" and (.sessionID == $parent or .sessionID == $child))]' <(probe_log))
  echo "  $pushes"
  check "the child's request reached the push hooks under the top session's title, then the child's" \
    "$(jq -r --arg child "$child" --arg title "$title" '[.[] | select(.kind == "permission" and .sessionID == $child)] | length == 1 and all(.title == $title and .attention and (.skip | not))' <<<"$pushes")"
  check "courier's own form of that request, in the top session, reached the push hooks too and was dropped: the phone is told of the request once" \
    "$(jq -r --arg parent "$parent" '[.[] | select(.kind == "form" and .sessionID == $parent)] | length > 0 and all(.skip)' <<<"$pushes")"
  check "every turn end of the child is skipped" \
    "$(jq -r --arg child "$child" '[.[] | select(.kind == "turn" and .sessionID == $child)] | length > 0 and all(.skip)' <<<"$pushes")"
  top_turns=$(jq -c --arg parent "$parent" '[.[] | select(.kind == "turn" and .sessionID == $parent) | .skip]' <<<"$pushes")
  check "the top session's turn ends are held while the child has yet to report: after the spawn, after the person's prompt and after the scheduled message" \
    "$(jq -r '.[0:3] == [true, true, true]' <<<"$top_turns")"
  check "but the turn that ends asking the person something is sent" "$(jq -r '.[3] == false' <<<"$top_turns")"
  check "and so is its turn after the child's report" "$(jq -r '.[4:] | length > 0 and all(not)' <<<"$top_turns")"
  check "the phone is removed" "$(remove_phone)"
}

run_deleted() {
  scenario "a deleted child that owes a report is forgotten"
  out=$(prompt "COURIER-SILENT")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the parent was told it ended without a report" "$([ -n "$(reply_time "$parent" "PARENT TOLD SILENT" 45)" ] && echo true || echo false)"
  check "the child is deleted" "$([[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$child") == 20* ]] && echo true || echo false)"
  check "and its report state is gone" \
    "$(for _ in $(seq 1 20); do [ -z "$(kv get "report/$child/prompt")$(kv get "report/$child/told")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "and so is its roster entry, so courier_tree no longer lists it" \
    "$(for _ in $(seq 1 20); do [ "$(child_listing "$parent" "$child")" = unlisted ] && { echo true; exit; }; sleep 1; done; echo false)"

  scenario "a deleted isolated child stays listed by courier_tree, for courier_cleanup"
  child_delay 1000
  spawn_isolated
  check "the isolated child is deleted" "$([[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$child") == 20* ]] && echo true || echo false)"
  check "it is still listed" "$(prompt_in "$parent" "COURIER-TREE-OF $parent" >/dev/null; turn_ended "$parent"
    end_handled "$parent" "$parent" && [ "$(child_listing "$parent" "$child")" = listed ] && echo true || echo false)"
  check "and its worktree is still there for courier_cleanup" "$([ -d "$directory" ] && echo true || echo false)"
}

run_reminder() {
  scenario "a child about to end its turn without a report is reminded once, in the same turn, and reports"
  out=$(prompt "COURIER-SILENT-HEEDS")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the reminded child reported to its parent" "$(has_text "$parent" "<courier from=\"$child\" status=\"done\">" 45)"
  turn_ended "$child"
  reminders=$(notices_with "$child" reminder)
  check "it got one reminder, after its reply and before its report, all in one turn" "$(api "session/$child/message" | jq -r '
    [.data[] | if .type == "idle" then "end" elif .type == "synthetic" then (if (.text | contains("reminder=\"report\"")) then "reminder" else empty end)
      elif .type == "assistant" then ([.content[]? | select(.type == "text") | .text] | join("") | if contains("CHILD SILENT REPLY") then "reply" else empty end),
        ([.content[]? | select(.type == "tool") | .name] | if index("courier_send") then "report" else empty end)
      else empty end] == ["end", "report", "reminder", "reply"]')"
  check "which names the session to report to" "$(jq -r --arg parent "$parent" 'length == 1 and (.[0] |
    startswith("<courier from=\"courier\" reminder=\"report\">") and contains("sessionID \"" + $parent + "\""))' <<<"$reminders")"
  nudged=$(kv get "report/$child/nudged")
  echo "  $nudged"
  check "the mark keeps the reminder's inbox id, and its delivery was not taken for a prompt" \
    "$(api "session/$child/message" | jq -r --argjson nudged "$nudged" --argjson prompt "$(kv get "report/$child/prompt")" \
      '[.data[] | select(.type == "synthetic" and (.text | contains("reminder=\"report\""))) | .id] == [$nudged.inboxID] and $prompt.at <= $nudged.at')"
  check "its report settled what it owed" "$(kv get "report/$child/settled" | jq -r '.by == "report" and .status == "done"')"
  check "the parent was not told of a turn without a report, and no wake was watched for the reminder" \
    "$(end_handled "$child" "$parent" && [ "$(notices_with "$parent" ended | jq -r 'length')" = 0 ] && [ -z "$(kv get "wake/$child/$(jq -r .inboxID <<<"$nudged")")" ] && echo true || echo false)"

  scenario "a child that ignores its reminder ends its turn, and the parent is told as before"
  out=$(prompt "COURIER-SILENT")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the parent was told the child ended without a report" "$([ -n "$(reply_time "$parent" "PARENT TOLD SILENT" 45)" ] && echo true || echo false)"
  turn_ended "$child"
  check "after one reminder, not two" "$(notices_with "$child" reminder | jq -r 'length == 1')"
  check "once, with the reply it gave after the reminder" "$(notices_with "$parent" ended | jq -r --arg child "$child" 'length == 1 and (.[0] |
    contains("<courier from=\"" + $child + "\" ended=\"without-report\">") and contains("CHILD SILENT REPLY"))')"
  check "and the child still owes the report of its task" "$([ -z "$(kv get "report/$child/settled")" ] && echo true || echo false)"

  scenario "a reminder whose inbox id was never noted is known by its metadata, and its delivery is not taken for a prompt"
  turn_ended "$parent"
  prompt_at=$(kv get "report/$child/prompt" | jq -r .at)
  nudged=$(kv get "report/$child/nudged")
  api_post "session/$child/synthetic" "$(jq -nc --arg text $'<courier from="courier" reminder="report">\nREMINDER-BY-METADATA\n</courier>' \
    '{text: $text, description: "Reminded to report", metadata: {source: "courier", reminder: "report", resume: false}, delivery: "steer"}')" >/dev/null
  check "it reached the child in a turn of its own" "$(has_text "$child" "REMINDER-BY-METADATA" 30)"
  told=$(for _ in $(seq 1 60); do
    [ "$(notices_with "$parent" ended | jq -r 'length')" = 2 ] && { echo true; exit; }
    sleep 0.5
  done; echo false)
  check "the parent was told that turn ended without a report too" "$told"
  turn_ended "$child"
  check "its inbox id is not the noted one, and the prompt did not move" \
    "$(api "session/$child/message" | jq -r --argjson nudged "$nudged" --argjson prompt "$(kv get "report/$child/prompt")" --argjson before "$prompt_at" '
      [.data[] | select(.type == "synthetic" and (.text | contains("reminder=\"report\""))) | .id] as $ids |
      ($ids | length == 2) and ($ids | index($nudged.inboxID)) != null and $prompt.at == $before')"
  check "that turn ended without a second reminder from courier" \
    "$([ "$(kv get "report/$child/nudged")" = "$nudged" ] && notices_with "$child" reminder | jq -r '[.[] | select(contains("REMINDER-BY-METADATA") | not)] | length == 1')"
  turn_ended "$parent"
}

run_early_report() {
  scenario "a child whose children report in the turn that started them reports then, and owes nothing when its own child's message or later done arrives after, but owes one after its later failed"
  out=$(prompt "COURIER-EARLY-REPORT")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session reported to the root in the turn that started its children" "$(has_text "$root" "MID DONE EARLY" 60)"
  turn_ended "$middle"
  check "each of its two children's reports reached it in that turn, in a message of its own" "$(api "session/$middle/message" | jq -r '
    [.data[] | select(.type == "synthetic") | .text | select(contains(" status=\"done\">\nCHILD DONE QUICKLY\n</courier>"))] | length == 2')"
  check "that turn ended without a report reminder, and the middle session reported once" "$(api "session/$middle/message" | jq -r --arg root "$root" '
    ([.data[] | select(.type == "synthetic") | .text | select(contains(" reminder=\"report\""))] | length == 0) and
    ([.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send" and .state.input.sessionID == $root)] | length == 1)')"
  prompt_at=$(kv get "report/$middle/prompt" | jq -r .at)
  check "its report came after the last of them, so it owes nothing" "$(kv get "report/$middle/settled" | jq -r --argjson prompt "$prompt_at" '.at >= $prompt')"
  grandchild=$(spawned_by "$middle")
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$grandchild\">GRANDCHILD-CORRECTS</courier>" --arg from "$grandchild" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from}, delivery: "steer"}')" >/dev/null
  check "its own child's status-less message reached it after, in a turn of its own" "$([ -n "$(reply_time "$middle" "PARENT WOKE" 30)" ] && echo true || echo false)"
  turn_ended "$middle"
  check "that turn ended without a report reminder or a second report" "$(api "session/$middle/message" | jq -r --arg root "$root" '
    ([.data[] | select(.type == "synthetic") | .text | select(contains(" reminder=\"report\""))] | length == 0) and
    ([.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send" and .state.input.sessionID == $root)] | length == 1)')"
  check "the child's message was not taken for a prompt" "$(kv get "report/$middle/prompt" | jq -r --argjson prompt "$prompt_at" '.at == $prompt')"
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$grandchild\" status=\"done\">GRANDCHILD-REPEATS-DONE</courier>" --arg from "$grandchild" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from, status: "done"}, delivery: "steer"}')" >/dev/null
  check "its own child's later report with a status reached it after, in a turn of its own" "$([ -n "$(reply_time "$middle" "MID SAW REPEATED REPORT" 30)" ] && echo true || echo false)"
  turn_ended "$middle"
  check "that turn ended without a report reminder or a second report" "$(api "session/$middle/message" | jq -r --arg root "$root" '
    ([.data[] | select(.type == "synthetic") | .text | select(contains(" reminder=\"report\""))] | length == 0) and
    ([.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send" and .state.input.sessionID == $root)] | length == 1)')"
  check "the child's report was not taken for a prompt" "$(kv get "report/$middle/prompt" | jq -r --argjson prompt "$prompt_at" '.at == $prompt')"
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$root\">CHILD-REPORT-NOW</courier>" --arg from "$root" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from}, delivery: "steer"}')" >/dev/null
  moved=$(for _ in $(seq 1 60); do
    [ "$(kv get "report/$middle/prompt" | jq -r --argjson before "$prompt_at" '.at > $before')" = true ] && { echo true; exit; }
    sleep 0.5
  done; echo false)
  check "a later courier message to it counted as a prompt" "$moved"
  check "the ends of those turns told the root nothing" "$([ -z "$(kv get "report/$middle/told")" ] && echo true || echo false)"
  check "the root's next message from it is the report that message asked for, with no notice of a silent end before it" \
    "$([ "$(has_text "$root" "CHILD DONE AFTER NUDGE" 30)" = true ] && notices_with "$root" ended | jq -r 'length == 0')"
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$grandchild\" status=\"failed\">GRANDCHILD-FAILS-LATER</courier>" --arg from "$grandchild" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from, status: "failed"}, delivery: "steer"}')" >/dev/null
  check "its own child's later failed report reached it after its report, in a turn of its own" "$([ -n "$(reply_time "$middle" "MID SAW FAILED REPORT" 30)" ] && echo true || echo false)"
  reminded=$(for _ in $(seq 1 60); do
    [ "$(api "session/$middle/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains(" reminder=\"report\""))] | length == 1')" = true ] && { echo true; exit; }
    sleep 0.5
  done; echo false)
  check "that report made it owe one again, so the turn's end brought a report reminder" "$reminded"
}

run_own_checkin() {
  scenario "a child whose own check-in fires after it reported owes nothing for it, while its parent's scheduled message counts"
  out=$(prompt "COURIER-OWN-CHECKIN")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session scheduled a check-in for itself and reported to the root" "$(has_text "$root" "MID DONE BEFORE CHECK-IN" 60)"
  check "its check-in reached it after, in a turn of its own" "$([ -n "$(reply_time "$middle" "MID SAW CHECK-IN" 60)" ] && echo true || echo false)"
  turn_ended "$middle"
  check "that turn ended without a report reminder, and the middle session reported once" "$(api "session/$middle/message" | jq -r --arg root "$root" '
    ([.data[] | select(.type == "synthetic") | .text | select(contains(" reminder=\"report\""))] | length == 0) and
    ([.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_send" and .state.input.sessionID == $root)] | length == 1)')"
  prompt_at=$(kv get "report/$middle/prompt" | jq -r .at)
  check "the check-in's delivery was not taken for a prompt" "$(kv get "report/$middle/settled" | jq -r --argjson prompt "$prompt_at" '.at >= $prompt')"
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$root\" scheduled=\"2026-01-01T00:00:00.000Z\">CHILD-REPORT-NOW</courier>" --arg from "$root" \
    '{text: $text, description: ("Scheduled message from " + $from), metadata: {source: "courier", from: $from, scheduled: "later_e2e"}, delivery: "queue"}')" >/dev/null
  moved=$(for _ in $(seq 1 60); do
    [ "$(kv get "report/$middle/prompt" | jq -r --argjson before "$prompt_at" '.at > $before')" = true ] && { echo true; exit; }
    sleep 0.5
  done; echo false)
  check "a message its parent scheduled for it counted as a prompt" "$moved"
  check "the end of the check-in's turn told the root nothing" "$([ -z "$(kv get "report/$middle/told")" ] && echo true || echo false)"
  check "the root's next message from it is the report that message asked for, with no notice of a silent end before it" \
    "$([ "$(has_text "$root" "CHILD DONE AFTER NUDGE" 30)" = true ] && notices_with "$root" ended | jq -r 'length == 0')"
  turn_ended "$middle"
  turn_ended "$root"
  api_post "session/$middle/synthetic" "$(jq -nc --arg text "<courier from=\"$middle\" scheduled=\"2026-01-01T00:00:00.000Z\">MID-CHECK-IN</courier>" \
    --arg from "$middle" --argjson at "$(now_ms)" \
    '{text: $text, description: ("Scheduled message from " + $from), metadata: {source: "courier", from: $from, scheduled: "later_e2e_own", scheduledAt: $at}, delivery: "queue"}')" >/dev/null
  check "a message it scheduled for itself after its report got it a report reminder" "$(has_text "$middle" "<courier from=\"courier\" reminder=\"report\">" 45)"
  check "and the root was told it ended without a report" "$(has_text "$root" "<courier from=\"$middle\" ended=\"without-report\">" 45)"
  turn_ended "$middle"
  turn_ended "$root"
}

run_pass_on() {
  scenario "a child's finding, sent without a status, reaches its parent, which passes it on into a sibling's running turn"
  out=$(prompt "COURIER-FINDING")
  turn_ended=$(now_ms)
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  finder=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.input.task == "CHILD-FINDS") | .metadata.metadata.sessionID')
  hearer=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.input.task == "CHILD-HEARS") | .metadata.metadata.sessionID')
  check "two children were started" "$([ -n "$finder" ] && [ -n "$hearer" ] && echo true || echo false)"
  passed=$(reply_time "$parent" "PARENT PASSED ON" 45)
  check "the finding started a new turn after the parent's had ended" "$([ -n "$passed" ] && [ "$passed" -gt "$turn_ended" ] && echo true || echo false)"
  plain=$(api "session/$parent/message" | jq -r --arg finder "$finder" '[.data[] | select(.type == "synthetic") | .text |
    select(startswith("<courier from=\"" + $finder + "\">") and contains("FINDING: the shared API returns cents"))] | length == 1')
  check "it came without a status, and was noted as the finder's progress" \
    "$([ "$plain" = true ] && [ "$(kv get "report/$finder/progress" | jq -r '.at | type == "number"')" = true ] && echo true || echo false)"
  check "the parent passed it on to the sibling only" \
    "$([ "$(has_text "$hearer" "<courier from=\"$parent\">" 30)" = true ] && ! texts "$finder" | grep -qF "Passed on from" && echo true || echo false)"
  check "the sibling heard it in the turn it was running, and reported it" \
    "$(has_text "$parent" "HEARD FINDING: the shared API returns cents" 60 >/dev/null; api "session/$parent/message" | jq -r --arg hearer "$hearer" '[.data[] | select(.type == "synthetic") | .text |
      select(startswith("<courier from=\"" + $hearer + "\" status=\"done\">\nHEARD FINDING: the shared API returns cents"))] | length == 1')"
  check "the finder's report reached the parent in a message of its own" \
    "$(has_text "$parent" "FINDER DONE" 60 >/dev/null; api "session/$parent/message" | jq -r --arg finder "$finder" '[.data[] | select(.type == "synthetic") | .text |
      select(startswith("<courier from=\"" + $finder + "\" status=\"done\">\nFINDER DONE"))] | length == 1')"
  check "neither child was told as one that ended without a report" "$(turn_ended "$hearer"; end_handled "$hearer" "$parent" && notices_with "$parent" ended | jq -r 'length == 0' || echo false)"

  scenario "a grandchild's finding reaches the root: its parent, told so by its brief, passes it up without a status"
  out=$(prompt "COURIER-RELAY-UP")
  turn_ended=$(now_ms)
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child's brief says to pass a finding from below up" \
    "$(has_text "$mid" "Do the same with one a session you started sends you, when it reaches past your own part." 10)"
  deep=$(for _ in $(seq 1 30); do
    found=$(texts "$mid" | sed -n 's/.*Started session \(ses_[A-Za-z0-9]*\) in .*/\1/p' | head -1)
    [ -n "$found" ] && { echo "$found"; break; }
    sleep 1
  done)
  check "the child started a grandchild" "$([ -n "$deep" ] && echo true || echo false)"
  heard=$(reply_time "$root" "ROOT HEARD FINDING" 45)
  check "the grandchild's finding reached the child without a status" \
    "$(api "session/$mid/message" | jq -r --arg deep "$deep" '[.data[] | select(.type == "synthetic") | .text |
      select(startswith("<courier from=\"" + $deep + "\">") and contains("FINDING-UP: the shared config is read-only"))] | length == 1')"
  check "the child passed it up, and it started a new turn of the root after its first had ended" \
    "$([ -n "$heard" ] && [ "$heard" -gt "$turn_ended" ] && echo true || echo false)"
  check "it reached the root once, without a status, naming the grandchild" \
    "$(api "session/$root/message" | jq -r --arg mid "$mid" --arg deep "$deep" '[.data[] | select(.type == "synthetic") | .text |
      select(startswith("<courier from=\"" + $mid + "\">") and contains("Passed up from " + $deep + ": FINDING-UP: the shared config is read-only"))] | length == 1')"
  check "and the child still reported to the root" "$([ -n "$(reply_time "$root" "ROOT GOT REPORT" 60)" ] && echo true || echo false)"
}

run_person_up() {
  scenario "text typed into a spawned session of a tree at work is passed to every session above it without waking one, and a fourth is held back while three wait unread"
  child_delay 1000
  out=$(prompt "COURIER-RELAY-PERSON")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  leaf=$(spawned_by "$mid")
  check "the child started a grandchild" "$([ -n "$leaf" ] && [ "$(indexed_under "$leaf")" = "$mid" ] && echo true || echo false)"
  check "the grandchild scheduled a check-in and ended its turn owing its report" "$([ -n "$(reply_time "$leaf" "LEAF WAITS" 30)" ] && echo true || echo false)"
  turn_ended "$leaf"
  turn_ended "$mid"
  check "so the tree is at work: its parent was not told that it ended without a report" \
    "$(end_handled "$leaf" "$mid" && [ -n "$(kv get "report/$leaf/prompt")" ] && [ -z "$(kv get "report/$leaf/told")" ] && echo true || echo false)"
  check "the grandchild's brief says courier passes the text up without waking a session above, and when to send it up itself" \
    "$([ "$(has_text "$leaf" "that wakes none of them: an idle one reads it only in its next turn. Do not send it up yourself unless a session above has to act on it before then" 10)" = true ] && ! texts "$leaf" | grep -qF "the person's word" && echo true || echo false)"
  check "the grandchild's task prompt reached its inbox marked as courier's" \
    "$(jq -sr --arg leaf "$leaf" '[.[] | select(.type == "session.inbox.enqueued" and .sessionID == $leaf and .item.type == "user")] | first | .item.metadata.source == "courier" and .item.metadata.task == true' <(probe_log))"
  mid_requests=$(model_requests "$mid")
  root_requests=$(model_requests "$root")
  for n in 1 2 3; do
    typed=$(api_post "session/$leaf/prompt" "{\"text\":\"PERSON-SAYS-$n: print the number, do not write a file\"}" | jq -r '.data.id // empty')
    [ "$n" = 1 ] && first=$typed
    check "text $n typed into the grandchild is passed to the middle and the root" "$(passed_up "$leaf" "$typed" "$mid" "$root")"
  done
  fourth=$(api_post "session/$leaf/prompt" '{"text":"PERSON-SAYS-4: print it twice"}' | jq -r '.data.id // empty')
  check "a fourth is held back from the middle and the root, which have three unread" \
    "$([ "$(wait_log "courier fan-up: text typed into $leaf not passed to $mid: 3 texts from it wait there unread" 30)" = true ] &&
      [ "$(wait_log "courier fan-up: text typed into $leaf not passed to $root: 3 texts from it wait there unread" 10)" = true ] && echo true || echo false)"
  check "and nothing is kept of what was passed for it" \
    "$([ -n "$fourth" ] && [ "$(wait_log "courier fan-up: text typed into $leaf passed to 0 sessions" 10)" = true ] && [ -z "$(kv get "passed/$leaf/$fourth")" ] && echo true || echo false)"
  turn_ended "$leaf"
  check "the six envelopes were sent as steers that start no turn" \
    "$(jq -sr --arg mid "$mid" --arg root "$root" '[.[] | select(.type == "session.inbox.enqueued" and (.sessionID == $mid or .sessionID == $root) and .item.metadata.route == "prompt")] |
      unique_by(.id) | length == 6 and all(.[]; .item.metadata.resume == false and .item.delivery == "steer")' <(probe_log))"
  check "neither session above was woken: both are at rest, their models were not called and no wake is watched" \
    "$([ "$(finished "$mid")" = true ] && [ "$(finished "$root")" = true ] && [ "$(model_requests "$mid")" = "$mid_requests" ] && [ "$(model_requests "$root")" = "$root_requests" ] &&
      [ -z "$(kv get "wake/$mid/$(kv get "passed/$leaf/$first" | jq -r '.ids[0]')")" ] && echo true || echo false)"
  api_post "session/$leaf/prompt" '{"text":"PERSON-REPORT: report now"}' >/dev/null
  check "the grandchild's report woke the middle, which read the texts in that turn" "$([ -n "$(reply_time "$mid" "RELAYER HEARD TYPED" 45)" ] && echo true || echo false)"
  check "the middle's report woke the root, which read them and the report in one turn" "$([ -n "$(reply_time "$root" "ROOT HEARD TYPED ROOT GOT REPORT" 60)" ] && echo true || echo false)"
  for session in "$root" "$mid"; do
    check "$([ "$session" = "$root" ] && echo root || echo middle) holds the three texts once each, in the order typed, with no reply of its own before the report that woke it" \
      "$(api "session/$session/message" | jq -r --arg open "<courier from=\"courier\" route=\"prompt\" in=\"$leaf\">" '.data | sort_by(.id) as $m |
        [range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | startswith($open)))] as $e |
        ([range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | contains(" status=\"done\">")))] | first) as $r |
        ($e | length == 3) and ([$e[] | $m[.].text | capture("PERSON-SAYS-(?<n>[0-9])").n] == ["1", "2", "3"]) and $r != null and $e[2] < $r and
        ([$m[$e[0]:$r][] | select(.type == "assistant")] | length == 0)')"
  done
  envelopes=$(api "session/$root/message" | jq -c --arg open "<courier from=\"courier\" route=\"prompt\" in=\"$leaf\">" '.data | sort_by(.id) | [.[] | select(.type == "synthetic") | .text | select(startswith($open))]')
  check "each tells the root it was idle when the text arrived and reads it in a later turn" \
    "$(jq -r 'length == 3 and all(.[]; contains("You were idle then, and courier wakes no session for it: you are reading it in a later turn"))' <<<"$envelopes")"
  check "only the third says that later text was held back" \
    "$(jq -r --arg leaf "$leaf" '[.[] | contains("With this one, 3 texts from " + $leaf + " waited for you unread, and courier passed on none that arrived there after it")] == [false, false, true]' <<<"$envelopes")"
  check "neither session above holds the fourth text or the one that asked for the report" \
    "$(! texts "$root" | grep -qE "PERSON-SAYS-4|PERSON-REPORT" && ! texts "$mid" | grep -qE "PERSON-SAYS-4|PERSON-REPORT" && echo true || echo false)"
  check "the grandchild heard nothing from the middle" \
    "$(api "session/$leaf/message" | jq -r --arg mid "$mid" '[.data[] | select(.type == "synthetic") | .text | select(startswith("<courier from=\"" + $mid + "\""))] | length == 0')"
  turn_ended "$root"

  scenario "text typed into a spawned session of a finished tree stays there: each session above is told once, without being woken, that the person typed, until it has read that"
  mid_requests=$(model_requests "$mid")
  root_requests=$(model_requests "$root")
  prompt_in "$leaf" "PERSON-LATE" >/dev/null
  check "text typed into the finished tree is logged as reaching nobody, with the two sessions above told that it was typed" \
    "$(wait_log "courier fan-up: text typed into $leaf reached nobody: the tree has finished, and 2 sessions were told that it was typed" 30)"
  prompt_in "$leaf" "PERSON-LATER" >/dev/null
  check "more text typed there adds no line while the first waits unread" \
    "$(wait_log "courier fan-up: text typed into $leaf reached nobody: the tree has finished, and 0 sessions were told that it was typed" 30)"
  check "the middle and the root got one line each, as a steer that starts no turn" \
    "$(jq -sr --arg mid "$mid" --arg root "$root" --arg leaf "$leaf" '[.[] | select(.type == "session.inbox.enqueued" and .item.metadata.withheld == true and .item.metadata.in == $leaf)] | unique_by(.id) |
      (map(.sessionID) | sort) == ([$mid, $root] | sort) and all(.[]; .item.metadata.resume == false and .item.delivery == "steer")' <(probe_log))"
  check "neither was woken: both are at rest and their models were not called" \
    "$([ "$(finished "$mid")" = true ] && [ "$(finished "$root")" = true ] && [ "$(model_requests "$mid")" = "$mid_requests" ] && [ "$(model_requests "$root")" = "$root_requests" ] && echo true || echo false)"
  prompt_in "$root" "ROOT-NUDGE" >/dev/null
  check "in its next turn the root read its line" "$([ -n "$(reply_time "$root" "ROOT HEARD WITHHELD" 45)" ] && echo true || echo false)"
  check "the root holds one line, which names the session and says that courier tells it once until it is read" \
    "$(api "session/$root/message" | jq -r --arg open "<courier from=\"courier\" route=\"prompt\" in=\"$leaf\" withheld=\"true\">" --arg leaf "$leaf" \
      '[.data[] | select(.type == "synthetic") | .text | select(startswith($open))] |
        length == 1 and (.[0] | contains("the person typed into session " + $leaf) and contains("Courier tells you this once until you have read it"))')"
  check "and nothing of what was typed" "$(! texts "$root" | grep -qF "PERSON-LATE" && echo true || echo false)"
  turn_ended "$root"
  prompt_in "$leaf" "PERSON-LATEST" >/dev/null
  check "the root, which has read its line, is told of the next text, and the middle, which has not, is not" \
    "$(wait_log "courier fan-up: text typed into $leaf reached nobody: the tree has finished, and 1 sessions were told that it was typed" 30)"
  check "the middle's model was not called" "$([ "$(model_requests "$mid")" = "$mid_requests" ] && echo true || echo false)"
  turn_ended "$leaf"

  scenario "the envelope gives text typed into a spawned session the person's standing and takes a conflict to the person, as the brief does"
  envelope=$(jq -r 'first // ""' <<<"$envelopes")
  check "the root's envelope says the text arrived in the grandchild's prompt and stands as the person's" \
    "$(grep -qF "arrived in the prompt of session $leaf" <<<"$envelope" && grep -qF "It stands as the person's until they say otherwise" <<<"$envelope" && echo true || echo false)"
  check "it has a session above ask the person about a conflict, and names no other sender" \
    "$(grep -qF "ask the person with your question tool instead of telling $leaf to drop it" <<<"$envelope" && ! grep -qiE "cannot tell who|unverified|a client|password" <<<"$envelope" && echo true || echo false)"
  check "the grandchild's brief states the same rule" "$(has_text "$leaf" "stands as the person's until the person says otherwise" 10)"

  scenario "a session that ended its turn without reporting does not keep its tree at work: text typed into it stays there"
  child_delay 1000
  out=$(prompt "COURIER-RELAY-PERSON-SILENT")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  leaf=$(spawned_by "$mid")
  check "the grandchild ended its turn without a report, and the middle was told" \
    "$([ -n "$leaf" ] && [ "$(has_text "$mid" "<courier from=\"$leaf\" ended=\"without-report\">" 45)" = true ] && echo true || echo false)"
  check "so did the middle, and the root was told" "$(has_text "$root" "<courier from=\"$mid\" ended=\"without-report\">" 45)"
  turn_ended "$leaf"
  turn_ended "$mid"
  turn_ended "$root"
  check "both still owe their reports" \
    "$([ "$(reported "$leaf")" = false ] && [ "$(reported "$mid")" = false ] && [ -n "$(kv get "report/$leaf/told")" ] && [ -n "$(kv get "report/$mid/told")" ] && echo true || echo false)"
  prompt_in "$leaf" "PERSON-AFTER: print the number" >/dev/null
  check "text typed into the grandchild is logged as reaching nobody" \
    "$(wait_log "courier fan-up: text typed into $leaf reached nobody: the tree has finished, and 2 sessions were told that it was typed" 30)"
  check "and neither session above holds the text" \
    "$(! texts "$root" | grep -qF "PERSON-AFTER" && ! texts "$mid" | grep -qF "PERSON-AFTER" && echo true || echo false)"
  turn_ended "$leaf"
  turn_ended "$mid"
  turn_ended "$root"

  scenario "text typed into a spawned session and taken back before the model answers, as the TUI's stop does, is withdrawn at every session above it that has not read it, without waking one"
  child_delay 1000
  out=$(prompt "COURIER-RELAY-PERSON")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  leaf=$(spawned_by "$mid")
  check "a tree is at work, its grandchild owing a report" "$([ -n "$leaf" ] && [ -n "$(reply_time "$leaf" "LEAF WAITS" 30)" ] && echo true || echo false)"
  turn_ended "$leaf"
  turn_ended "$mid"
  mid_requests=$(model_requests "$mid")
  root_requests=$(model_requests "$root")
  typed=$(api_post "session/$leaf/prompt" '{"text":"PERSON-TAKES-BACK: write the number to a file"}' | jq -r '.data.id // empty')
  check "text sent to the grandchild through the API is passed to the middle and the root, and kept under the message's id" \
    "$([ -n "$typed" ] && [ "$(passed_up "$leaf" "$typed" "$mid" "$root")" = true ] && kv get "passed/$leaf/$typed" | jq -r '.text | startswith("PERSON-TAKES-BACK")')"
  check "the grandchild's turn is interrupted before the model answers" \
    "$(api_post "session/$leaf/interrupt?resume=true" '{}' | jq -r '(.data // .) | .interrupted == true')"
  check "and has ended" "$([[ $(person "experimental/session/$leaf/wait") == 20* ]] && echo true || echo false)"
  check "the model answered the text with nothing" "$(api "session/$leaf/context" | jq -r --arg id "$typed" '.data | (map(.id) | index($id)) as $at |
    $at != null and ([.[$at + 1:][] | select(.type == "assistant") | .content[]? | select(.type == "tool" or (.type == "text" and (.text | test("\\S"))))] | length == 0)')"
  check "the revert is staged at the message, leaving the files alone" \
    "$(api_post "session/$leaf/revert/stage" "$(jq -nc --arg id "$typed" '{messageID: $id, files: false}')" | jq -r --arg id "$typed" '.data.messageID == $id')"
  check "and committed" "$([[ $(person "session/$leaf/revert/commit") == 20* ]] && echo true || echo false)"
  check "the grandchild's transcript no longer has the text" "$(api "session/$leaf/message" | jq -r --arg id "$typed" 'any(.data[]; .id == $id) | not')"
  check "the plugin logged whom it told" "$(wait_log "courier fan-up: text taken back in $leaf told to 2 sessions" 30)"
  check "what was passed is forgotten" "$([ -z "$(kv get "passed/$leaf/$typed")" ] && echo true || echo false)"
  check "each withdrawal was sent as a steer that starts no turn" \
    "$(jq -sr --arg mid "$mid" --arg root "$root" '[.[] | select(.type == "session.inbox.enqueued" and (.sessionID == $mid or .sessionID == $root) and .item.metadata.withdrawn == true)] |
      unique_by(.id) | length == 2 and all(.[]; .item.metadata.resume == false and .item.delivery == "steer")' <(probe_log))"
  check "neither session above was woken, by the text or by its withdrawal" \
    "$([ "$(finished "$mid")" = true ] && [ "$(finished "$root")" = true ] && [ "$(model_requests "$mid")" = "$mid_requests" ] && [ "$(model_requests "$root")" = "$root_requests" ] && echo true || echo false)"
  prompt_in "$root" "ROOT-NUDGE" >/dev/null
  check "in its next turn the root read the text and its withdrawal together" "$([ -n "$(reply_time "$root" "ROOT HEARD TYPED ROOT HEARD WITHDRAWN" 45)" ] && echo true || echo false)"
  check "the root holds one of each, the withdrawal right after the text, naming the session and the route and showing the text" \
    "$(api "session/$root/message" | jq -r --arg leaf "$leaf" '.data | sort_by(.id) as $m |
      [range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | startswith("<courier from=\"courier\" route=\"prompt\" in=\"" + $leaf + "\">") and contains("PERSON-TAKES-BACK")))] as $e |
      [range(0; $m | length) | select($m[.].type == "synthetic" and ($m[.].text | startswith("<courier from=\"courier\" route=\"prompt\" in=\"" + $leaf + "\" withdrawn=\"true\">") and
        contains("was taken back: it is no longer in the transcript of " + $leaf) and contains("PERSON-TAKES-BACK: write the number to a file")))] as $w |
      ($e | length == 1) and ($w | length == 1) and $e[0] < $w[0] and ([$m[$e[0]:$w[0]][] | select(.type == "assistant")] | length == 0)')"
  turn_ended "$root"
  check "the middle, which nothing has woken, has read neither" \
    "$([ "$(model_requests "$mid")" = "$mid_requests" ] && ! texts "$mid" | grep -qF "PERSON-TAKES-BACK" && echo true || echo false)"

  scenario "text taken back in a session its parent has cleaned up wakes every session that has read it while the tree is at work, and what was passed goes when the session is deleted"
  child_delay 1000
  out=$(prompt "COURIER-RELAY-PERSON")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  leaf=$(spawned_by "$mid")
  check "a tree is at work, its grandchild owing a report" "$([ -n "$leaf" ] && [ -n "$(reply_time "$leaf" "LEAF WAITS" 30)" ] && echo true || echo false)"
  turn_ended "$leaf"
  stays=$(api_post "session/$leaf/prompt" '{"text":"PERSON-STAYS: print the number"}' | jq -r '.data.id // empty')
  check "a first text sent to the grandchild through the API is passed to the middle and the root" "$([ -n "$stays" ] && passed_up "$leaf" "$stays" "$mid" "$root" || echo false)"
  turn_ended "$leaf"
  typed=$(api_post "session/$leaf/prompt" '{"text":"PERSON-CLEANED-UP: write the number to a file"}' | jq -r '.data.id // empty')
  check "a second one is passed to them too" "$([ -n "$typed" ] && passed_up "$leaf" "$typed" "$mid" "$root" || echo false)"
  check "the grandchild reported" "$(has_text "$mid" "<courier from=\"$leaf\" status=\"done\">" 30)"
  check "and its parent cleaned it up: its roster entry, reverse key and report state are gone" \
    "$(for _ in $(seq 1 30); do [ -z "$(kv get "roster/$mid/$leaf")$(kv get "roster-by-child/$leaf")$(kv get "report/$leaf/prompt")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "the middle then sent the root a blocked report, which keeps the tree at work" "$(has_text "$root" "<courier from=\"$mid\" status=\"blocked\">" 30)"
  check "both sessions above have read the two texts, in the turns those reports started" \
    "$([ -n "$(reply_time "$mid" "RELAYER HEARD TYPED" 45)" ] && [ -n "$(reply_time "$root" "ROOT HEARD TYPED" 45)" ] && echo true || echo false)"
  check "what was passed outlives the cleanup, both texts" \
    "$([ "$(kv get "passed/$leaf/$stays" | jq -r --arg mid "$mid" --arg root "$root" '.to == [$mid, $root]')" = true ] &&
      kv get "passed/$leaf/$typed" | jq -r --arg mid "$mid" --arg root "$root" '.to == [$mid, $root] and (.text | startswith("PERSON-CLEANED-UP"))')"
  check "the grandchild still exists in OpenCode" "$([ "$(status_of "$leaf")" = 200 ] && echo true || echo false)"
  turn_ended "$leaf"
  turn_ended "$mid"
  turn_ended "$root"
  prompt_at=$(kv get "report/$mid/prompt" | jq -r .at)
  check "the revert is staged at the second text, leaving the files alone" \
    "$(api_post "session/$leaf/revert/stage" "$(jq -nc --arg id "$typed" '{messageID: $id, files: false}')" | jq -r --arg id "$typed" '.data.messageID == $id')"
  check "and committed" "$([[ $(person "session/$leaf/revert/commit") == 20* ]] && echo true || echo false)"
  check "the grandchild's transcript has the first text and no longer the second" \
    "$(api "session/$leaf/message" | jq -r --arg stays "$stays" --arg id "$typed" 'any(.data[]; .id == $stays) and (any(.data[]; .id == $id) | not)')"
  check "the root replied to the withdrawal" "$([ -n "$(reply_time "$root" "ROOT HEARD WITHDRAWN" 45)" ] && echo true || echo false)"
  check "the middle replied to the withdrawal" "$([ -n "$(reply_time "$mid" "RELAYER HEARD WITHDRAWN" 45)" ] && echo true || echo false)"
  for session in "$root" "$mid"; do
    check "$([ "$session" = "$root" ] && echo root || echo middle) holds exactly one withdrawal, naming the session without a title and showing the second text only" \
      "$(api "session/$session/message" | jq -r --arg open "<courier from=\"courier\" route=\"prompt\" in=\"$leaf\" withdrawn=\"true\">" --arg leaf "$leaf" \
        '[.data[] | select(.type == "synthetic") | .text | select(startswith($open))] |
          length == 1 and (.[0] | contains("the prompt of session " + $leaf + ", a session under yours") and contains("PERSON-CLEANED-UP: write the number to a file") and (contains("PERSON-STAYS") | not))')"
  done
  check "the plugin logged whom it told" "$(wait_log "courier fan-up: text taken back in $leaf told to 2 sessions" 10)"
  check "each withdrawal was sent to wake its session" \
    "$(jq -sr --arg mid "$mid" --arg root "$root" '[.[] | select(.type == "session.inbox.enqueued" and (.sessionID == $mid or .sessionID == $root) and .item.metadata.withdrawn == true)] |
      unique_by(.id) | length == 2 and all(.[]; .item.metadata | has("resume") | not)' <(probe_log))"
  check "the text taken back is forgotten, the one that stands is kept" \
    "$([ -z "$(kv get "passed/$leaf/$typed")" ] && [ -n "$(kv get "passed/$leaf/$stays")" ] && echo true || echo false)"
  turn_ended "$mid"
  check "the withdrawal asked the middle for no new report" "$(kv get "report/$mid/prompt" | jq -r --argjson prompt "$prompt_at" '.at == $prompt')"
  check "the grandchild is deleted" "$([[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$leaf") == 20* ]] && echo true || echo false)"
  check "and what was passed from it is gone" \
    "$(for _ in $(seq 1 20); do [ -z "$(kv get "passed/$leaf/$stays")" ] && { echo true; exit; }; sleep 1; done; echo false)"
}

run_person_message() {
  scenario "a parent's message with a status to its child goes without the status, and the child's brief says courier passes the person's words up"
  out=$(prompt "COURIER-STATUS-DOWN")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child's brief has the person's message sentence" \
    "$(has_text "$child" "Do not send it up yourself" 10)"
  check "the child's brief says how to wait for a wake-up from outside the tree" \
    "$(has_text "$child" "schedule yourself a check-in with courier_later, which shows you as waiting" 10)"
  check "courier_send dropped the status and said so" "$(tool_state courier_send <<<"$out" | jq -r '.status == "completed" and
    .metadata.metadata.dropped == "blocked" and (.metadata.metadata | has("status") | not) and (.output | contains("without the status blocked"))')"
  check "the child got the message without a status" \
    "$([ "$(has_text "$child" "<courier from=\"$parent\">" 30)" = true ] && ! texts "$child" | grep -qF "<courier from=\"$parent\" status=" && echo true || echo false)"
  check "the child heard it and reported, the tag it echoed escaped so the parent read one envelope" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 60)" ] &&
    api "session/$parent/message" | jq -r --arg heard "HEARD &lt;courier from=\"$parent\"> STEER: undo it" \
      '[.data[] | select(.type == "synthetic") | .text | select(contains($heard)) | select([match("</?courier"; "g")] | length == 2)] | length == 1')"
}

run_permission() {
  for mode in shared isolate; do
    scenario "a child's permission request is the person's to answer, and the top session's model has no turn before or after ($mode)"
    ask_permission "$([ "$mode" = isolate ] && echo isolate)"
    check "courier_tree shows the child waiting on it" \
      "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree | jq -r --arg request "$request" '.status == "completed" and (.output | contains($request))')"
    if [ "$mode" = isolate ]; then
      check "the person refuses the child's own request, with a reason" \
        "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"reject","message":"Not this one"}')" = 204 ] && echo true || echo false)"
    else
      check "the person allows the child's own request once" \
        "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
    fi
    check "the child carried on and reported back, which woke the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
    report=$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")')
    if [ "$mode" = isolate ]; then
      check "the child's command was refused with the person's reason" "$([[ $report == *"Not this one"* && $report != *"exited with code"* ]] && echo true || echo false)"
    else
      check "the child's command ran" "$([[ $report == *"courier-asks"* && $report != *"Refused"* ]] && echo true || echo false)"
    fi
    notice=$(notices_with "$parent" asks)
    check "the parent was told of the request once: what it asks for, that the person answers it, and when to call courier_answer" \
      "$(jq -r --arg child "$child" --arg request "$request" 'length == 1 and (.[0] |
        contains("<courier from=\"" + $child + "\" asks=\"permission\" request=\"" + $request + "\">") and contains("It asks for: shell") and
        contains("echo courier-asks") and contains("The person answers it themselves: the request opens by itself in their terminal, and OpenCode shows it to them as a form in your session") and
        contains("Call courier_answer with sessionID \"" + $child + "\", requestID \"" + $request + "\" in two cases only") and
        contains("If nobody answers it in ten minutes while no terminal has this tree of sessions open") and (contains("- once:") | not))' <<<"$notice")"
    check "and that it is settled, once, naming the request and the answer" \
      "$(notices_with "$parent" answered | jq -r --arg request "$request" --arg reply "$([ "$mode" = isolate ] && echo reject || echo once)" \
        'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains("answered=\"" + $reply + "\"") and contains("without courier_answer"))')"
    check "both notes came with the child's report, in one turn: the parent's model replied to neither before" "$(told_with_report "$parent" "$request")"
    check "the parent's model was called once after the request, for the report" "$(woken_once "$parent" "$asked_requests")"
    check "and replied once" \
      "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "assistant") | [.content[]? | select(.type == "text") | .text] | join("") | select(test("PARENT (WOKE|SETTLED)"))] | length == 1')"
  done
  answered=$(prompt_in "$parent" "COURIER-ANSWER once" | tool_state courier_answer)
  check "a late courier_answer passes nothing on" \
    "$(jq -r '.status == "completed" and .metadata.metadata.answered == false and (.output | contains("is pending in this OpenCode server") and contains("another OpenCode server on the same data directory"))' <<<"$answered")"
}

COURIER_TOOLS='[.tools[] | select(type == "string" and startswith("courier_"))]'
LEAF_LIST='["courier_cancel", "courier_later", "courier_send", "courier_tree"]'
LEAF_TOOLS="(($COURIER_TOOLS | sort) == $LEAF_LIST)"
ALL_TOOLS="(($COURIER_TOOLS | length) == 8)"
run_depth() {
  scenario "a leaf at maxDepth sees four of the courier's tools, and is refused when it calls courier_spawn anyway"
  child_delay 1000
  out=$(prompt "COURIER-DEPTH")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the leaf without the tool was told it is not available" \
    "$(has_text "$middle" "Tool is not available for this request: courier_spawn" 60)"
  check "a leaf that called courier_stop was told it is not available either (#633)" \
    "$(has_text "$middle" "Tool is not available for this request: courier_stop" 60)"
  check "the leaf that called it anyway was refused by courier_spawn, naming maxDepth" \
    "$(has_text "$middle" "Not started: this session is at depth 2 of its session tree, and the tree goes at most 2 deep (maxDepth)" 60)"
  leaves=$(jq -sc '[.[] | select(.reply.args.task? == "CHILD-TOO-DEEP") | .session] | unique' <(model_log))
  check "two leaves tried" "$(jq -r 'length == 2' <<<"$leaves")"
  check "the root was told once that the child in between ended without a report, once its leaves had reported" \
    "$(has_text "$root" "PARENT TOLD SILENT" 60 >/dev/null; turn_ended "$middle"; end_handled "$middle" "$root" && notices_with "$root" ended | jq -r --arg middle "$middle" 'length == 1 and (.[0] | contains("<courier from=\"" + $middle + "\" ended="))' || echo false)"
  check "every request of a leaf was named a leaf, and the courier's hook left it courier_send, courier_tree, courier_later and courier_cancel alone (#633)" \
    "$(jq -sr --argjson leaves "$leaves" '[.[] | select(.type == "probe.context" and (.sessionID | IN($leaves[])))]
      | length > 0 and all(.role == "leaf" and '"$LEAF_TOOLS"')' <(probe_log))"
  check "the model saw those four in every request of a leaf, and courier_spawn beside them only where the probe put it back (#633)" \
    "$(jq -sr --argjson leaves "$leaves" '[.[] | select((.session | IN($leaves[])) and (.tools | length > 0))]
      | length > 0 and all(('"$COURIER_TOOLS"' - ["courier_spawn"] | sort) == '"$LEAF_LIST"')' <(model_log))"
  check "the model saw no courier_spawn in a leaf's tool list unless the probe put it back" \
    "$(jq -sr --argjson leaves "$leaves" '[.[] | select((.session | IN($leaves[])) and (.tools | length > 0))] | group_by(.session)
      | map(any(.tools | index("courier_spawn"))) | sort == [false, true]' <(model_log))"
  check "the child in between is named by its depth, with all eight tools" \
    "$(jq -sr --arg middle "$middle" '[.[] | select(.session == $middle and (.tools | length > 0))] | length > 0 and all(.role == "depth" and (.tools | index("courier_spawn")) and '"$ALL_TOOLS"')' <(model_log))"
  check "the root had all eight tools on every request, before its first spawn and after (#633)" \
    "$(jq -sr --arg root "$root" '[.[] | select(.session == $root and (.tools | length > 0))] | length > 1 and all('"$ALL_TOOLS"')' <(model_log))"
  check "the root had no role line until it had started a child, then was named the top of the tree" \
    "$(jq -sr --arg root "$root" '[.[] | select(.session == $root and (.tools | length > 0)) | .role] | index("top") as $i
      | $i > 0 and (.[:$i] | all(. == null)) and (.[$i:] | all(. == "top"))' <(model_log))"
  check "a leaf that has reported reads as finished and owes no report, so it no longer counts against the limits" \
    "$(for _ in $(seq 1 30); do leaf=$(jq -r '.[0]' <<<"$leaves"); [ "$(finished "$leaf")" = true ] && [ "$(reported "$leaf")" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  leaf=$(jq -r '.[0]' <<<"$leaves")
  check "deleting the session in between forgets the report state of the leaf that reported to it" \
    "$([ -n "$(kv get "report/$leaf/settled")" ] &&
      [[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$middle") == 20* ]] &&
      for _ in $(seq 1 20); do [ -z "$(kv get "report/$leaf/prompt")$(kv get "report/$leaf/settled")" ] && { echo true; exit; }; sleep 1; done; echo false)"
}

entry_of() {
  api "experimental/session/$1/instructions/entries" | jq -r --arg key "$2" '(.data // .) | .[]? | select(.key == $key) | .value'
}
role_entry_of() {
  local value
  value=$(entry_of "$1" role)
  [ -n "$value" ] || echo "role_entry_of $1: no role entry in: $(api "experimental/session/$1/instructions/entries")" >&2
  printf '%s' "$value"
}
instruction_updates() { api "session/$1/message" | jq -c '[.data[] | select(.type == "system" and (.description | startswith("Instructions updated: "))) | .description]'; }
run_role_entry() {
  scenario "the role part rides in each spawned session's role entry, which a compaction keeps, and a root gets its own (#384)"
  child_delay 1000
  out=$(prompt "COURIER-ROLE")
  role_root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  role_mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session's report woke the root" "$(has_text "$role_root" "ROOT WOKE" 90)"
  role_leaf=$(texts "$role_mid" | sed -n 's/.*Started session \(ses_[A-Za-z0-9]*\) in .*/\1/p' | head -1)
  check "the middle session started a leaf" "$([ -n "$role_leaf" ] && echo true || echo false)"
  check "each session's role entry names its place: the top of the tree, depth 1, leaf at depth 2" \
    "$([[ $(role_entry_of "$role_root") == "opencode-courier role: top of the session tree"* &&
      $(role_entry_of "$role_mid") == "opencode-courier role: depth 1 of at most 2"* &&
      $(role_entry_of "$role_leaf") == "opencode-courier role: leaf, at depth 2"* ]] && echo true || echo false)"
  check "every request of the middle session and the leaf carried the role in the entry's block, none in a part of the hook's" \
    "$(jq -sr --arg mid "$role_mid" --arg leaf "$role_leaf" '[.[] | select((.session == $mid or .session == $leaf) and (.tools | length > 0))]
      | length >= 3 and all(.roleEntry and (.rolePart | not))' <(model_log))"
  check "every request of the leaf named it a leaf, with four of the courier's tools, and the hook saw the role too" \
    "$(jq -sr --arg leaf "$role_leaf" '[.[] | select(.session == $leaf and (.tools | length > 0))]
      | length > 0 and all(.role == "leaf" and '"$LEAF_TOOLS"')' <(model_log) |
      grep -qx true && jq -sr --arg leaf "$role_leaf" '[.[] | select(.type == "probe.context" and .sessionID == $leaf)] | length > 0 and all(.role == "leaf")' <(probe_log) | grep -qx true && echo true || echo false)"
  check "the root had no role line, in a part or an entry, until it had started a child, then was named the top of the tree by its entry alone" \
    "$(jq -sr --arg root "$role_root" '[.[] | select(.session == $root and (.tools | length > 0))] | (map(.role) | index("top")) as $i
      | $i > 0 and (.[:$i] | all(.role == null and (.rolePart | not) and (.roleEntry | not))) and (.[$i:] | all(.role == "top" and .roleEntry and (.rolePart | not)))' <(model_log))"
  echo "  instruction updates in the root's transcript: $(instruction_updates "$role_root")"
  check "the root's transcript shows its entries' arrival as system messages, Instructions updated: api/…, one naming the role" \
    "$(instruction_updates "$role_root" | jq -r 'length >= 1 and any(contains("api/role"))')"
  turn_ended "$role_leaf"
  api_post "session/$role_leaf/compact" '{}' >/dev/null
  check "the leaf's compaction completed" \
    "$(for _ in $(seq 1 60); do [ "$(api "session/$role_leaf/message" | jq -r '[.data[] | select(.type == "compaction" and .status == "completed")] | length > 0')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  prompt_in "$role_leaf" "CHILD-ROLE-AGAIN" >/dev/null
  check "after the compaction the leaf still has its entry, and its request named it a leaf through the block, with the same four tools" \
    "$([[ $(role_entry_of "$role_leaf") == "opencode-courier role: leaf"* ]] && jq -sr --arg leaf "$role_leaf" '[.[] | select(.session == $leaf and (.tools | length > 0))]
      | last | .role == "leaf" and .roleEntry and (.rolePart | not) and '"$LEAF_TOOLS"' and (.reply.text == "LEAF AGAIN")' <(model_log))"
}

fork_of() { api_post "session/$1/fork" '{}' | jq -r '(.data // .).id // empty'; }
system_hashes() { jq -sc --arg session "$1" '[.[] | select(.session == $session and (.tools | length > 0)) | .systemHash] | unique' <(model_log); }
run_fork() {
  scenario "a fork of a session in a tree is told that courier did not start it, loses its role and standing entries and reports to no one (#602)"
  child_delay 1000
  out=$(prompt "COURIER-ROLE")
  fork_root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  fork_mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session's report woke the root" "$(has_text "$fork_root" "ROOT WOKE" 90)"
  fork_leaf=$(texts "$fork_mid" | sed -n 's/.*Started session \(ses_[A-Za-z0-9]*\) in .*/\1/p' | head -1)
  turn_ended "$fork_root"
  turn_ended "$fork_mid"
  turn_ended "$fork_leaf"
  check "before the fork the middle session holds its role and standing entries, and the leaf its role" \
    "$([[ $(entry_of "$fork_mid" role) == "opencode-courier role: depth "* && $(entry_of "$fork_mid" standing) == "opencode-courier standing:"* &&
      $(entry_of "$fork_leaf" role) == "opencode-courier role: leaf"* ]] && echo true || echo false)"
  root_before=$(api "session/$fork_root/message" | jq -c '[.data[].id]')
  mid_before=$(api "session/$fork_mid/message" | jq -c '[.data[].id]')
  leaf_before=$(api "session/$fork_leaf/message" | jq -c '[.data[].id]')
  leaf_fork=$(fork_of "$fork_leaf")
  mid_fork=$(fork_of "$fork_mid")
  check "OpenCode forked the leaf and the middle session" "$([ -n "$leaf_fork" ] && [ -n "$mid_fork" ] && echo true || echo false)"
  check "the forks are copies: each names its original, and the leaf's fork carries the courier metadata of the leaf" \
    "$([ "$(session_info "$leaf_fork" | jq -r '.fork.sessionID')" = "$fork_leaf" ] && [ "$(session_info "$mid_fork" | jq -r '.fork.sessionID')" = "$fork_mid" ] &&
      [ "$(session_info "$leaf_fork" | jq -r '.metadata.courier.parentID')" = "$fork_mid" ] && echo true || echo false)"
  check "the leaf's fork holds no role entry and the middle session's fork neither role nor standing, while the originals keep theirs" \
    "$(for _ in $(seq 1 20); do
      [ -z "$(entry_of "$leaf_fork" role)$(entry_of "$mid_fork" role)$(entry_of "$mid_fork" standing)" ] &&
        [[ $(entry_of "$fork_leaf" role) == "opencode-courier role: leaf"* && $(entry_of "$fork_mid" role) == "opencode-courier role: depth "* &&
          $(entry_of "$fork_mid" standing) == "opencode-courier standing:"* ]] && { echo true; exit; }
      sleep 1
    done; echo false)"
  check "no fork has a roster entry" "$([ -z "$(indexed_under "$leaf_fork")$(indexed_under "$mid_fork")" ] && echo true || echo false)"
  prompt_in "$leaf_fork" "CHILD-ROLE-AGAIN" >/dev/null
  prompt_in "$mid_fork" "CHILD-ROLE-AGAIN" >/dev/null
  echo "  the leaf's fork was told: $(notices_with "$leaf_fork" notice)"
  echo "  OpenCode's own fork notices in the leaf's fork: $(api "session/$leaf_fork/message" | jq -r '[.data[] | select(.type == "synthetic" and (.text | startswith("<fork-notice>")))] | length')"
  check "the leaf's fork holds one courier fork notice, which names the leaf and tells it to send the leaf's parent nothing" \
    "$(notices_with "$leaf_fork" notice | jq -r --arg leaf "$fork_leaf" --arg mid "$fork_mid" 'length == 1 and (.[0] | startswith("<courier from=\"courier\" notice=\"fork\" of=\"" + $leaf + "\">") and
      contains("Courier did not start this fork.") and contains("send session " + $mid + " nothing with courier_send") and (contains("courier_tree lists none") | not))')"
  check "the middle session's fork holds one, which says the brief is the middle session's and its children report to it" \
    "$(notices_with "$mid_fork" notice | jq -r --arg mid "$fork_mid" --arg root "$fork_root" 'length == 1 and (.[0] | contains(" of=\"" + $mid + "\"") and
      contains("The brief above from session " + $root + " is the assignment of session " + $mid) and contains("are the children of session " + $mid))')"
  echo "  instruction updates in the forks: leaf $(instruction_updates "$leaf_fork"), middle $(instruction_updates "$mid_fork")"
  check "each fork's transcript gained one update for its removed entries, api/role for the leaf's and api/role, api/standing beside the copied ones for the middle session's" \
    "$([ "$(instruction_updates "$leaf_fork")" = '["Instructions updated: api/role"]' ] &&
      [ "$(instruction_updates "$mid_fork" | jq -r '[.[] | select(contains("api/role"))] == ["Instructions updated: api/role, api/standing"]')" = true ] &&
      [ "$(instruction_updates "$fork_mid" | jq -r 'any(contains("api/role")) | not')" = true ] && echo true || echo false)"
  echo "  system prompt hashes: leaf $(system_hashes "$fork_leaf"), its fork $(system_hashes "$leaf_fork"); middle $(system_hashes "$fork_mid"), its fork $(system_hashes "$mid_fork")"
  check "the leaf's fork answered as a top session: all eight tools where the leaf had four, no role part of the hook's, and the system prompt of the leaf byte for byte" \
    "$(jq -sr --arg fork "$leaf_fork" '[.[] | select(.session == $fork and (.tools | length > 0))] | length > 0 and
      all((.tools | index("courier_spawn")) and '"$ALL_TOOLS"' and (.rolePart | not) and .roleEntry and .reply.text == "LEAF AGAIN")' <(model_log) | grep -qx true &&
      jq -sr --arg leaf "$fork_leaf" '[.[] | select(.session == $leaf and (.tools | length > 0))] | length > 0 and all('"$LEAF_TOOLS"')' <(model_log) | grep -qx true &&
      [ "$(system_hashes "$leaf_fork")" = "$(system_hashes "$fork_leaf")" ] && [ "$(system_hashes "$leaf_fork" | jq -r 'length')" = 1 ] && echo true || echo false)"
  check "the middle session's fork answered too, with all eight tools and no role part of the hook's" \
    "$(jq -sr --arg fork "$mid_fork" '[.[] | select(.session == $fork and (.tools | length > 0))] | length > 0 and all((.tools | index("courier_spawn")) and '"$ALL_TOOLS"' and (.rolePart | not) and .reply.text == "LEAF AGAIN")' <(model_log))"
  turn_ended "$leaf_fork"
  turn_ended "$mid_fork"
  check "the root, the middle session and the leaf got nothing from the forks, and the forks called no tool, so sent nothing with courier_send" \
    "$([ "$(api "session/$fork_root/message" | jq -c '[.data[].id]')" = "$root_before" ] && [ "$(api "session/$fork_mid/message" | jq -c '[.data[].id]')" = "$mid_before" ] &&
      [ "$(api "session/$fork_leaf/message" | jq -c '[.data[].id]')" = "$leaf_before" ] &&
      [ "$(jq -sr --arg a "$leaf_fork" --arg b "$mid_fork" '[.[] | select((.session == $a or .session == $b) and .reply.tool != null)] | length' <(model_log))" = 0 ] && echo true || echo false)"
}

run_entries() {
  scenario "a parent carries the standing of the sessions it started in a standing entry, kept current, removed with its last child, and no lessons entry (#384)"
  child_delay 6000
  out=$(prompt "COURIER-PAIR")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  members=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.status == "completed") | .metadata.metadata.sessionID')
  first=$(head -1 <<<"$members")
  second=$(tail -1 <<<"$members")
  standing=$(entry_of "$parent" standing)
  check "once the spawns were done, the parent's standing listed both children working, and nothing after the state" \
    "$([[ $standing == "opencode-courier standing: "*"a report or a notice still reaches you as a message."* && $standing == *"- $first \"Report back to your parent.\": working"* && $standing == *"- $second \"Report back to your parent.\": working"* && $standing != *group* ]] && echo true || echo false)"
  check "the parent's reply after the spawns was asked with the standing in an update, no look needed" \
    "$(jq -sr --arg parent "$parent" '[.[] | select(.session == $parent and (.tools | length > 0))] | length >= 2 and (.[1] | .standingEntry) and (.[0] | .standingEntry | not)' <(model_log))"
  check "the reports woke the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 60)" ] && echo true || echo false)"
  check "then the standing read both as reported done" \
    "$(for _ in $(seq 1 15); do standing=$(entry_of "$parent" standing); [[ $standing == *"- $first \"Report back to your parent.\": reported done"* && $standing == *"- $second \"Report back to your parent.\": reported done"* && $standing != *group* ]] && { echo true; exit; }; sleep 1; done; echo false)"
  check "every announcement in the parent's transcript named the standing, and the woken request carried it" \
    "$(instruction_updates "$parent" | jq -r 'length >= 2 and all(contains("api/standing"))' | grep -qx true && jq -sr --arg parent "$parent" '[.[] | select(.session == $parent and (.tools | length > 0))] | last | .standingEntry' <(model_log))"
  check "the parent's announcements named its role and its standing, and none named lessons" \
    "$(instruction_updates "$parent" | jq -r '(join(" ") | contains("api/role") and contains("api/standing")) and all(contains("api/lessons") | not)')"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $first" | tool_state courier_cleanup)
  check "courier_cleanup dropped the first child, and the standing lists the second alone" \
    "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "forgotten"' <<<"$cleaned" | grep -qx true && standing=$(entry_of "$parent" standing) && [[ $standing == *"- $second "* && $standing != *"- $first "* ]] && echo true || echo false)"
  prompt_in "$parent" "COURIER-CLEANUP $second" >/dev/null
  check "dropping the last one removed the standing entry" "$([ -z "$(entry_of "$parent" standing)" ] && [[ $(entry_of "$parent" role) == "opencode-courier role: top of the session tree"* ]] && echo true || echo false)"
  check "the parent and its children were given no lessons entry" "$(for id in "$parent" "$first" "$second"; do [ -z "$(entry_of "$id" lessons)" ] || { echo false; exit; }; done; echo true)"
  child_delay 0
}

run_spawn_model() {
  scenario "a child runs on the model and variant its parent names, and the roster says so (#359)"
  child_delay 1000
  out=$(prompt "COURIER-MODEL mock/other high")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "courier_spawn completed, naming the model and variant in its result" \
    "$(tool_state courier_spawn <<<"$out" | jq -r '.status == "completed" and (.output | contains(", on mock/other#high."))')"
  check "the session was created on that model and variant" \
    "$(session_info "$child" | jq -r '.model.providerID == "mock" and .model.id == "other" and .model.variant == "high"')"
  check "the child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
  check "every reply of the child came from that model at that variant" \
    "$(api "session/$child/message" | jq -r '[.data[] | select(.type == "assistant") | .model] | length > 0 and all(.id == "other" and .variant == "high")')"
  check "and every request of the child asked the provider for that model with the variant's reasoning effort" \
    "$(jq -sr --arg child "$child" '[.[] | select(.session == $child)] | length > 0 and all(.options.model == "other" and .options.reasoning_effort == "high")' <(model_log))"
  check "the roster names the model, which the tree panel's row shows" "$(kv get "roster/$parent/$child" | jq -r '.model == "mock/other#high"')"
  check "courier_tree lists it with the model" "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree |
    jq -r --arg child "$child" '.status == "completed" and any(.metadata.metadata.sessions[]; .sessionID == $child and .model == "mock/other#high")')"

  scenario "a variant alone applies to the parent's own model"
  child_delay 1000
  out=$(prompt "COURIER-MODEL - low")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the session was created on the parent's model at the variant" \
    "$(session_info "$child" | jq -r '.model.providerID == "mock" and .model.id == "chat" and .model.variant == "low"')"
  check "the child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
  check "its requests carried the variant's reasoning effort" \
    "$(jq -sr --arg child "$child" '[.[] | select(.session == $child)] | length > 0 and all(.options.model == "chat" and .options.reasoning_effort == "low")' <(model_log))"
  check "the roster names the parent's model with the variant" "$(kv get "roster/$parent/$child" | jq -r '.model == "mock/chat#low"')"
  out=$(prompt "COURIER-TEST")
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "a child on its parent's model and variant records none" \
    "$(tool_state courier_spawn <<<"$out" | jq -r '.status == "completed" and (.output | contains(", on ") | not) and (.metadata.metadata | has("model") | not)')"
  check "and is started on OpenCode's default, which its parent, started with no model of its own, runs on" \
    "$(session_info "$child" | jq -r '.model.providerID == "mock" and .model.id == "chat"')"

  scenario "a model OpenCode does not list, a variant the model has not, or a name that is not provider/model is refused, and nothing is started"
  child_delay 1000
  out=$(prompt "COURIER-MODEL mock/nope high")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "an unknown model is refused, naming the provider's models" \
    "$(tool_state courier_spawn <<<"$out" | jq -r '.status == "error" and (.error | contains("lists no model mock/nope here") and contains("The models of mock here are chat, other"))')"
  check "an unknown variant is refused, naming the model's variants" \
    "$(prompt "COURIER-MODEL mock/other huge" | tool_state courier_spawn | jq -r '.status == "error" and (.error | contains("mock/other has no variant \"huge\"") and contains("Its variants are low, medium, high and default"))')"
  check "a name without a provider is refused, saying the form" \
    "$(prompt "COURIER-MODEL other -" | tool_state courier_spawn | jq -r '.status == "error" and (.error | contains("model must be provider/model"))')"
  check "no session was started under the parent" "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree | jq -r '.status == "completed" and (.metadata.metadata.sessions | length == 0)')"

  scenario "a parent started with no model of its own keeps the model it ran on when the default changes, and so does its child"
  out=$(prompt "COURIER-TREE-OF ses_missing")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "the parent names no model and ran on the default, mock/chat" \
    "$([ "$(session_info "$parent" | jq -r '.model == null')" = true ] &&
      [ "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "assistant") | .model.id] | length > 0 and all(. == "chat")')" = true ] && echo true || echo false)"
  stop_server
  jq '.model = "mock/other"' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "default mock/other"
  start_server
  child_delay 1000
  out=$(prompt_in "$parent" "COURIER-TEST")
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "with the default now mock/other, the parent's new turn still ran on mock/chat" \
    "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "assistant") | .model.id] | length > 0 and all(. == "chat")')"
  check "and its child was started on mock/chat, not the new default" \
    "$(session_info "$child" | jq -r '.model.providerID == "mock" and .model.id == "chat"')"
  check "the child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
  stop_server
  jq '.model = "mock/chat"' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "default mock/chat"
  start_server
}

run_answer() {
  scenario "the person tells the top session to allow a request: its courier_answer once is held until they confirm it in OpenCode's prompt there"
  ask_permission ""
  api_prompt "$parent" "COURIER-ANSWER once"
  own=$(own_request "$parent" "$request" 30)
  check "OpenCode asks the person in the parent's session, bound to the child's request and the courier_answer call"   "$([ -n "$own" ] && api "session/$parent/permission" | jq -r --arg own "$own" --arg child "$child" '.data[] | select(.id == $own) |
      .sessionID != $child and .action == "shell" and .resources == ["echo courier-asks"] and ((.save // []) | length == 0) and
      .metadata.from == $child and .source.type == "tool" and (.source.messageID | startswith("msg"))' || echo false)"
  check "the child's request still waits" "$(api "session/$child/permission" | jq -r --arg request "$request" '[.data[].id] | index($request) != null')"
  check "and courier_answer has not returned" "$(answer_state "$parent" | jq -r '.status == "running"')"
  check "the person allows it in the parent's prompt" "$([ "$(person "session/$parent/permission/$own/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "courier_answer then passed once on" \
    "$(for _ in $(seq 1 30); do s=$(answer_state "$parent"); [ "$(jq -r '.status == "completed"' <<<"$s")" = true ] && { jq -r '.metadata.answered == true and ([.content[].text] | join("") | contains("Allowed in your session"))' <<<"$s"; exit; }; sleep 1; done; echo false)"
  check "the child's command ran, and it reported back" \
    "$(has_text "$parent" "CHILD DONE shell" 45 >/dev/null; api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("") | contains("courier-asks") and (contains("Refused") | not)')"
  check "the parent was told nothing about its own request" \
    "$([ "$(notices_with "$parent" answered | jq length)" = 0 ] && [ "$(notices_with "$parent" asks | jq length)" = 1 ] && echo true || echo false)"

  scenario "the person refuses the parent's prompt with a reason: courier_answer fails with it, and the child's request is refused with the same reason"
  ask_permission ""
  api_prompt "$parent" "COURIER-ANSWER once"
  own=$(own_request "$parent" "$request" 30)
  check "the person rejects it in the parent's prompt, with a reason" \
    "$([ -n "$own" ] && [ "$(person "session/$parent/permission/$own/reply" '{"decision":"reject","message":"Not here"}')" = 204 ] && echo true || echo false)"
  check "courier_answer failed with the reason, and the parent carried on" \
    "$(has_text "$parent" "TOOL DONE courier_answer" 45 >/dev/null; answer_state "$parent" | jq -r '.status == "error" and (.error.message | contains("not allowed in your session (Not here)") and contains("passed on with that reason"))')"
  check "and the parent's model read the reason in courier_answer's result" \
    "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "assistant") | .content[]? | .text? // empty |
      select(startswith("TOOL DONE courier_answer"))] | any(contains("not allowed in your session (Not here)"))')"
  check "the child's call was refused with it, and the child carried on and reported back" \
    "$(has_text "$parent" "CHILD DONE shell" 45 >/dev/null; report=$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")');
      [[ $report == *'"error"'* && $report != *"exited with code"* ]] && echo true || echo false)"
  check "the request is settled in the child's session" "$(api "session/$child/permission" | jq -r --arg request "$request" '[.data[].id] | index($request) == null')"
  check "and the parent was told nothing stale" "$([ "$(notices_with "$parent" answered | jq length)" = 0 ] && echo true || echo false)"

  scenario "a plain rejection of the parent's prompt ends the parent's step, and the child's request waits on"
  ask_permission ""
  api_prompt "$parent" "COURIER-ANSWER once"
  own=$(own_request "$parent" "$request" 30)
  check "the person rejects it in the parent's prompt, without a reason" \
    "$([ -n "$own" ] && [ "$(person "session/$parent/permission/$own/reply" '{"decision":"reject"}')" = 204 ] && echo true || echo false)"
  check "the parent's call ended on the decline, as its own tool call would" \
    "$(for _ in $(seq 1 30); do [ "$(answer_state "$parent" | jq -r '.status == "error"')" = true ] && break; sleep 1; done
      answer_state "$parent" | jq -r '.status == "error" and .error.type == "aborted" and (.error.message | contains("declined"))')"
  check "the child's request still waits" "$(api "session/$child/permission" | jq -r --arg request "$request" '[.data[].id] | index($request) != null')"
  check "the person answers it in the child's session, and the child carries on" \
    "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && [ "$(has_text "$parent" "CHILD DONE shell" 45)" = true ] && echo true || echo false)"
  check "which the parent was told once, and its model got no courier_answer result meanwhile" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; [ "$(notices_with "$parent" answered | jq -r 'length == 1 and (.[0] | contains("answered=\"once\""))')" = true ] &&
      ! texts "$parent" | grep -qF "TOOL DONE courier_answer" && echo true || echo false)"

  scenario "the top session's model refuses a request with a reason: courier_answer reject passes it on, and the child carries on"
  ask_permission ""
  answered=$(prompt_in "$parent" "COURIER-ANSWER reject Not in this project" | tool_state courier_answer)
  check "courier_answer passed reject on, with no prompt of OpenCode's" \
    "$(jq -r '.status == "completed" and .metadata.metadata.answered == true and .metadata.metadata.reply == "reject" and (.output | contains("Passed on reject"))' <<<"$answered")"
  check "the child's call was refused with the reason, and the child carried on and reported back" \
    "$(has_text "$parent" "CHILD DONE shell" 45 >/dev/null; report=$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")');
      [[ $report == *"Not in this project"* && $report != *"exited with code"* ]] && echo true || echo false)"
  check "the request is settled in the child's session" "$(api "session/$child/permission" | jq -r --arg request "$request" '[.data[].id] | index($request) == null')"
  check "and the parent was told nothing stale" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; [ "$(notices_with "$parent" answered | jq length)" = 0 ] && [ "$(notices_with "$parent" asks | jq length)" = 1 ] && echo true || echo false)"
}


run_search() {
  scenario "a child's web search asks for a provider with a form: the parent is told, and told when it is answered"
  out=$(prompt "COURIER-SEARCH")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  first=$(form_of "$child" "" 45)
  check "the child shows OpenCode's web search form" "$([ -n "$first" ] && echo true || echo false)"
  check "the parent was told" "$(has_text "$parent" "PARENT TOLD FORM $first" 45)"
  check "once, with the form's choices, that only the person can answer, and that the choice is for every session" \
    "$(notices_with "$parent" asks | jq -r --arg child "$child" --arg form "$first" 'length == 1 and (.[0] |
    contains("<courier from=\"" + $child + "\" asks=\"form\" form=\"" + $form + "\" kind=\"websearch.provider\">") and
    contains("shows a form, \"Web Search\"") and contains("- Choose another provider") and contains("- Disable web search") and
    contains("only the person you are working with can, in session " + $child) and contains("no session is asked again"))')"
  child_title=$(api "session/$child" | jq -r '.data.title // empty')
  check "the form's line names the child by its title" "$([ -n "$child_title" ] &&
    jq -e --arg line "$child_title shows a form" 'index($line) != null' <<<"$(descriptions_with "$parent" asks)" >/dev/null && echo true || echo false)"
  check "the person picks another provider in the child's session" \
    "$([ "$(person "session/$child/form/$first/reply" '{"answer":{"choice":"choose"}}')" = 204 ] && echo true || echo false)"
  second=$(form_of "$child" "$first" 30)
  check "OpenCode asks which provider, in a second form" "$([ -n "$second" ] && echo true || echo false)"
  check "the parent was told the first is answered" "$(has_text "$parent" "settled=\"answered\" form=\"$first\"" 30)"
  check "and about the second" "$(has_text "$parent" "asks=\"form\" form=\"$second\"" 30)"
  check "the person picks the stand-in provider" \
    "$([ "$(person "session/$child/form/$second/reply" '{"answer":{"provider":"courier-search"}}')" = 204 ] && echo true || echo false)"
  check "the child's search ran on it, and the child reported back" "$(has_text "$parent" "COURIER SEARCH RESULT" 45)"
  check "each form was told once, and settled once" \
    "$([ "$(notices_with "$parent" asks | jq length)" = 2 ] && [ "$(notices_with "$parent" settled | jq length)" = 2 ] && echo true || echo false)"
}

question_notes() {
  local asked settled
  asked=$(notices_with "$1" asks | jq -r --arg child "$2" --arg request "$3" 'length == 1 and (.[0] |
    contains("<courier from=\"" + $child + "\" asks=\"question\" request=\"" + $request + "\">") and contains("Which greeting?") and contains("- Hi: Say Hi") and
    contains("The person answers it themselves: the question opens by itself in their terminal, and OpenCode shows it to them as a form in your session") and contains("do not ask them again with your question tool") and
    contains("requestID \"" + $request + "\" and answers") and (contains("{\"questions\"") | not))')
  settled=$(notices_with "$1" answered | jq -r --arg request "$3" --arg how "$4" 'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains($how))')
  [ "$asked" = true ] && [ "$settled" = true ] && echo true || echo false
}

run_questions() {
  scenario "a child's question is the person's to answer, and the top session's model has no turn before or after"
  ask_question COURIER-QUESTION
  request=$(question_of "$child")
  check "the asks list the question" "$([[ $request == question_* ]] && echo true || echo false)"
  check "courier_tree shows the child waiting on it" "$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree |
    jq -r --arg request "$request" '.status == "completed" and (.output | contains($request) and contains("\"type\": \"question\""))')"
  check "the person answers the child's question" "$([ "$(answer_question "$child" "$request" '[["Hi"]]')" = '{"answered":true,"by":"result"}' ] && echo true || echo false)"
  check "the child carried on with it and reported back, which woke the parent" \
    "$([ "$(has_text "$parent" 'CHILD GOT [["Hi"]]' 45)" = true ] && [ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the child's question is no longer shown" "$([ "$(forms_of "$child")" = 0 ] && echo true || echo false)"
  check "the child's call returned OpenCode's own result for the answer, as when the person answers in its session" \
    "$(question_call "$child" | jq -r '.status == "completed" and .metadata.answers == [["Hi"]] and (.metadata | has("relayed") | not) and
      (.content[0].text | startswith("User has answered your questions: \"Which greeting?\"=\"Hi\"."))')"
  check "the parent was told of the question once, and once that the person answered it" \
    "$(question_notes "$parent" "$child" "$request" 'was answered by the person (User has answered your questions: "Which greeting?"="Hi"')"
  check "both notes came with the child's report, in one turn: the parent's model replied to neither before" "$(told_with_report "$parent" "$request" "CHILD GOT")"
  check "the parent's model was called once after the question, for the report" "$(woken_once "$parent" "$asked_requests")"

  scenario "a multi-select question"
  ask_question COURIER-QUESTION-MULTI
  request=$(question_of "$child")
  check "the asks list it as one" "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r --arg request "$request" '[.output.questions[] | select(.requestID == $request) | .questions[0].multiple] == [true]')"
  check "the person picks two" "$([ "$(answer_question "$child" "$request" '[["Hello","Hey"]]')" = '{"answered":true,"by":"result"}' ] && echo true || echo false)"
  check "the child got both" "$(has_text "$parent" 'CHILD GOT [["Hello","Hey"]]' 45)"

  scenario "an isolated child's question, answered with the person's own text"
  ask_question "COURIER-QUESTION isolate"
  request=$(question_of "$child")
  check "the person types an answer of their own" "$([ "$(answer_question "$child" "$request" '[["Something else"]]')" = '{"answered":true,"by":"result"}' ] && echo true || echo false)"
  check "the child got it" "$(has_text "$parent" 'CHILD GOT [["Something else"]]' 45)"
  check "the child's question is no longer shown" "$([ "$(forms_of "$child")" = 0 ] && echo true || echo false)"

  scenario "the person answers in the child's own session"
  ask_question COURIER-QUESTION
  request=$(question_of "$child")
  check "the person answers in the child's session" "$(answer_form "$child" "$child_form" '"Hey"')"
  check "the child carried on with the answer, which woke the parent" \
    "$([ "$(has_text "$parent" 'CHILD GOT [["Hey"]]' 45)" = true ] && [ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the parent was told of the question once, and once that it was answered in its own session" \
    "$(question_notes "$parent" "$child" "$request" 'was answered in its own session (User has answered your questions: "Which greeting?"="Hey"')"
  check "both notes came with the child's report, in one turn" "$(told_with_report "$parent" "$request" "CHILD GOT")"
  check "the parent's model was called once after the question, for the report" "$(woken_once "$parent" "$asked_requests")"
  check "and the asks no longer list it" "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r '.output.questions == []')"

  scenario "the person tells the top session their answer in the chat: courier_answer passes it on"
  ask_question COURIER-QUESTION
  answered=$(prompt_in "$parent" "COURIER-ANSWER-QUESTION Hello" | tool_state courier_answer)
  check "courier_answer passed the answer on" \
    "$(jq -r '.status == "completed" and .metadata.metadata.answered == true and .metadata.metadata.by == "result" and (.output | contains("Passed the answers to question"))' <<<"$answered")"
  check "the child got it and reported back" "$(has_text "$parent" 'CHILD GOT [["Hello"]]' 45)"
  check "the child's question is no longer shown" "$([ "$(forms_of "$child")" = 0 ] && echo true || echo false)"
  check "and the parent was told nothing stale" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; [ "$(notices_with "$parent" answered | jq length)" = 0 ] && [ "$(notices_with "$parent" asks | jq length)" = 1 ] && echo true || echo false)"
}

run_questions_more() {
  scenario "the person dismisses the question in the child's session"
  ask_question COURIER-QUESTION
  request=$(question_of "$child")
  check "dismissed in the child's session" "$([ "$(dismiss_form "$child" "$child_form")" = 204 ] && echo true || echo false)"
  check "which ends the child's turn, so the parent is woken" "$([ -n "$(reply_time "$parent" "PARENT SETTLED" 45)" ] && echo true || echo false)"
  check "with the question and that it was dismissed, each once" \
    "$(question_notes "$parent" "$child" "$request" "was dismissed in its own session, without an answer")"
  check "the note says the session's turn ended" "$(notices_with "$parent" answered | jq -r '.[0] // "" | contains("answered=\"dismissed\"") and contains("That ends the session") and contains("message it with courier_send")')"
  check "and the asks no longer list it" "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r '.output.questions == []')"
  check "nor was it told as cut off" "$(notices_with "$parent" stopped | jq -r 'length == 0')"

  scenario "the child's turn is stopped while its question is open: the question stays the person's to answer, and their answer reaches it as a message"
  ask_question COURIER-QUESTION
  request=$(question_of "$child")
  check "the child's turn is interrupted" "$([[ $(person "session/$child/interrupt") == 20* ]] && echo true || echo false)"
  check "the child's question is no longer shown" "$(for _ in $(seq 1 15); do [ "$(forms_of "$child")" = 0 ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "the asks still list it, as cut off" \
    "$(for _ in $(seq 1 15); do [ "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r --arg request "$request" '[.output.questions[] | select(.requestID == $request) | .stopped] == [true]')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "which woke nothing" "$(unwoken "$parent" "$asked_requests")"
  check "the person answers it, and the answer goes as a message" \
    "$([ "$(answer_question "$child" "$request" '[["Hello"]]')" = '{"answered":true,"by":"message"}' ] && echo true || echo false)"
  check "which woke the child, and it carried on and reported back" "$(has_text "$parent" 'CHILD GOT [["Hello"]]' 45)"
  check "the parent was told the question was cut off, and that the person answered it, with the report" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; [ "$(notices_with "$parent" stopped | jq -r --arg request "$request" 'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains("was asking the person you are working with the question below when its turn was stopped"))')" = true ] &&
      [ "$(notices_with "$parent" answered | jq -r 'length == 1 and (.[0] | contains("was answered by the person ("))')" = true ] && echo true || echo false)"
  check "the parent's model was called once after the question, for the report" "$(woken_once "$parent" "$asked_requests")"

  scenario "a question of a child's child goes to the session at the top"
  out=$(prompt "COURIER-QUESTION nested")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  asked=$(for _ in $(seq 1 60); do
    found=$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -c '.output.questions[0] // empty')
    [ -n "$found" ] && { echo "$found"; break; }
    sleep 1
  done)
  leaf=$(jq -r '.sessionID // empty' <<<"$asked")
  request=$(jq -r '.requestID // empty' <<<"$asked")
  check "the asks of the top session list the question of the child's child" \
    "$([ -n "$leaf" ] && [ "$leaf" != "$middle" ] && [ "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r --arg leaf "$leaf" --arg middle "$middle" '.output.sessions | any(.sessionID == $leaf and .parentID == $middle and .depth == 2)')" = true ] && echo true || echo false)"
  check "the session in between was told nothing of it" "$(notices_with "$middle" asks | jq -r 'length == 0')"
  check "the person answers it" "$([ "$(answer_question "$leaf" "$request" '[["Hey"]]')" = '{"answered":true,"by":"result"}' ] && echo true || echo false)"
  check "the child's child got it and reported to the session in between" "$(has_text "$middle" 'CHILD GOT [["Hey"]]' 45)"
  check "the top's notice names the session in between" \
    "$(for _ in $(seq 1 90); do [ "$(notices_with "$parent" asks | jq length)" -ge 1 ] && break; sleep 1; done
      notices_with "$parent" asks | jq -r --arg middle "$middle" '.[0] // "" | contains("which " + $middle + " started with courier_spawn")')"
}

run_restart_question() {
  scenario "a question open across a server restart"
  ask_question COURIER-QUESTION
  request=$(question_of "$child")
  stop_server
  start_server
  api "plugin?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" >/dev/null
  check "the asks still list it, as cut off" \
    "$(for _ in $(seq 1 60); do [ "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r --arg request "$request" '[.output.questions[]? | select(.requestID == $request) | .stopped] == [true]')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  again=$(top_form "$parent" "$child" 60)
  check "the top session shows the question as a form again, marked as cut off, which costs its model no call" \
    "$([ -n "$again" ] && [ "$(api "session/$parent/form" | jq -r --arg request "$request" '[.data[] | .metadata | select(.source == "courier") | [.asks, .requestID, .stopped]] == [["question", $request, true]]')" = true ] &&
      [ "$(unwoken "$parent" "$asked_requests")" = true ] && echo true || echo false)"
  check "the person answers it in that form" "$(answer_top "$parent" "$again" '{"q0":"Hello"}')"
  check "the answer went as a message: the child woke with it and carried on" "$(has_text "$parent" 'CHILD GOT [["Hello"]]' 45)"
  check "no form is left in the top session" "$(no_forms "$parent")"
  check "the parent was told the question was cut off by the restart, with the report" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; notices_with "$parent" restarted | jq -r --arg request "$request" 'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains("OpenCode restarted"))')"
  check "and not as stopped or dismissed: the shutdown's cancel of its form was told from both" \
    "$([ "$(notices_with "$parent" stopped | jq length)" = 0 ] && [ "$(notices_with "$parent" answered | jq '[.[] | select(contains("answered=\"dismissed\""))] | length')" = 0 ] && echo true || echo false)"
}

run_probe() {
  scenario "an isolated child's events reach the plugin instance of every location"
  child_delay 1000
  canonical() { node -p 'require("node:fs").realpathSync(process.argv[1])' "$1"; }
  [ -n "$(git -C "$WORK/project" worktree list --porcelain | sed -n 's/^worktree //p' | sed -n 2p)" ] || spawn_isolated
  bystander=$(git -C "$WORK/project" worktree list --porcelain | sed -n 's/^worktree //p' | sed -n 2p)
  check "a third location is open" "$([ -n "$bystander" ] &&
    bounded_run "$bystander" "hello" >/dev/null && echo true || echo false)"
  out=$(prompt "COURIER-PROBE")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  worktree=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.directory')
  check "the child runs in its own worktree" "$([[ $worktree == */worktree/* ]] && echo true || echo false)"
  request=$(request_of "$child" 45)
  check "the child asks for permission" "$([ -n "$request" ] && echo true || echo false)"
  child_title=$(api "session/$child" | jq -r '.data.title // empty')
  check "answered in the child's session" "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  child_form=$(form_of "$child" "" 45)
  check "the child asks a question" "$([ -n "$child_form" ] && echo true || echo false)"
  check "the person answers in the child's session" "$(answer_form "$child" "$child_form" '"Hey"')"
  second_child_form=$(form_of "$child" "$child_form" 45)
  check "the child asks again" "$([ -n "$second_child_form" ] && echo true || echo false)"
  second=$(question_of "$child")
  check "the second question is cancelled in the child's session with a reason, so its call fails and the child carries on" \
    "$([[ $second == question_* ]] && [ "$(dismiss_form "$child" "$second_child_form" "Not now")" = 204 ] && echo true || echo false)"
  check "the child's failure reached the parent" "$(has_text "$parent" "<courier from=\"$child\" failed=" 45)"
  check "the request's line names the child by its title" "$([ -n "$child_title" ] &&
    jq -e --arg line "$child_title asks for permission" 'index($line) != null' <<<"$(descriptions_with "$parent" asks)" >/dev/null && echo true || echo false)"
  check "and each question's line" "$([ -n "$child_title" ] &&
    jq -e --arg line "$child_title asks a question" '[.[] | select(. == $line)] | length == 2' <<<"$(descriptions_with "$parent" asks)" >/dev/null && echo true || echo false)"
  check "and the lines of what was settled say so" "$([ -n "$child_title" ] &&
    jq -e --arg permission "$child_title no longer asks for permission" --arg question "$child_title no longer asks a question" \
      'index($permission) != null and ([.[] | select(. == $question)] | length == 2)' <<<"$(descriptions_with "$parent" answered)" >/dev/null && echo true || echo false)"
  locations=$(for directory in "$WORK/project" "$worktree" ${bystander:+"$bystander"}; do canonical "$directory"; done | jq -Rsc 'split("\n") | map(select(length > 0))')
  probe_types='["permission.asked","permission.replied","form.created","form.replied","form.cancelled","session.execution.failed"]'
  read_probe() {
    local probed
    probed=$(jq -sc --arg child "$child" '(map(select(.sessionID == $child)) | first | .pid) as $pid | map(select(.pid == $pid))' <(probe_log))
    instances=$(jq -c --argjson locations "$locations" '
      [.[] | select(.type == "probe.loaded" or .type == "probe.unloaded")] | group_by(.location)
      | map(select(last.type == "probe.loaded") | .[0].location) + $locations | unique' <<<"$probed")
    delivery=$(jq -c --arg child "$child" '
      map(select(.sessionID == $child and .id != null)) | group_by(.type)
      | map({ key: .[0].type, value: (group_by(.id) | map(map(.location) | sort)) }) | from_entries' <<<"$probed")
  }
  delivered() {
    jq -r --argjson types "$probe_types" --argjson instances "$instances" \
      '. as $delivery | all($types[]; ($delivery[.] // []) | length > 0 and all(. == $instances))' <<<"$delivery"
  }
  for _ in $(seq 1 30); do read_probe; [ "$(delivered)" = true ] && break; sleep 1; done
  short() { sed "s|$(canonical "$WORK/project")|parent|g; s|$(canonical "$worktree")|child|g; ${bystander:+s|$(canonical "$bystander")|bystander|g;} s|$(canonical "$WORK")/||g"; }
  echo "  instances: $(short <<<"$instances")"
  for type in $(jq -r '.[]' <<<"$probe_types"); do
    echo "  $type, each event seen by: $(jq -c --arg type "$type" '.[$type] // []' <<<"$delivery" | short)"
    check "every instance saw each of the child's $type events once" \
      "$(jq -r --arg type "$type" --argjson instances "$instances" '(.[$type] // []) | length > 0 and all(. == $instances)' <<<"$delivery")"
  done

  scenario "the courier's instances follow only the event types its modules handle"
  check "the courier subscribes with its modules' types through every hub subscription" \
    "$(grep -qF "courier watch: following $(jq -r 'join(", ")' <<<"$COURIER_TYPES") through " "$WORK/server.log" &&
      ! grep -qF "courier watch: following every event" "$WORK/server.log" && echo true || echo false)"
  probed=$(jq -sc --arg child "$child" '(map(select(.sessionID == $child)) | first | .pid) as $pid | map(select(.pid == $pid and .sessionID == $child))' <(probe_log))
  echo "  unfiltered, the child's event types: $(jq -c 'map(select(.id != null and (.type | startswith("probe.") | not)) | .type) | unique' <<<"$probed")"
  check "the unfiltered subscription got the child's streamed step and tool events" \
    "$(jq -r 'map(.type) | any(startswith("session.step.")) and any(startswith("session.tool."))' <<<"$probed")"
  check "the filtered one got none of them, only the courier's types" \
    "$(jq -r --argjson types "$COURIER_TYPES" 'map(select(.type == "probe.filtered") | .event) | length > 0 and all(IN($types[]))' <<<"$probed")"
  check "and every event of those types the unfiltered one got, in the same location" \
    "$(jq -r --argjson types "$COURIER_TYPES" '
      (map(select(.type == "probe.filtered") | [.location, .id]) | unique) as $filtered
      | map(select(.type as $type | $types | index($type)) | [.location, .id]) | unique | all(IN($filtered[]))' <<<"$probed")"

  scenario "after OpenCode reloads every location, a child's permission request still reaches its parent once"
  check "every location reloads" "$([ "$(person location/reload)" = 204 ] && echo true || echo false)"
  ask_permission isolate
  check "the person allows the child's own request" "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "the child carried on and reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the parent was told of the request once, and once that it is settled" \
    "$([ "$(notices_with "$parent" asks | jq length)" = 1 ] && [ "$(notices_with "$parent" answered | jq length)" = 1 ] && echo true || echo false)"
}

run_skill() {
  scenario "the courier-orchestrate skill is listed in a session with the plugin loaded, and its text reaches the model"
  out=$(prompt "COURIER-SKILL")
  session=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "OpenCode lists it for the project, with its description" \
    "$(api "skill?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" | jq -r '[.data[] | select(.id == "courier-orchestrate")] |
      length == 1 and (.[0].name == "courier-orchestrate") and (.[0].description | contains("courier_spawn"))')"
  check "every request of the session listed it among the available skills" \
    "$(jq -sr --arg session "$session" '[.[] | select(.session == $session and (.tools | length > 0))] | length > 0 and all(.skills | index("courier-orchestrate"))' <(model_log))"
  check "the model loaded it with the skill tool and got the tools' mechanics" \
    "$(tool_state skill <<<"$out" | jq -r '.status == "completed" and (.output | tojson | contains("comes from the person, their skills or your task, not from this skill") and contains("A report is the session'"'"'s own claim: courier does not check it") and contains("Never answer for the person") and (contains("split") | not) and (contains("verifier") | not))')"
  check "attached to the person's prompt, its text reached the model" \
    "$([[ $(person "session/$session/prompt" '{"text":"COURIER-SKILL-ATTACHED","skills":[{"id":"courier-orchestrate"}]}') == 20* ]] && has_text "$session" "SKILL SEEN" 30)"
  out=$(prompt "COURIER-SKILL-READ")
  check "the skill tool named skill://courier-orchestrate as the skill's base directory" \
    "$(tool_state skill <<<"$out" | jq -r '.status == "completed" and (.output | contains("Base directory for this skill: skill://courier-orchestrate\n"))')"
  check "a read of skill://courier-orchestrate/SKILL.md, the directory it was told about, served the skill's text" \
    "$(tool_state read <<<"$out" | jq -r '.status == "completed" and (.input.path == "skill://courier-orchestrate/SKILL.md") and (.output | contains("A report is the session'"'"'s own claim: courier does not check it"))')"

  scenario "a config that still sets the memory option loads, logs one line for it, and offers no memory tool and no lessons entry"
  check "the server log has the line for the memory option, and no line reading the option as a setting" \
    "$(grep -qF -- "courier: the memory option is not read: courier has no such option. Remove it from the config." "$WORK/server.log" && ! grep -qF "memory must be true or false" "$WORK/server.log" && echo true || echo false)"

  scenario "a config that still sets nativeChildren loads and logs one line for it, and its children are standalone"
  check "the server log has the line for the nativeChildren option once per load, and no line reading it as a setting" \
    "$(line="courier: the nativeChildren option is not read: courier has no such option. Remove it from the config."
      loads=$(grep -cF -- "courier: the memory option is not read:" "$WORK/server.log"); lines=$(grep -cF -- "$line" "$WORK/server.log")
      [ "$lines" -ge 1 ] && [ "$lines" = "$loads" ] && ! grep -qF "nativeChildren must be true or false" "$WORK/server.log" && echo true || echo false)"
  child_delay 1000
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "a child has no OpenCode parentID, and its roster entry no native field" \
    "$([ -n "$child" ] && [ "$(session_info "$child" | jq -r '.parentID == null')" = true ] && [ "$(kv get "roster/$parent/$child" | jq -r 'has("native") | not')" = true ] && echo true || echo false)"
  check "OpenCode lists no subagent under the parent" "$(api "session?parentID=$parent" | jq -r '.data | length == 0')"
  check "it reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "no request of this run offered courier_recall or courier_note, or carried a lessons block" \
    "$(jq -sr '[.[] | select(.tools | length > 0)] | length > 0 and all((.tools | index("courier_recall") | not) and (.tools | index("courier_note") | not) and (.lessonsEntry | not))' <(model_log))"
}

run_wake() {
  scenario "a courier message left waiting in an idle session, its wake missed, is sent again under its inbox id and wakes it (#218)"
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "the child's report woke the parent" "$(has_text "$parent" "PARENT WOKE" 45)"
  turn_ended "$parent" >/dev/null
  inbox=$(api_post "session/$parent/synthetic" \
    '{"text":"<courier from=\"ses_e2e\">WAKE AGAIN</courier>","description":"Message from ses_e2e","metadata":{"source":"courier","from":"ses_e2e"},"delivery":"steer","resume":false}' |
    jq -r '.data.id // empty')
  check "a courier message was enqueued for the idle parent ($inbox)" "$([ -n "$inbox" ] && echo true || echo false)"
  delivered() { api "session/$parent/message" | jq -r --arg id "$inbox" '[.data[] | select(.id == $id)] | length'; }
  for _ in $(seq 1 20); do [ -n "$(kv get "wake/$parent/$inbox")" ] && break; sleep 0.5; done
  check "the courier watches it, waiting in an idle session" "$(kv get "wake/$parent/$inbox" | jq -r '.running == false')"
  check "no turn took it: it waits in the parent's inbox" \
    "$([ "$(delivered)" = 0 ] && [ "$(finished "$parent")" = true ] && api "session/$parent/inbox" | jq -e --arg id "$inbox" 'any(.data[]; .id == $id)' >/dev/null && echo true || echo false)"
  for _ in $(seq 1 75); do [ "$(delivered)" = 1 ] && break; sleep 1; done
  check "the scheduler woke the parent again, which took the message once" "$([ "$(delivered)" = 1 ] && echo true || echo false)"
  check "and replied to it in a new turn" \
    "$(for _ in $(seq 1 30); do [ "$(texts "$parent" | grep -cF "PARENT WOKE")" -ge 2 ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "the server log says it was woken again" "$(grep -qF "courier wake: $parent left message $inbox waiting while idle; woken again" "$WORK/server.log" && echo true || echo false)"
  check "and the watch is over" "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$parent/$inbox")" ] && { echo true; exit; }; sleep 1; done; echo false)"
}

late_ms() {
  local parent id due arrived
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$1" | head -1)
  id=$(tool_state courier_later <<<"$1" | jq -r '.metadata.metadata.id // empty')
  due=$(node -p 'Date.parse(process.argv[1])' "$(tool_state courier_later <<<"$1" | jq -r '.metadata.metadata.fireAt // empty')")
  for _ in $(seq 1 "${2:-30}"); do
    arrived=$(api "session/$parent/message" | jq -r --arg id "$id" '[.data[] | select(.type == "synthetic" and .metadata.scheduled == $id) | .time.created | floor] | first // empty')
    if [ -n "$arrived" ]; then echo $((arrived - due)); return; fi
    sleep 1
  done
}
on_time() { [ -n "$1" ] && [ "$1" -ge 0 ] && [ "$1" -le 2000 ] && echo true || echo false; }

run_later() {
  scenario "a scheduled message near as it is scheduled arrives within about a second of its time"
  far=$(prompt "COURIER-LATER 0.55")
  near=$(prompt "COURIER-LATER 0.05")
  check "courier_later completed for one due in 33 seconds, checked below, and one due in 3" \
    "$(jq -rs '[.[] | select(.status == "completed")] | length == 2' <<<"$(tool_state courier_later <<<"$far"; tool_state courier_later <<<"$near")")"
  late=$(late_ms "$near")
  check "the one due in 3 seconds arrived no earlier than its time and at most 2 seconds after (${late:-never arrived}${late:+ ms})" "$(on_time "$late")"

  scenario "courier_later wakes the idle parent, with the delay sent as a string as some models do"
  out=$(prompt "COURIER-LATER-STRING 0.05")
  turn_ended=$(now_ms)
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "courier_later completed" "$(tool_state courier_later <<<"$out" | jq -r '.status == "completed"')"
  woke=$(reply_time "$parent" "PARENT WOKE" 45)
  check "the scheduled message started a new turn after the parent's had ended" \
    "$([ -n "$woke" ] && [ "$woke" -gt "$turn_ended" ] && echo true || echo false)"

  scenario "courier_cancel stops a scheduled message"
  out=$(prompt "COURIER-LATER-CANCEL 0.05")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  scheduled=$(tool_state courier_later <<<"$out" | jq -r '.metadata.metadata.id // empty')
  check "courier_cancel cancelled it" "$(tool_state courier_cancel <<<"$out" | jq -r '.status == "completed" and (.output | startswith("Cancelled"))')"
  witness=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$(prompt "COURIER-LATER 0.05")" | head -1)
  check "an uncancelled message, scheduled next, was delivered" "$([ -n "$(reply_time "$witness" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the cancelled message never arrived" \
    "$([ -n "$scheduled" ] && [ -z "$(kv get "later/$scheduled")" ] && [ "$(notices_with "$parent" scheduled)" = '[]' ] &&
      api "session/$parent/inbox" | jq -e '.data | length == 0' >/dev/null && echo true || echo false)"

  scenario "a child that ends its turn to wait for a message it scheduled is not reported, and reports once woken"
  out=$(prompt "COURIER-WAITING")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the scheduled message woke the child, which reported" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 75)" ] && echo true || echo false)"
  check "the child's first turn, which ended waiting, was not told" "$(turn_ended "$child"; end_handled "$child" "$parent" && notices_with "$parent" ended | jq -r 'length == 0' || echo false)"
  check "the child scheduled the message in its first turn" \
    "$(api "session/$child/message" | jq -r '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_later")] | length == 1')"

  scenario "a scheduled message more than two ticks away arrives within about a second of its time, once a tick finds it near"
  late=$(late_ms "$far" 45)
  check "the one due in 33 seconds, scheduled before the scenarios above, arrived no earlier than its time and at most 2 seconds after (${late:-never arrived}${late:+ ms})" \
    "$(on_time "$late")"

  scenario "a scheduled message for a session that no longer exists is dropped at its first try"
  gone=$(api_post session "{\"location\":{\"directory\":\"$WORK/project\"}}" | jq -r '.data.id // empty')
  curl -s -o /dev/null -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$gone"
  kv set "later/later_e2e_gone" "{\"id\":\"later_e2e_gone\",\"sessionID\":\"$gone\",\"from\":\"$gone\",\"message\":\"LATER-TO-GONE\",\"fireAt\":$(now_ms),\"createdAt\":$(now_ms)}" @courier
  check "the server log says it was dropped" "$([ -n "$gone" ] && wait_log "courier_later later_e2e_gone to $gone not delivered, dropped:" 40)"
  check "it was not tried again, and nothing of it is left in storage" \
    "$(! grep -qF "courier_later later_e2e_gone to $gone not delivered, tried again" "$WORK/server.log" &&
      [ -z "$(kv get later/later_e2e_gone)" ] && [ -z "$(kv get later-failed/later_e2e_gone)" ] && echo true || echo false)"
}

run_schedules() {
  scenario "a spawned session is not offered OpenCode's automation tools, and its root is"
  child_delay 1000
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the child's session carries the courier's rule denying them" \
    "$(session_info "$child" | jq -r '.permissions == [{ "action": "automation_*", "resource": "*", "effect": "deny" }, { "action": "opencode_session_interrupt", "resource": "*", "effect": "deny" }]')"
  check "the root was offered them" \
    "$(jq -sr --arg parent "$parent" --arg child "$child" '
      ([.[] | select(.session == $child) | .opencodeTools] | max) as $below
      | any(.[]; .session == $parent and (.automations or ($below >= 0 and .opencodeTools > $below)))' <(model_log))"
  check "no request of the child offered them" \
    "$(jq -sr --arg child "$child" '[.[] | select(.session == $child and (.tools | length > 0))]
      | length > 0 and all(.automations | not)' <(model_log))"

  scenario "a spawned session is not offered OpenCode's session interrupt, and its root is"
  check "the root's requests offered it" \
    "$(jq -sr --arg parent "$parent" --arg child "$child" '
      ([.[] | select(.session == $child) | .opencodeTools] | max) as $below
      | any(.[]; .session == $parent and (.sessionInterrupt or ($below >= 0 and .opencodeTools > $below)))' <(model_log))"
  check "no request of the child offered it" \
    "$(jq -sr --arg child "$child" '[.[] | select(.session == $child and (.tools | length > 0))]
      | length > 0 and all(.sessionInterrupt | not)' <(model_log))"
}

run_roster() {
  scenario "courier_tree lists the sessions a parent spawned"
  child_delay 1000
  out=$(prompt "COURIER-ROSTER")
  roster_parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  spawned=$(tool_state courier_spawn <<<"$out" | jq -r 'select(.status == "completed") | .metadata.metadata.sessionID')
  check "spawned two children" "$([ "$(wc -w <<<"$spawned")" -eq 2 ] && echo true || echo false)"
  listed=$(tool_state courier_tree <<<"$out" | jq -r 'select(.status == "completed") | .output')
  check "courier_tree lists both" "$(for id in $spawned; do grep -q "$id" <<<"$listed" || { echo false; exit; }; done; echo true)"
  check "the parent was woken by its children" "$([ -n "$(reply_time "$roster_parent" "PARENT WOKE")" ] && echo true || echo false)"
  check "each child is indexed under its parent" \
    "$(for id in $spawned; do [ "$(indexed_under "$id")" = "$roster_parent" ] || { echo false; exit; }; done; echo true)"

  scenario "a scheduled message survives a server restart, delivered once another server's owner key expires"
  out=$(prompt "COURIER-LATER 0.25")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  check "courier_later completed" "$(tool_state courier_later <<<"$out" | jq -r '.status == "completed"')"
  check "the scheduler holds the owner key" "$(kv get scheduler/owner | jq -r '(.server | type) == "string" and (.at | type) == "number"')"
  unlisted=$(api_post session "{\"location\":{\"directory\":\"$WORK/project\"}}" | jq -r '.data.id // empty')
  deleted=$(api_post session "{\"location\":{\"directory\":\"$WORK/project\"}}" | jq -r '.data.id // empty')
  check "of two sessions with no roster entry, one is deleted" \
    "$([ -n "$unlisted" ] && [ -n "$deleted" ] && [[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$deleted") == 20* ]] && echo true || echo false)"
  stop_server
  check "and gave it back as the server stopped" "$([ -z "$(kv get scheduler/owner)" ] && echo true || echo false)"
  expires=$(($(now_ms) + 20000))
  kv set scheduler/owner "{\"server\":\"another server\",\"at\":$((expires - 60000))}" "roster-by-child/$(tail -1 <<<"$spawned")"
  unindexed=$(head -1 <<<"$spawned")
  kv remove "roster-by-child/$unindexed"
  check "one child's reverse key is removed, as if an older version had recorded it" \
    "$([ -z "$(indexed_under "$unindexed")" ] && echo true || echo false)"
  orphan=ses_orphaned_report_sweep
  kv set "report/$orphan/prompt" '{"at":1}' "roster-by-child/$(tail -1 <<<"$spawned")"
  kv set "report/$orphan/settled" '{"at":1,"by":"report"}' "roster-by-child/$(tail -1 <<<"$spawned")"
  check "report state is written for a session with no roster entry" "$([ -n "$(kv get "report/$orphan/prompt")" ] && echo true || echo false)"
  for id in "$unlisted" "$deleted"; do
    kv set "passed/$id/msg_sweep" "{\"at\":1,\"text\":\"words\",\"to\":[\"$roster_parent\"],\"delivered\":2}" "roster-by-child/$(tail -1 <<<"$spawned")"
  done
  check "passed text is written for both" "$([ -n "$(kv get "passed/$unlisted/msg_sweep")" ] && [ -n "$(kv get "passed/$deleted/msg_sweep")" ] && echo true || echo false)"
  start_server
  restarted=$(now_ms)
  api "plugin?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" >/dev/null
  woke=$(reply_time "$parent" "PARENT WOKE" 60)
  check "it was delivered after the restart" "$([ -n "$woke" ] && [ "$woke" -gt "$restarted" ] && echo true || echo false)"
  check "only once the other server's key had expired" "$([ -n "$woke" ] && [ "$woke" -ge "$expires" ] && echo true || echo false)"
  check "and this server holds the key now" "$(kv get scheduler/owner | jq -r '.server != "another server"')"

  scenario "the roster survives a restart and can be read from another session"
  out=$(prompt "COURIER-TREE-OF $roster_parent")
  listed=$(tool_state courier_tree <<<"$out" | jq -c 'select(.status == "completed") | .metadata.metadata.sessions')
  check "lists both children" "$(jq -r --arg ids "$spawned" '[.[].sessionID] | sort == ($ids | split("\n") | sort)' <<<"$listed")"
  check "with each child's last reply" "$(jq -r 'all((.lastText // "") | contains("TOOL DONE courier_send"))' <<<"$listed")"
  check "the entry written without a reverse key got one when the plugin loaded" \
    "$(for _ in $(seq 1 10); do [ "$(indexed_under "$unindexed")" = "$roster_parent" ] && { echo true; exit; }; sleep 1; done; echo false)"

  check "report state with no roster entry was swept when the plugin loaded" \
    "$(for _ in $(seq 1 10); do [ -z "$(kv get "report/$orphan/prompt")$(kv get "report/$orphan/settled")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "while a live child's report state was kept" \
    "$(for id in $spawned; do [ -n "$(kv get "report/$id/prompt")" ] || { echo false; exit; }; done; echo true)"
  check "the passed text of the deleted session was swept too" \
    "$(for _ in $(seq 1 10); do [ -z "$(kv get "passed/$deleted/msg_sweep")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "while that of the session that exists was kept, though it has no roster entry" "$([ -n "$(kv get "passed/$unlisted/msg_sweep")" ] && echo true || echo false)"
}

run_webhook() {
  scenario "a webhook option left from an older release is ignored: no receiver listens"
  check "the plugin loaded" "$(grep -qF "courier watch: following" "$WORK/server.log" && echo true || echo false)"
  check "nothing listens on the old receiver's port" \
    "$(curl -s -o /dev/null -X POST --max-time 2 "http://127.0.0.1:$WEBHOOK_PORT/github" && echo false || echo true)"
}

run_cleanup() {
  scenario "courier_cleanup removes a clean worktree"
  child_delay 1000
  spawn_isolated
  check "its worktree exists" "$([ -d "$directory" ] && echo true || echo false)"
  check "it is indexed under its parent" "$([ "$(indexed_under "$child")" = "$parent" ] && echo true || echo false)"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $child" | tool_state courier_cleanup)
  check "courier_cleanup removed it" "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "removed"' <<<"$cleaned")"
  check "the worktree directory is gone" "$([ ! -e "$directory" ] && echo true || echo false)"
  check "its reverse key is gone too" "$([ -z "$(kv get "roster-by-child/$child")" ] && echo true || echo false)"
  check "git no longer lists the worktree" "$(git -C "$WORK/project" worktree list | grep -qF "$directory" && echo false || echo true)"
  check "the child is off courier_tree" "$([ "$(child_listing "$parent" "$child")" = unlisted ] && echo true || echo false)"

  scenario "courier_cleanup keeps a worktree with uncommitted changes"
  child_delay 1000
  spawn_isolated
  echo "work in progress" >"$directory/notes.txt"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $child" | tool_state courier_cleanup)
  check "courier_cleanup kept it and named the file" \
    "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "kept" and (.output | contains("notes.txt"))' <<<"$cleaned")"
  check "the file is still there" "$([ -f "$directory/notes.txt" ] && echo true || echo false)"
  check "the child is still on courier_tree" "$([ "$(child_listing "$parent" "$child")" = listed ] && echo true || echo false)"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $child force" | tool_state courier_cleanup)
  check "with force, courier_cleanup removed it" "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "removed"' <<<"$cleaned")"
  check "the worktree directory is gone" "$([ ! -e "$directory" ] && echo true || echo false)"
}

run_dirty_root() {
  scenario "a root with uncommitted changes is warned that its isolated child does not see them (#461)"
  child_delay 1000
  echo "not committed" >"$WORK/project/dirty-root.txt"
  out=$(prompt "COURIER-TEST isolate")
  rm -f "$WORK/project/dirty-root.txt"
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  spawned=$(tool_state courier_spawn <<<"$out")
  directory=$(jq -r '.metadata.metadata.directory' <<<"$spawned")
  check "courier_spawn warned about the uncommitted changes" \
    "$(jq -r '.status == "completed" and .metadata.metadata.uncommitted == true and (.metadata.metadata | has("fromParent") | not) and (.output | contains("Your working tree has uncommitted changes, which it does not see"))' <<<"$spawned")"
  check "the child's worktree does not have the file" "$([ -d "$directory" ] && [ ! -e "$directory/dirty-root.txt" ] && echo true || echo false)"
  check "the isolated child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE")" ] && echo true || echo false)"
}

run_subtree() {
  scenario "courier_tree shows a three-level tree, and courier_stop from the root stops all of it"
  child_delay 1000
  out=$(prompt "COURIER-SUBTREE-START")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session started its leaf, and its turn runs on" "$(has_text "$middle" "Started session ses_" 60)"
  below="Its permission requests and questions go to the top session of the tree, not to you"
  check "the middle session's spawn result says its leaf's asks go to the top, and the root's does not (#477)" \
    "$(texts "$middle" | grep -qF "$below" && ! texts "$root" | grep -qF "$below" && echo true || echo false)"
  seen=$(prompt_in "$root" "COURIER-SUBTREE-TREE" | tool_state courier_tree)
  leaf=$(jq -r '.metadata.metadata.sessions[1].sessionID // empty' <<<"$seen")
  check "courier_tree lists the middle session and its leaf, with their depths and parents" \
    "$(jq -r --arg root "$root" --arg middle "$middle" '.status == "completed" and (.metadata.metadata.sessions | map([.sessionID, .depth, .parentID]) | .[0] == [$middle, 1, $root] and .[1][1] == 2 and .[1][2] == $middle and length == 2)' <<<"$seen")"
  check "each owes its report and is not isolated" \
    "$(jq -r '.metadata.metadata.sessions | all(.report.owes == true and .isolated == false)' <<<"$seen")"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  panel=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$middle\"}}" | jq -c '.output | {top: (.top | {sessionID, parentID, depth}), rows: [.rows[].sessionID]}')
  echo "  $panel"
  check "the panel's tree read from the middle session has it as its top row, under the root, and its leaf below (#395)" \
    "$(jq -r --arg root "$root" --arg middle "$middle" --arg leaf "$leaf" '. == {top: {sessionID: $middle, parentID: $root, depth: 0}, rows: [$leaf]}' <<<"$panel")"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $middle" | tool_state courier_stop)
  check "courier_stop interrupted the leaf, then the middle session" \
    "$(jq -r --arg middle "$middle" --arg leaf "$leaf" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome]) == [[$leaf, "interrupted"], [$middle, "interrupted"]])' <<<"$stopped")"
  ended() { for _ in $(seq 1 30); do [ "$(api "session/$1" | jq -r '(.data // .) | .outcome')" = interrupted ] && { echo true; return; }; sleep 1; done; echo false; }
  check "both sessions ended interrupted" "$([ "$(ended "$leaf")" = true ] && [ "$(ended "$middle")" = true ] && echo true || echo false)"
  handled=$(end_handled "$leaf" "$root" && end_handled "$middle" "$root" && echo true || echo false)
  check "neither parent was told of the stop, nor that a session ended without a report" \
    "$([ "$handled" = true ] && [ "$(notices_with "$root" ended)" = '[]' ] && [ "$(notices_with "$middle" ended)" = '[]' ] && echo true || echo false)"
  check "the stop is noted for both" "$([ -n "$(kv get "report/$leaf/stopped")" ] && [ -n "$(kv get "report/$middle/stopped")" ] && echo true || echo false)"
  check "a failure notice did not follow either" "$([ "$handled" = true ] && notices_with "$root" failed | jq -r 'length == 0' || echo false)"

  scenario "courier_stop leaves a background shell command running, and its end wakes the stopped session (#666)"
  out=$(prompt "COURIER-BG-STOP")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child started its command in the background, and its turn runs on" "$(has_text "$child" "Command moved to the background" 60)"
  turn_ended "$root"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $child" | tool_state courier_stop)
  echo "  $(jq -c '.metadata.metadata | {stopped, told}' <<<"$stopped")"
  check "courier_stop interrupted the child, and told no one, the root being its parent" \
    "$(jq -r --arg child "$child" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome]) == [[$child, "interrupted"]]) and .metadata.metadata.told == null' <<<"$stopped")"
  check "the notice of the command's end woke the stopped child into a new turn" "$(has_text "$child" "CHILD SAW SHELL END" 45)"
  shells=$(api "session/$child/message" | jq -c '[.data[] | select(.type == "synthetic" and .metadata.source == "shell") | {state: .metadata.state, done: (.text | contains("COURIER-BG-DONE"))}]')
  echo "  $shells"
  check "OpenCode told the child once that its command completed, not that it was cancelled" "$(jq -r '. == [{state: "completed", done: true}]' <<<"$shells")"
  turn_ended "$child"
  check "the child's new turn ended on its own" "$(session_info "$child" | jq -r '.outcome == "succeeded"')"
  check "the notice counts as a new prompt, after the stop" \
    "$(jq -n --argjson prompt "$(kv get "report/$child/prompt")" --argjson stopped "$(kv get "report/$child/stopped")" '$prompt.at > $stopped.at')"
  handled=$(end_handled "$child" "$root" && echo true || echo false)
  notices=$(notices_with "$root" ended)
  echo "  $notices"
  check "so the root, which stopped it, was told once that the child ended its turn without a report" \
    "$(jq -r --arg child "$child" --arg handled "$handled" '$handled == "true" and length == 1 and (.[0] | contains("<courier from=\"" + $child + "\" ended=\"without-report\">") and contains("CHILD SAW SHELL END"))' <<<"$notices")"
  check "and that notice woke the root" "$(has_text "$root" "PARENT TOLD SILENT" 45)"
  turn_ended "$root"

  scenario "a stop from the tree panel tells the root, the stopped session's parent, once, without waking it (#705)"
  out=$(prompt "COURIER-SUBTREE-START")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session started its leaf, and its turn runs on" "$(has_text "$middle" "Started session ses_" 60)"
  leaf=$(api "session/$middle/message" | jq -r '[.data[] | .. | strings | capture("Started session (?<id>ses_\\w+)").id] | first // empty')
  turn_ended "$root"
  replies() { api "session/$1/message" | jq '[.data[] | select(.type == "assistant")] | length'; }
  before=$(replies "$root")
  stopped=$(api_post "rpc/courier/stop?directory=$directory" "{\"input\":{\"sessionID\":\"$middle\",\"by\":\"$root\"}}" | jq -c '.output')
  echo "  $stopped"
  check "the panel's stop interrupted the leaf, then the middle session" \
    "$(jq -r --arg middle "$middle" --arg leaf "$leaf" '.stopped | map([.sessionID, .outcome]) == [[$leaf, "interrupted"], [$middle, "interrupted"]]' <<<"$stopped")"
  end_handled "$middle" "$root" || true
  check "the root did not start a turn, and the note waits for its next one" \
    "$([ "$(finished "$root")" = true ] && [ "$(replies "$root")" = "$before" ] && [ "$(notices_with "$root" by)" = '[]' ] && echo true || echo false)"
  prompt_in "$root" "COURIER-PANEL-STOP-NEXT" >/dev/null
  check "the root's next turn read the note" "$(has_text "$root" "ROOT SAW PERSON STOP" 30)"
  notes=$(api "session/$root/message" | jq -c '[.data[] | select(.type == "synthetic" and .metadata.by == "person") | {text, resume: .metadata.resume}]')
  echo "  $notes"
  check "it was told once, from the middle session, what the person stopped, with what under it, and that it will not report back" \
    "$(jq -r --arg middle "$middle" 'length == 1 and .[0].resume == false and (.[0].text | contains("<courier from=\"" + $middle + "\" ended=\"stopped\" by=\"person\">") and contains("from the /courier tree panel, together with the 1 session under it") and contains("2 running turns were interrupted") and contains("You started it, and it will not report back"))' <<<"$notes")"
  turn_ended "$root"
}

run_idle_stop() {
  scenario "courier_stop of an idle session that owes a report tells the session that started it that it still counts (#501)"
  out=$(prompt "COURIER-IDLE-STOP")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session's leaf ended its turn without a report" "$(has_text "$middle" "PARENT TOLD SILENT" 60)"
  leaf=$(api "session/$middle/message" | jq -r '[.data[] | .. | strings | capture("Started session (?<id>ses_\\w+)").id] | first // empty')
  [ -n "$leaf" ] && turn_ended "$leaf"
  check "the leaf is idle and owes its report" \
    "$([ -n "$leaf" ] && [ "$(kv get "report/$leaf/prompt" | jq -r '.at | type == "number"')" = true ] && [ -z "$(kv get "report/$leaf/settled")" ] && echo true || echo false)"
  turn_ended "$root"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $leaf" | tool_state courier_stop)
  echo "  $(jq -c '.metadata.metadata | {stopped, told}' <<<"$stopped")"
  check "courier_stop found the leaf idle and told the middle session" \
    "$(jq -r --arg leaf "$leaf" --arg middle "$middle" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome]) == [[$leaf, "idle"]]) and .metadata.metadata.told == $middle' <<<"$stopped")"
  check "the middle session woke on the notice" "$(has_text "$middle" "PARENT WOKE" 45)"
  notices=$(notices_with "$middle" ended | jq -c 'map(select(contains("ended=\"stopped\"")))')
  echo "  $notices"
  check "it was told once, from the leaf, that it still counts until it reports or is dropped, and offered a message, not a drop" \
    "$(jq -r --arg leaf "$leaf" 'length == 1 and (.[0] | contains("<courier from=\"" + $leaf + "\" ended=\"stopped\">") and contains("still owed you a report") and contains("until it reports or is dropped") and contains("courier_send") and (contains("courier_cleanup") | not) and (contains("will not report back") | not))' <<<"$notices")"
  check "the leaf still owes its report" "$([ -z "$(kv get "report/$leaf/settled")" ] && [ -n "$(kv get "report/$leaf/stopped")" ] && echo true || echo false)"
  turn_ended "$middle"
  turn_ended "$root"

  scenario "a stop from the tree panel of a session further down tells its parent as courier_stop does, and the root once (#705)"
  out=$(prompt "COURIER-IDLE-STOP")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session's leaf ended its turn without a report" "$(has_text "$middle" "PARENT TOLD SILENT" 60)"
  leaf=$(api "session/$middle/message" | jq -r '[.data[] | .. | strings | capture("Started session (?<id>ses_\\w+)").id] | first // empty')
  [ -n "$leaf" ] && turn_ended "$leaf"
  turn_ended "$middle"
  turn_ended "$root"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  stopped=$(api_post "rpc/courier/stop?directory=$directory" "{\"input\":{\"sessionID\":\"$leaf\",\"by\":\"$root\"}}" | jq -c '.output')
  echo "  $stopped"
  check "the panel's stop found the leaf idle" "$(jq -r --arg leaf "$leaf" '.stopped | map([.sessionID, .outcome]) == [[$leaf, "idle"]]' <<<"$stopped")"
  check "the middle session woke on the notice" "$(has_text "$middle" "PARENT WOKE" 45)"
  notices=$(notices_with "$middle" ended | jq -c 'map(select(contains("ended=\"stopped\"")))')
  check "it was told once, from the leaf, as courier_stop from the root tells it" \
    "$(jq -r --arg leaf "$leaf" --arg root "$root" 'length == 1 and (.[0] | contains("<courier from=\"" + $leaf + "\" ended=\"stopped\">") and contains("was stopped by " + $root) and contains("still owed you a report") and (contains("by=\"person\"") | not))' <<<"$notices")"
  turn_ended "$middle"
  end_handled "$middle" "$root" || true
  turn_ended "$root"
  prompt_in "$root" "COURIER-PANEL-STOP-NEXT" >/dev/null
  notes=$(api "session/$root/message" | jq -c '[.data[] | select(.type == "synthetic" and .metadata.by == "person") | {text, resume: .metadata.resume}]')
  echo "  $notes"
  check "the root was told once, from the leaf, that the person stopped it and that the middle session was told" \
    "$(jq -r --arg leaf "$leaf" --arg middle "$middle" 'length == 1 and .[0].resume == false and (.[0].text | contains("<courier from=\"" + $leaf + "\" ended=\"stopped\" by=\"person\">") and contains("Nothing was running") and contains($middle + ", which started it, was told.") and (contains("You started it") | not))' <<<"$notes")"
  check "and its turn read it" "$(has_text "$root" "ROOT SAW PERSON STOP" 30)"
  turn_ended "$root"

  scenario "courier_stop of an idle session that sent blocked tells the session that started it not to answer it (#512)"
  out=$(prompt "COURIER-BLOCKED-STOP")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session's leaf sent it status blocked" "$(has_text "$middle" "PARENT BLOCKED" 60)"
  leaf=$(api "session/$middle/message" | jq -r '[.data[] | .. | strings | capture("Started session (?<id>ses_\\w+)").id] | first // empty')
  [ -n "$leaf" ] && turn_ended "$leaf"
  check "the leaf is idle, its last report blocked" \
    "$([ -n "$leaf" ] && [ "$(kv get "report/$leaf/settled" | jq -r '.by == "report" and .status == "blocked"')" = true ] && echo true || echo false)"
  turn_ended "$middle"
  turn_ended "$root"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $leaf" | tool_state courier_stop)
  echo "  $(jq -c '.metadata.metadata | {stopped, told}' <<<"$stopped")"
  check "courier_stop found the leaf idle and told the middle session" \
    "$(jq -r --arg leaf "$leaf" --arg middle "$middle" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome]) == [[$leaf, "idle"]]) and .metadata.metadata.told == $middle' <<<"$stopped")"
  check "the middle session woke on the notice" "$(has_text "$middle" "PARENT WOKE" 45)"
  notices=$(notices_with "$middle" ended | jq -c 'map(select(contains("ended=\"stopped\"")))')
  echo "  $notices"
  check "it was told once, from the leaf, not to send it the answer it waited on, and nothing of a group (#523)" \
    "$(jq -r --arg leaf "$leaf" 'length == 1 and (.[0] | contains("<courier from=\"" + $leaf + "\" ended=\"stopped\">") and contains("waiting on your answer") and contains("Do not send it that answer") and (contains("group") | not) and (contains("still owed you a report") | not))' <<<"$notices")"
  turn_ended "$middle"
  turn_ended "$root"
}

run_failed_live() {
  scenario "a failed session with a live session under it still counts, and its parent's notice says so (#462)"
  stop_server
  jq '.plugins[0].options.maxChildren = 1' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren 1"
  start_server
  out=$(prompt "COURIER-MID-BREAKS")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session started its leaf" "$(has_text "$middle" "Started session ses_" 60)"
  check "the middle session's turn failed, waking the root" "$(has_text "$root" "PARENT WOKE" 45)"
  leaf=$(api "session/$middle/message" | jq -r '[.data[] | .. | strings | capture("Started session (?<id>ses_\\w+)").id] | first // empty')
  notices=$(notices_with "$root" failed)
  echo "  $notices"
  check "the root was told once, of the middle session's failure" \
    "$(jq -r --arg middle "$middle" 'length == 1 and (.[0] | contains("<courier from=\"" + $middle + "\" failed="))' <<<"$notices")"
  check "the notice names the leaf still running, whose report will wake the middle session, and says it still counts" \
    "$(jq -r '.[0] | contains("It has 1 session of its own still running (\"") and contains("whose reports will wake it") and contains("still counts toward your limits")' <<<"$notices")"
  check "and offers messaging or stopping it, not a replacement" \
    "$(jq -r '.[0] | contains("message it rather than replace it, or stop it with courier_stop first") and (contains("start a replacement") | not)' <<<"$notices")"
  turn_ended "$root"
  refused=$(prompt_in "$root" "COURIER-TEST" | tool_state courier_spawn)
  check "with maxChildren 1, the root's replacement spawn is refused, naming maxChildren 1" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("(maxChildren 1)"))' <<<"$refused")"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $middle" | tool_state courier_stop)
  check "courier_stop stops the middle session and its leaf" \
    "$(jq -r --arg leaf "$leaf" '.status == "completed" and (.metadata.metadata.stopped | map(.sessionID) | index($leaf) != null)' <<<"$stopped")"
  check "the middle session, its turn failed, was idle, and the result says an idle stop does not settle a session (#466)" \
    "$(jq -r --arg middle "$middle" '(.metadata.metadata.stopped | any(.sessionID == $middle and .outcome == "idle")) and (.output | contains("Stopping an idle session does not settle it: one that owed a report still owes it"))' <<<"$stopped")"
  [ -n "$leaf" ] && turn_ended "$leaf"
  turn_ended "$root"
  stop_server
  jq 'del(.plugins[0].options.maxChildren)' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren default"
  start_server
}

run_total_refusal() {
  scenario "a maxTotal refusal tells a session with none of its own running that no report is still due to it (#479, #526)"
  stop_server
  jq '.plugins[0].options.maxTotal = 2' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxTotal 2"
  start_server
  out=$(prompt "COURIER-SILENT")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  first=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the root was told its first child ended without a report" "$([ -n "$(reply_time "$root" "PARENT TOLD SILENT" 45)" ] && echo true || echo false)"
  turn_ended "$first"
  turn_ended "$root"
  second=$(prompt_in "$root" "COURIER-SILENT" | tool_state courier_spawn | jq -r '.metadata.metadata.sessionID // empty')
  check "the root started a second child, the first still owing its report" "$([ -n "$second" ] && echo true || echo false)"
  [ -n "$second" ] && turn_ended "$second"
  turn_ended "$root"
  refused=$(prompt_in "$second" "COURIER-TEST" | tool_state courier_spawn)
  echo "  $(jq -c '.error' <<<"$refused")"
  check "the second child, none of its own running, is refused at maxTotal 2 and told no report is still due to it" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("(maxTotal 2). Do this part yourself: none of the sessions you started counts, so no report is still due to you.")) and (.error | tostring | contains("end your turn") | not)' <<<"$refused")"
  turn_ended "$second"
  turn_ended "$root"
  refused=$(prompt_in "$root" "COURIER-TEST" | tool_state courier_spawn)
  check "the root, its two children still owing reports, is refused at maxTotal 2 and told to answer any blocked one and try again once one of them has reported" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("(maxTotal 2). Do this part yourself, or answer any session you started that is blocked, end your turn and try again once one of them has reported, not in a loop. A session also counts while one it started is live, and one that is blocked, or whose turn ended without a report unless it failed or was interrupted, counts until it reports or is dropped."))' <<<"$refused")"
  turn_ended "$root"
  stop_server
  jq 'del(.plugins[0].options.maxTotal)' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxTotal default"
  start_server
}

run_rolling_slot() {
  scenario "a parent at maxChildren spawns the next in the turn a report starts, while the reporter's turn runs on (#511)"
  stop_server
  jq '.plugins[0].options.maxChildren = 1' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren 1"
  start_server
  out=$(prompt "COURIER-ROLLING")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  first=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  started=$(reply_time "$root" "ROOT STARTED NEXT" 60)
  next=$(api "session/$root/message" | jq -c '[.data[] | select(.type == "assistant") | .content[]? |
    select(.type == "tool" and .name == "courier_spawn" and .state.input.task == "CHILD-ROLLING-NEXT") | .state] | first')
  echo "  $(jq -c '.error // .status' <<<"$next")"
  check "the root, woken by the report, started the next child at maxChildren 1" "$(jq -r '.status == "completed"' <<<"$next")"
  finished_at=$(reply_time "$first" "ROLLING FIRST FINISHED" 60)
  check "it did so while the reporter's turn still ran" \
    "$([ -n "$started" ] && [ -n "$finished_at" ] && [ "$started" -lt "$finished_at" ] && echo true || echo false)"
  second=$(jq -r '.metadata.metadata.sessionID // .metadata.sessionID // empty' <<<"$next")
  [ -n "$second" ] && turn_ended "$second"
  turn_ended "$first"
  turn_ended "$root"
  scenario "a child idle after a blocked report still counts toward maxChildren (#524)"
  out=$(prompt "COURIER-SPAWN-BLOCKS")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  blocked=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the root was woken by its child's blocked report" "$([ -n "$(reply_time "$root" "PARENT BLOCKED" 45)" ] && echo true || echo false)"
  turn_ended "$blocked"
  turn_ended "$root"
  refused=$(prompt_in "$root" "COURIER-TEST" | tool_state courier_spawn)
  echo "  $(jq -c '.error // .status' <<<"$refused")"
  check "the root's next spawn is refused at maxChildren 1, its blocked child counted" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("1 session you started is running, blocked or still owes a report, the most allowed at once (maxChildren 1)"))' <<<"$refused")"
  turn_ended "$root"
  stop_server
  jq 'del(.plugins[0].options.maxChildren)' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren default"
  start_server
}

run_subagent() {
  scenario "OpenCode's subagents show in courier_tree and the panel, courier_stop interrupts them though they run in the background, and the record lists them (#438)"
  child_delay 1000
  out=$(prompt "COURIER-SUBAGENT-START")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the middle session started two subagents, which run in the background, and its turn runs on" "$(has_text "$middle" "working in the background" 60)"
  seen=""
  for _ in $(seq 1 30); do
    seen=$(prompt_in "$root" "COURIER-SUBTREE-TREE" | tool_state courier_tree)
    [ "$(jq -r '[.metadata.metadata.sessions[] | select(.subagent == true)] | length' <<<"$seen")" = 2 ] && break
    sleep 1
  done
  echo "  $(jq -c '[.metadata.metadata.sessions[] | {sessionID, depth, parentID, subagent, title}]' <<<"$seen")"
  check "courier_tree lists the middle session, and both subagents under it, marked subagent, owing no report" \
    "$(jq -r --arg root "$root" --arg middle "$middle" '.metadata.metadata.sessions | map([.sessionID, .depth, .parentID, .subagent // false]) as $rows |
      $rows[0] == [$middle, 1, $root, false] and ($rows[1:] | length == 2 and all(.[1] == 2 and .[2] == $middle and .[3] == true)) and
      (.[1:] | all(has("report") | not) and (map(.title) | sort == ["Look it up", "Run the checks"]))' <<<"$seen")"
  first=$(jq -r '.metadata.metadata.sessions[] | select(.title == "Run the checks") | .sessionID' <<<"$seen")
  second=$(jq -r '.metadata.metadata.sessions[] | select(.title == "Look it up") | .sessionID' <<<"$seen")
  check "both subagents run" "$([ "$(session_info "$first" | jq -r '.parentID')" = "$middle" ] && [ "$(texts "$second" | grep -c 'SUBAGENT-SECOND')" -ge 1 ] && echo true || echo false)"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  panel=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$root\"}}" | jq -c '[.output.rows[] | {sessionID, parentID, depth, subagent}]')
  echo "  $panel"
  check "the panel's rows have both subagents under the middle session, marked subagent" \
    "$(jq -r --arg middle "$middle" --arg first "$first" --arg second "$second" '(map(select(.subagent == true)) | map(.sessionID) | sort) == ([$first, $second] | sort) and
      all(.[]; .subagent != true or (.parentID == $middle and .depth == 2))' <<<"$panel")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$root\"}}" | jq -c '.output')
  check "the status entry counts only the middle session, as OpenCode's footer counts the subagents" "$(jq -r '.running + .waiting + .idle + (.stalled // 0) == 1' <<<"$summary")"
  stopped=$(prompt_in "$root" "COURIER-SUBTREE-STOP $middle" | tool_state courier_stop)
  echo "  $(jq -c '.metadata.metadata.stopped' <<<"$stopped")"
  check "courier_stop interrupted both subagents, then the middle session" \
    "$(jq -r --arg middle "$middle" --arg first "$first" --arg second "$second" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome, .subagent // false]) as $s |
      ($s[0:2] | sort) == ([[$first, "interrupted", true], [$second, "interrupted", true]] | sort) and $s[2] == [$middle, "interrupted", false] and ($s | length == 3))' <<<"$stopped")"
  ended() { for _ in $(seq 1 30); do [ "$(api "session/$1" | jq -r '(.data // .) | .outcome')" = interrupted ] && { echo true; return; }; sleep 1; done; echo false; }
  check "all three ended interrupted" "$([ "$(ended "$first")" = true ] && [ "$(ended "$second")" = true ] && [ "$(ended "$middle")" = true ] && echo true || echo false)"
  told() { api "session/$middle/message" | jq -r --arg first "$first" --arg second "$second" '[.data[] | select(.type == "synthetic") | .metadata.childID // empty] | index($first) != null and index($second) != null'; }
  for _ in $(seq 1 30); do [ "$(told)" = true ] && [ "$(finished "$middle")" = true ] && [ "$(session_info "$middle" | jq -r '.outcome')" = interrupted ] && break; sleep 0.5; done
  check "OpenCode told the middle session that both subagents ended" "$(told)"
  check "their ends did not wake the stopped middle session again" \
    "$([ "$(finished "$middle")" = true ] && ! texts "$middle" | grep -qF "SAW SUBAGENT END" && [ "$(session_info "$middle" | jq -r '.outcome')" = interrupted ] && echo true || echo false)"
  check "no courier report state was noted for the subagents" "$([ -z "$(kv get "report/$first/stopped")" ] && [ -z "$(kv get "report/$second/settled")" ] && echo true || echo false)"
}

run_subagent_role() {
  scenario "an OpenCode subagent of a courier child gets no root role line and four of the courier's tools (#463, #633)"
  out=$(prompt "COURIER-SUBAGENT-NO-ROOT")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported its subagent's answer to the root" "$(has_text "$root" "CHILD SAW" 60)"
  sub=$(jq -sr '[.[] | select(.reply.text? == "SUBAGENT NO ROOT DONE") | .session] | unique | .[0] // empty' <(model_log))
  check "the subagent was started by the child, through OpenCode's parentID" "$([ -n "$sub" ] && [ "$(session_info "$sub" | jq -r '.parentID')" = "$child" ] && echo true || echo false)"
  check "every request of the subagent had no role line, no hook part, and courier_send, courier_tree, courier_later and courier_cancel alone of the courier's tools" \
    "$(jq -sr --arg sub "$sub" '[.[] | select(.session == $sub and (.tools | length > 0))]
      | length > 0 and all(.role == null and (.rolePart | not) and (.roleEntry | not) and '"$LEAF_TOOLS"')' <(model_log) |
      grep -qx true && jq -sr --arg sub "$sub" '[.[] | select(.type == "probe.context" and .sessionID == $sub)] | length > 0 and all(.role == null and '"$LEAF_TOOLS"')' <(probe_log) | grep -qx true && echo true || echo false)"
  check "the child kept its role and all eight tools" \
    "$(jq -sr --arg child "$child" '[.[] | select(.session == $child and (.tools | length > 0))] | length > 0 and all(.role == "depth" and (.tools | index("courier_spawn")) and '"$ALL_TOOLS"')' <(model_log))"
}

run_archive() {
  scenario "a child that reported and was archived reads as idle, and no longer counts against the limits (#324)"
  stop_server
  jq '.plugins[0].options.maxChildren = 1' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren 1"
  start_server
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$child"
  turn_ended "$parent"
  check "the child is idle and owes no report" "$([ "$(finished "$child")" = true ] && [ "$(reported "$child")" = true ] && echo true || echo false)"
  check "the person archives it" "$(patch_session "$child" '{"archived":true}')"
  for _ in $(seq 1 10); do [ "$(session_info "$child" | jq -r '.time.archived != null')" = true ] && break; sleep 1; done
  check "archiving stamped its updated time with the archive's, past its last turn's end" \
    "$(session_info "$child" | jq -r '.time.archived != null and .time.updated == .time.archived and .time.updated > .time.idle')"
  check "which reads as finished, its transcript ending on its last turn's end" "$(finished "$child")"
  listed=$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree | jq -c --arg child "$child" '.metadata.metadata.sessions[] | select(.sessionID == $child)')
  echo "  $listed"
  check "courier_tree says it was archived when it last changed, its last turn having succeeded" \
    "$(jq -r '.outcome == "succeeded" and .archived != null and .archived == .updated' <<<"$listed")"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$child" '.output.rows[] | select(.sessionID == $id) | {state, idle, report}')
  echo "  $row"
  check "the panel's row reads it idle and reported, with its last turn's end" \
    "$(jq -r '.state == "idle" and (.idle | type == "number") and .report.state == "reported" and .report.status == "done"' <<<"$row")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "and the footer counts it idle, not running" "$(jq -r '.running == 0 and .idle == 1' <<<"$summary")"
  started=$(prompt_in "$parent" "COURIER-TEST" | tool_state courier_spawn)
  check "with maxChildren 1, the parent starts another child: the archived one does not count" "$(jq -r '.status == "completed"' <<<"$started")"
  second=$(jq -r '.metadata.metadata.sessionID' <<<"$started")
  check "the new child reported back" \
    "$(for _ in $(seq 1 45); do [ "$(reported "$second")" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$second"

  scenario "a child archived while its turn runs on reads as running, and still counts against the limits (#324)"
  api_prompt "$second" "COURIER-HOLD"
  last_message() { api "session/$1/message" | jq -r '.data | sort_by(.id) | last | .type'; }
  for _ in $(seq 1 30); do [ "$(last_message "$second")" = user ] && break; sleep 1; done
  check "the prompt reached it, and its turn waits on the model" "$([ "$(last_message "$second")" = user ] && echo true || echo false)"
  check "the person archives it" "$(patch_session "$second" '{"archived":true}')"
  for _ in $(seq 1 10); do [ "$(session_info "$second" | jq -r '.time.archived != null')" = true ] && break; sleep 1; done
  check "the archive is the last stamp on its updated time, past its last turn's end, as for an idle one" \
    "$(session_info "$second" | jq -r '.time.archived != null and .time.updated == .time.archived and .time.updated > .time.idle')"
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$second" '.output.rows[] | select(.sessionID == $id) | {state, report}')
  echo "  $row"
  check "its transcript tells: the panel's row reads it running, still reported" "$(jq -r '.state == "running" and .report.state == "reported"' <<<"$row")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "and the footer counts it running, the first child idle" "$(jq -r '.running == 1 and .idle == 1' <<<"$summary")"
  refused=$(prompt_in "$parent" "COURIER-TEST" | tool_state courier_spawn)
  check "while it runs, the parent's next spawn is refused, naming maxChildren 1" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("(maxChildren 1)"))' <<<"$refused")"
  check "the person interrupts it" "$([[ $(person "session/$second/interrupt") == 20* ]] && echo true || echo false)"
  turn_ended "$second"
  check "and then it reads idle" \
    "$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -r --arg id "$second" '.output.rows[] | select(.sessionID == $id) | .state == "idle"')"

  scenario "a reported idle child the person renames, switches to another model or unarchives reads as idle, and no longer counts (#326)"
  check "the person unarchives the first child" "$(patch_session "$child" '{"archived":false}')"
  for _ in $(seq 1 10); do [ "$(session_info "$child" | jq -r '.time.archived == null')" = true ] && break; sleep 1; done
  check "unarchiving stamped its updated time past its last turn's end" "$(session_info "$child" | jq -r '.time.archived == null and .time.updated > .time.idle')"
  check "which reads as finished, its transcript ending on that turn's end" "$(finished "$child")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "the footer counts it and the archived second child idle" "$(jq -r '.running == 0 and .idle == 2' <<<"$summary")"
  out=$(prompt "COURIER-TEST")
  third_parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  third=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "a new parent's child reported back, waking it" "$([ -n "$(reply_time "$third_parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$third"
  turn_ended "$third_parent"
  check "the person renames the child" "$(patch_session "$third" '{"title":"Renamed by the person"}')"
  for _ in $(seq 1 10); do [ "$(session_info "$third" | jq -r '.title')" = "Renamed by the person" ] && break; sleep 1; done
  check "renaming stamped its updated time past its last turn's end, recording nothing in its transcript" \
    "$([ "$(session_info "$third" | jq -r '.time.archived == null and .time.updated > .time.idle')" = true ] &&
      [ "$(api "session/$third/context" | jq -r '.data | last | .type')" = idle ] && echo true || echo false)"
  check "which reads as finished" "$(finished "$third")"
  listed=$(prompt "COURIER-TREE-OF $third_parent" | tool_state courier_tree | jq -c --arg child "$third" '.metadata.metadata.sessions[] | select(.sessionID == $child)')
  echo "  $listed"
  check "courier_tree lists it by its new title, its last turn having succeeded before the rename" \
    "$(jq -r '.title == "Renamed by the person" and .outcome == "succeeded" and .updated > .idle and .archived == null' <<<"$listed")"
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$third_parent\"}}" |
    jq -c --arg id "$third" '.output.rows[] | select(.sessionID == $id) | {title, state, idle, report}')
  echo "  $row"
  check "the panel's row reads it idle and reported, by its new title, with its last turn's end" \
    "$(jq -r '.title == "Renamed by the person" and .state == "idle" and (.idle | type == "number") and .report.state == "reported"' <<<"$row")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$third_parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "and the footer counts it idle, not running" "$(jq -r '.running == 0 and .idle == 1' <<<"$summary")"
  check "the person switches its model" "$([ "$(person "session/$third/model" '{"model":{"providerID":"mock","id":"other"}}')" = 204 ] && echo true || echo false)"
  for _ in $(seq 1 10); do [ "$(api "session/$third/context" | jq -r '.data | last | .type')" = model-switched ] && break; sleep 1; done
  check "the switch is the last message in its transcript, and stamped its updated time again" \
    "$([ "$(api "session/$third/context" | jq -r '.data | last | .type')" = model-switched ] &&
      [ "$(session_info "$third" | jq -r '.time.updated > .time.idle')" = true ] && echo true || echo false)"
  check "it still reads as finished, and the panel's row idle" \
    "$([ "$(finished "$third")" = true ] && [ "$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$third_parent\"}}" |
      jq -r --arg id "$third" '.output.rows[] | select(.sessionID == $id) | .state')" = idle ] && echo true || echo false)"
  started=$(prompt_in "$third_parent" "COURIER-TEST" | tool_state courier_spawn)
  check "with maxChildren 1, the parent starts another child: the renamed and switched one does not count" "$(jq -r '.status == "completed"' <<<"$started")"
  fourth=$(jq -r '.metadata.metadata.sessionID' <<<"$started")
  check "the new child reported back" \
    "$(for _ in $(seq 1 45); do [ "$(reported "$fourth")" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$fourth"

  scenario "a reported idle child with a courier message waiting to wake it counts against the limits until it takes the message (#326)"
  wake_row() { kv get "wake/$1/$inbox" | jq -r "${@:2}"; }
  taken() { api "session/$1/message" | jq -r --arg id "$inbox" 'any(.data[]; .id == $id)'; }
  at=$(now_ms)
  text="<courier from=\"$third_parent\">CHILD-REPORT-NOW</courier>"
  inbox=$(api_post "session/$fourth/synthetic" "$(jq -nc --arg text "$text" --arg from "$third_parent" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from}, delivery: "steer", resume: false}')" | jq -r '.data.id // empty')
  check "a courier message waits in the idle child's inbox ($inbox)" \
    "$([ -n "$inbox" ] && api "session/$fourth/inbox" | jq -e --arg id "$inbox" 'any(.data[]; .id == $id)' >/dev/null && echo true || echo false)"
  kv set "wake/$fourth/$inbox" "$(jq -nc --arg text "$text" --arg from "$third_parent" --argjson at "$at" \
    '{at: $at, text: $text, description: ("Message from " + $from), running: false, idleAt: $at}')" "report/$fourth/prompt"
  check "its wake row says it waits in an idle session, not stalled" "$(wake_row "$fourth" '.running == false and .stalled == null')"
  refused=$(prompt_in "$third_parent" "COURIER-TEST" | tool_state courier_spawn)
  check "while it waits, the parent's next spawn is refused, naming maxChildren 1" \
    "$(jq -r '.status == "error" and (.error | tostring | contains("(maxChildren 1)"))' <<<"$refused")"
  check "and the message still waits, not taken" "$([ "$(taken "$fourth")" = false ] && echo true || echo false)"
  for _ in $(seq 1 75); do [ "$(taken "$fourth")" = true ] && break; sleep 1; done
  check "the scheduler woke the child again, which took the message" "$(taken "$fourth")"
  check "and reported again, waking the parent" "$(has_text "$third_parent" "CHILD DONE AFTER NUDGE" 45)"
  check "and the watch is over" "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$fourth/$inbox")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$fourth"
  turn_ended "$third_parent"
  started=$(prompt_in "$third_parent" "COURIER-TEST" | tool_state courier_spawn)
  check "with maxChildren 1, the parent's next spawn then goes through" "$(jq -r '.status == "completed"' <<<"$started")"
  fifth=$(jq -r '.metadata.metadata.sessionID' <<<"$started")
  check "the new child reported back" \
    "$(for _ in $(seq 1 45); do [ "$(reported "$fifth")" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$fifth"

  scenario "a follow-up courier_send to a reported child is watched when the tool returns, so a spawn in the same step counts it (#330)"
  reports_before=$(texts "$third_parent" | grep -cF "CHILD DONE AFTER NUDGE" || true)
  nudged=$(prompt_in "$third_parent" "COURIER-NUDGE $fifth" | tool_state courier_send | jq -r '.metadata.metadata.messageID // empty')
  check "the parent sent its reported child a follow-up ($nudged)" "$([ -n "$nudged" ] && echo true || echo false)"
  check "which is watched, or already taken and the watch over" \
    "$(for _ in $(seq 1 10); do [ -n "$(kv get "wake/$fifth/$nudged")" ] || [ "$(api "session/$fifth/message" | jq -r --arg id "$nudged" 'any(.data[]; .id == $id)')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "the child reported again, waking the parent" \
    "$(for _ in $(seq 1 45); do [ "$(texts "$third_parent" | grep -cF "CHILD DONE AFTER NUDGE")" -gt "$reports_before" ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "and the watch is over" "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$fifth/$nudged")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$fifth"
  turn_ended "$third_parent"

  scenario "a child whose first turn the person ended by declining its request plainly reads as interrupted, owing no report, and its parent is not told (#326)"
  ask_permission ""
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "while its request waits, the footer counts it waiting" "$(jq -r '.waiting == 1 and .running == 0 and .idle == 0' <<<"$summary")"
  times=$(session_info "$child" | jq -c '.time')
  check "the person declines the child's request in its own session, without a reason" \
    "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"reject"}')" = 204 ] && echo true || echo false)"
  for _ in $(seq 1 30); do [ "$(api "session/$child/context" | jq -r '.data | last | .type == "idle"')" = true ] && break; sleep 1; done
  check "its transcript ends on the interrupted step and the turn's end, and OpenCode stamped its idle time past its busy time, as for a stop" \
    "$([ "$(api "session/$child/context" | jq -r '.data[-2:] | map(.type) == ["assistant", "idle"] and .[0].error.type == "aborted"')" = true ] &&
      [ "$(session_info "$child" | jq -r --argjson busy "$(jq '.busy' <<<"$times")" '.time.idle != null and .time.idle >= $busy')" = true ] && echo true || echo false)"
  check "which reads as finished" "$(finished "$child")"
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$child" '.output.rows[] | select(.sessionID == $id) | {state, report, waits, idle, created}')
  echo "  $row"
  check "the panel's row reads it idle since its interrupted step ended, waiting on nothing, its turn ended without a report owed" \
    "$(jq -r '.state == "idle" and (.idle | type == "number") and .idle > .created and .waits == [] and .report.state == "ended"' <<<"$row")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "and the footer counts it idle" "$(jq -r '.running == 0 and .waiting == 0 and .idle == 1' <<<"$summary")"
  sleep 5
  check "and the parent was not told, as for any interrupt by the person" "$([ "$(notices_with "$parent" ended | jq -r 'length')" -eq 0 ] && echo true || echo false)"
  check "the child is deleted" "$([[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$child") == 20* ]] && echo true || echo false)"

  scenario "a courier message sent to a child while its request waits is taken once a plain decline has ended its turn, sent again as a missed wake (#326)"
  ask_permission ""
  inbox=$(prompt_in "$parent" "COURIER-NUDGE $child" | tool_state courier_send | jq -r '.metadata.metadata.messageID // empty')
  check "the parent sent the waiting child a message ($inbox)" "$([ -n "$inbox" ] && echo true || echo false)"
  check "which the courier watches as the running turn's to take" \
    "$(for _ in $(seq 1 10); do [ "$(wake_row "$child" '.running')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "and which waits, not taken" "$([ "$(taken "$child")" = false ] && echo true || echo false)"
  check "the person declines the child's request in its own session, without a reason" \
    "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"reject"}')" = 204 ] && echo true || echo false)"
  for _ in $(seq 1 50); do [ "$(taken "$child")" = true ] && break; sleep 1; done
  check "the child takes the message once courier sends it again" "$(taken "$child")"
  check "the server log says it was woken again" "$(grep -qF "courier wake: $child left message $inbox waiting while idle; woken again" "$WORK/server.log" && echo true || echo false)"
  check "and reports, waking the parent" "$(has_text "$parent" "CHILD DONE AFTER NUDGE" 45)"
  check "and the watch is over, so nothing is to wake it again" \
    "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$child/$inbox")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$child"
  turn_ended "$parent"
  check "the child is deleted" "$([[ $(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X DELETE "$SERVER/api/session/$child") == 20* ]] && echo true || echo false)"
  stop_server
  jq 'del(.plugins[0].options.maxChildren)' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  git -C "$WORK/project" -c user.email=e2e@example.com -c user.name=e2e commit -qam "maxChildren default"
  start_server
}

run_restart() {
  scenario "a child a server shutdown cut off in the middle of a step is at rest after the restart, still owing its report, and its parent is not told it ended"
  cut_off_child() {
    local out
    out=$(prompt "COURIER-RESTART")
    parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
    child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
    turn_ended "$parent"
    check "the child's step is running a command" \
      "$(for _ in $(seq 1 30); do [ "$(api "session/$child/context" | jq -r '.data | last | .type == "assistant" and any(.content[]?; .type == "tool" and .state.status == "running")')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  }
  started_again() { wait_log "courier restart: $1 was cut off by a server restart owing its report; started again" "${2:-90}"; }
  notice_of() { notices_with "$1" cutoff | jq -r 'length == 1 and (.[0] | contains("may or may not have taken effect"))'; }
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  cut_off_child
  waiting_parent=$parent
  waiting_child=$child
  inbox=$(prompt_in "$waiting_parent" "COURIER-NUDGE $waiting_child" | tool_state courier_send | jq -r '.metadata.metadata.messageID // empty')
  turn_ended "$waiting_parent"
  check "a message its parent sent waits in a second child whose step is running ($inbox), watched as the running turn's to take" \
    "$([ -n "$inbox" ] && for _ in $(seq 1 10); do [ "$(kv get "wake/$waiting_child/$inbox" | jq -r '.running')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  cut_off_child
  child_requests=$(model_requests "$child")
  parent_requests=$(model_requests "$parent")
  stop_server
  start_server
  restarted=$(now_ms)
  api "plugin?directory=$directory" >/dev/null
  check "OpenCode left its transcript on the interrupted step and stamped no idle time: the turn has no end" \
    "$([ "$(api "session/$child/context" | jq -r '.data | last | .type == "assistant" and .error.type == "aborted" and any(.content[]; .type == "tool" and .state.status == "error")')" = true ] &&
      [ "$(session_info "$child" | jq -r '.time.idle == null and .time.busy != null')" = true ] && echo true || echo false)"
  sleep 5
  check "opencode serve does not resume it: its model is not called again" "$([ "$(model_requests "$child")" -eq "$child_requests" ] && echo true || echo false)"
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$child" '.output.rows[] | select(.sessionID == $id) | {state, report, idle, created}')
  echo "  $row"
  check "the panel's row reads it idle since its interrupted step ended, its report still owed" \
    "$(jq -r '.state == "idle" and (.idle | type == "number") and .idle > .created and .report.state == "owed"' <<<"$row")"
  check "and its parent was not told it ended, nor woken" \
    "$([ "$(notices_with "$parent" ended | jq -r 'length')" -eq 0 ] && unwoken "$parent" "$parent_requests" || echo false)"
  check "nor is the message waiting in the second child sent again yet: the background service would have resumed both by now" \
    "$([ "$(kv get "wake/$waiting_child/$inbox" | jq -r '.running')" = true ] && [ -z "$(kv get "report/$child/restarted")" ] && echo true || echo false)"

  scenario "courier starts the cut-off child again, once, with a message that says its interrupted call may have taken effect, and it reports (#727)"
  check "the server log says the child was started again" "$(started_again "$child")"
  waited=$(($(now_ms) - restarted))
  check "no sooner than the minute the background service has to resume it itself ($waited ms after the restart)" "$([ "$waited" -ge 55000 ] && echo true || echo false)"
  check "the child got the message, once" "$(notice_of "$child")"
  check "and reported, waking the parent" "$(has_text "$parent" "CHILD DONE AFTER RESTART" 45)"
  turn_ended "$child"
  turn_ended "$parent"
  check "the child's turn ended, owing no report" "$([ "$(finished "$child")" = true ] && [ "$(reported "$child")" = true ] && echo true || echo false)"
  check "the message is noted with its inbox id, and was not counted as a prompt" \
    "$([ "$(kv get "report/$child/restarted" | jq -r '(.at | type == "number") and (.inboxID | type == "string")')" = true ] &&
      [ "$(kv get "report/$child/prompt" | jq -r '.at')" -lt "$(kv get "report/$child/restarted" | jq -r '.at')" ] && echo true || echo false)"
  check "its parent was told of no silent end" "$([ "$(notices_with "$parent" ended | jq -r 'length')" -eq 0 ] && echo true || echo false)"

  scenario "a message that waited in a running child across the restart is taken by the turn that starts it again (#727)"
  check "the second child was started again too" "$(started_again "$waiting_child" 30)"
  check "its one turn took the waiting message and the restart message before its model was called" \
    "$(for _ in $(seq 1 30); do
      [ "$(api "session/$waiting_child/message" | jq -r --arg id "$inbox" '.data | sort_by(.id) as $m |
        ([range(0; $m | length) | select($m[.].type == "assistant" and $m[.].error.type == "aborted")] | last) as $cut |
        ([range(0; $m | length) | select(. > $cut and $m[.].type == "assistant")] | first) as $next |
        $cut != null and $next != null and
        ([$m[$cut + 1:$next][] | select(.type == "synthetic") | if .id == $id then "waiting" elif (.text | contains(" cutoff=")) then "restart" else empty end] | sort) == ["restart", "waiting"]')" = true ] && { echo true; exit; }
      sleep 1
    done; echo false)"
  check "it reported, waking its parent" "$(has_text "$waiting_parent" "CHILD DONE AFTER NUDGE" 45)"
  check "and the watch on the message is over" "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$waiting_child/$inbox")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$waiting_child"
  turn_ended "$waiting_parent"
  check "the second child's turn ended, owing no report" "$([ "$(finished "$waiting_child")" = true ] && [ "$(reported "$waiting_child")" = true ] && echo true || echo false)"
}

run_nest() {
  scenario "nested isolation: a grandchild starts from its isolated parent's HEAD"
  child_delay 1000
  out=$(prompt "COURIER-NEST")
  nest_parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  nest_mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child's report, after it merged its grandchild's branch, woke the parent" "$(has_text "$nest_parent" "MID MERGED leaf.txt" 90)"
  nest_leaf=$(texts "$nest_mid" | sed -n 's/.*Started session \(ses_[A-Za-z0-9]*\) in .*/\1/p' | head -1)
  check "the child started an isolated grandchild" "$([ -n "$nest_leaf" ] && echo true || echo false)"
  mid_dir=$(kv get "roster/$nest_parent/$nest_mid" | jq -r '.directory')
  leaf_entry=$(kv get "roster/$nest_mid/$nest_leaf")
  leaf_dir=$(jq -r '.directory' <<<"$leaf_entry")
  check "the grandchild has a worktree of its own" "$([[ $leaf_dir == */worktree/* && $leaf_dir != "$mid_dir" ]] && echo true || echo false)"
  mid_commit=$(git -C "$WORK/project" log --grep='^mid work$' --format=%H "courier/$nest_mid" 2>/dev/null | head -1 || true)
  check "the child committed on courier/<its session>" "$([ -n "$mid_commit" ] && echo true || echo false)"
  check "the grandchild's recorded base is the child's commit" "$([ -n "$mid_commit" ] && [ "$(jq -r '.base' <<<"$leaf_entry")" = "$mid_commit" ] && echo true || echo false)"
  check "its worktree contains the child's file" "$([ -f "$leaf_dir/leaf-saw-mid.txt" ] && echo true || echo false)"
  check "and the child's commit is in its history" "$(git -C "$leaf_dir" log --format=%s | grep -x 'mid work' >/dev/null && echo true || echo false)"
  check "the grandchild committed on courier/<its session>" "$(git -C "$WORK/project" log -1 --format=%s "courier/$nest_leaf" 2>/dev/null | grep -qx 'leaf work' && echo true || echo false)"
  check "the child merged it into its own worktree" "$([ -f "$mid_dir/leaf.txt" ] && echo true || echo false)"
}

spawn_in_folder() {
  local folder=$1 head=$2 out spawned
  out=$(prompt "COURIER-DIRECTORY $folder")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  spawned=$(tool_state courier_spawn <<<"$out")
  mid=$(jq -r '.metadata.metadata.sessionID' <<<"$spawned")
  check "courier_spawn started the child in the folder" \
    "$(jq -r --arg dir "$folder" '.status == "completed" and .metadata.metadata.directory == $dir' <<<"$spawned")"
  check "OpenCode has the child's session in that folder" "$([ "$(session_info "$mid" | jq -r '.location.directory')" = "$folder" ] && echo true || echo false)"
  check "its roster entry names the folder and no worktree of its own" \
    "$(kv get "roster/$parent/$mid" | jq -r --arg dir "$folder" '.directory == $dir and .isolated == false and .placed == true')"
  check "the child's report, sent after its own session's, woke the parent" "$(has_text "$parent" "MID REPORTS CHILD DONE shell" 90)"
  check "the child ran its command in the folder" "$(has_text "$mid" "set up beforehand" 5)"
  leaf=$(spawned_by "$mid" 5)
  leaf_entry=$(kv get "roster/$mid/$leaf")
  leaf_dir=$(jq -r '.directory' <<<"$leaf_entry")
  check "the session it started with isolate has a worktree of its own" \
    "$(jq -r --arg dir "$folder" '.isolated == true and .directory != $dir and (.directory | contains("/worktree/"))' <<<"$leaf_entry")"
  check "which starts from the commit the folder is on" "$([ "$(jq -r '.base' <<<"$leaf_entry")" = "$head" ] && echo true || echo false)"
  check "and holds the file committed only there" "$([ -f "$leaf_dir/prepared-commit.txt" ] && echo true || echo false)"
}

run_directory() {
  scenario "a child starts in a prepared worktree of the project and reports back; its isolated session starts from that worktree's commit (#701)"
  child_delay 1000
  local prepared=$WORK/prepared prepared_head second=$WORK/second second_head cleaned
  git -C "$WORK/project" worktree add -q --detach "$prepared"
  echo "committed there" >"$prepared/prepared-commit.txt"
  git -C "$prepared" add prepared-commit.txt
  git -C "$prepared" -c user.email=e2e@example.com -c user.name=e2e commit -q -m "prepared work"
  prepared_head=$(git -C "$prepared" rev-parse HEAD)
  echo "set up beforehand" >"$prepared/prepared-setup.txt"
  spawn_in_folder "$prepared" "$prepared_head"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $mid" | tool_state courier_cleanup)
  check "courier_cleanup only forgets the child" "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "forgotten"' <<<"$cleaned")"
  check "and leaves the prepared worktree as it was" \
    "$([ -f "$prepared/prepared-setup.txt" ] && [ "$(git -C "$prepared" rev-parse HEAD)" = "$prepared_head" ] && echo true || echo false)"
  check "a folder that does not exist is refused, and no session is started" \
    "$(prompt "COURIER-DIRECTORY $WORK/no-such-folder" | tool_state courier_spawn | jq -r '.status == "error" and (.error | tostring | contains("does not exist"))')"

  scenario "a child starts in a folder of another repository and reports back; its isolated session gets a worktree of that repository (#701)"
  child_delay 1000
  git init -q "$second"
  cp "$WORK/project/opencode.json" "$second/opencode.json"
  echo "committed in the second repository" >"$second/prepared-commit.txt"
  git -C "$second" add opencode.json prepared-commit.txt
  git -C "$second" -c user.email=e2e@example.com -c user.name=e2e commit -q -m "second repository"
  second_head=$(git -C "$second" rev-parse HEAD)
  echo "set up beforehand" >"$second/prepared-setup.txt"
  spawn_in_folder "$second" "$second_head"
  check "the child's session is in another project than its parent's" \
    "$([ "$(session_info "$mid" | jq -r '.projectID')" != "$(session_info "$parent" | jq -r '.projectID')" ] && echo true || echo false)"
  check "the isolated session's worktree is one of the second repository" \
    "$([ "$(cd "$leaf_dir" && realpath "$(git rev-parse --git-common-dir)")" = "$(realpath "$second/.git")" ] && echo true || echo false)"
  check "and is recorded with that repository's project" \
    "$([ "$(jq -r '.project' <<<"$leaf_entry")" = "$(session_info "$mid" | jq -r '.projectID')" ] && echo true || echo false)"
  cleaned=$(prompt_in "$mid" "COURIER-CLEANUP $leaf" | tool_state courier_cleanup)
  check "the child's courier_cleanup removes that worktree" \
    "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "removed"' <<<"$cleaned")"
  check "the worktree directory is gone" "$([ ! -e "$leaf_dir" ] && echo true || echo false)"
  cleaned=$(prompt_in "$parent" "COURIER-CLEANUP $mid" | tool_state courier_cleanup)
  check "the parent's courier_cleanup only forgets the child, and the second repository is left as it was" \
    "$(jq -r '.status == "completed" and .metadata.metadata.outcome == "forgotten"' <<<"$cleaned" | grep -qx true && [ -f "$second/prepared-setup.txt" ] && [ "$(git -C "$second" rev-parse HEAD)" = "$second_head" ] && echo true || echo false)"

  scenario "a permission request of a child in another repository is the person's to answer, and the top session is told with the child's report (#701)"
  child_delay 1000
  local request
  out=$(prompt "COURIER-DIRECTORY-ASKS $second")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  request=$(request_of "$mid" 45)
  check "the child's request waits in its own session" "$([ -n "$request" ] && echo true || echo false)"
  check "the person allows it once there" \
    "$([ "$(person "session/$mid/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "the child's command ran, and its report woke the parent" "$(has_text "$parent" "CHILD DONE shell" 45)"
  check "the parent was told of the request once, naming the child and what it asks for" \
    "$(notices_with "$parent" asks | jq -r --arg child "$mid" --arg request "$request" 'length == 1 and (.[0] |
      contains("<courier from=\"" + $child + "\" asks=\"permission\" request=\"" + $request + "\">") and contains("echo courier-asks"))')"
  check "and that it is settled, with the child's report" \
    "$(notices_with "$parent" answered | jq -r --arg request "$request" 'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains("answered=\"once\""))' |
      grep -qx true && told_with_report "$parent" "$request")"
}

run_stall() {
  scenario "a report whose wake a staged revert suppresses is sent again once, then flagged stalled (#218)"
  child_delay 15000
  out=$(prompt "COURIER-STALL")
  root=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  middle=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the root started a middle session" "$([ -n "$middle" ] && echo true || echo false)"
  leaf=$(spawned_by "$middle")
  check "the middle started a leaf" "$([ -n "$leaf" ] && echo true || echo false)"
  for _ in $(seq 1 30); do [ "$(finished "$middle")" = true ] && break; sleep 1; done
  check "the middle ended its turn before the report" "$([ "$(finished "$middle")" = true ] && echo true || echo false)"
  message=$(api "session/$middle/message" | jq -r '.data[0].id')
  staged=$(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$OPENCODE_PASSWORD" -X POST -H 'content-type: application/json' \
    --data "{\"messageID\":\"$message\"}" "$SERVER/api/session/$middle/revert/stage")
  check "the revert is staged on the idle middle" "$([[ $staged == 20* ]] && echo true || echo false)"
  inbox=
  for _ in $(seq 1 40); do
    inbox=$(api "session/$middle/inbox" | jq -r '[.data[] | select(.type == "synthetic")] | first | .id // empty')
    [ -n "$inbox" ] && break
    sleep 1
  done
  check "the leaf's report waits in the middle's inbox ($inbox)" "$([ -n "$inbox" ] && echo true || echo false)"
  watched() { kv get "wake/$middle/$inbox" | jq -r "$1"; }
  check "the courier watches it, waiting in an idle session" "$(watched '.running == false')"
  for _ in $(seq 1 60); do [ "$(watched '.rewoken != null')" = true ] && break; sleep 1; done
  check "the scheduler sent it again under the same inbox id" "$(watched '.rewoken != null')"
  check "which OpenCode took for the message waiting, not a second one" \
    "$(api "session/$middle/inbox" | jq -r --arg id "$inbox" '[.data[] | select(.type == "synthetic")] | length == 1 and .[0].id == $id')"
  for _ in $(seq 1 60); do [ "$(watched '.stalled != null')" = true ] && break; sleep 1; done
  check "still not taken, it is flagged stalled" "$(watched '.stalled != null')"
  summary=$(api_post "rpc/courier/summary?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" "{\"input\":{\"sessionID\":\"$root\"}}" | jq -c '.output')
  echo "  $summary"
  check "the root's tree summary counts the stalled middle" "$(jq -r '.stalled == 1' <<<"$summary")"
  row=$(api_post "rpc/courier/tree?directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")" "{\"input\":{\"sessionID\":\"$root\"}}" |
    jq -c --arg id "$middle" '.output.rows[] | select(.sessionID == $id) | {state, stalled}')
  echo "  $row"
  check "and the panel's row reads it as stalled, since the report arrived" "$(jq -r '.state == "stalled" and (.stalled | type == "number")' <<<"$row")"
}

run_inbox() {
  scenario "the asks inbox lists a child's permission request, and answers it as the TUI does"
  ask_permission ""
  listed=$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -c '.output')
  check "it lists the request, from the parent's tree" \
    "$(jq -r --arg parent "$parent" --arg child "$child" --arg request "$request" '.top == $parent and .sessions[0].sessionID == $child and
      (.permissions | length == 1 and (.[0] | .sessionID == $child and .requestID == $request and .action == "shell" and
        .resources == ["echo courier-asks"]))' <<<"$listed" 2>/dev/null || echo false)"
  check "the child's own session lists the same" "$([ "$(inbox asks "{\"sessionID\":\"$child\"}" | jq -c '.output')" = "$listed" ] && echo true || echo false)"
  check "the inbox answers through OpenCode's reply" "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "the child carried on and reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the parent was told it is settled, once" \
    "$(notices_with "$parent" answered | jq -r --arg request "$request" 'length == 1 and (.[0] | contains("request=\"" + $request + "\"") and contains("answered=\"once\""))')"
  check "and took it with the child's report, in one turn" "$(settled_with_report "$parent" "$request")"
  check "and nothing is left in the inbox" "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r '.output.permissions == [] and .output.questions == []')"

  scenario "the asks inbox answers a child's question through the person's RPC"
  ask_question COURIER-QUESTION
  listed=$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -c '.output')
  question=$(jq -r --arg child "$child" '.questions[] | select(.sessionID == $child) | .requestID' <<<"$listed")
  check "it lists the question, with what it asks" \
    "$([[ $question == question_* ]] && jq -r --arg child "$child" '.questions | length == 1 and (.[0] | .sessionID == $child and (has("stopped") | not) and
      .questions == [{question: "Which greeting?", header: "Greeting", options: [{label: "Hello", description: "Say Hello"}, {label: "Hi", description: "Say Hi"}, {label: "Hey", description: "Say Hey"}]}])' <<<"$listed" || echo false)"
  answered=$(answer_question "$child" "$question" '[["Hi"]]')
  check "the answer went to the child's waiting call" "$([ "$answered" = '{"answered":true,"by":"result"}' ] && echo true || echo false)"
  check "the child got it and reported" "$(has_text "$parent" 'CHILD GOT [["Hi"]]' 45)"
  check "the child's form is gone, and so is the one the parent showed for it" "$([ "$(no_forms "$parent")" = true ] && [ "$(forms_of "$child")" = 0 ] && echo true || echo false)"
  check "the parent was told once that the person answered it, not its own session" \
    "$(turn_ended "$parent"; end_handled "$parent" "$parent" && notices_with "$parent" answered | jq -r --arg question "$question" 'length == 1 and (.[0] | contains("request=\"" + $question + "\"") and contains("was answered by the person (") and (contains("in its own session") | not))' || echo false)"
  check "answering it again passes nothing on" \
    "$(inbox answer "{\"sessionID\":\"$child\",\"requestID\":\"$question\",\"answers\":[[\"Hey\"]]}" | jq -r '.output == {answered: false}')"
  check "and nothing is left in the inbox" "$(inbox asks "{\"sessionID\":\"$parent\"}" | jq -r '.output.permissions == [] and .output.questions == []')"
}

run_unattended() {
  scenario "a child's ask is also a form of courier's in its tree's top session, which wakes nothing"
  child_delay 1000
  out=$(prompt "COURIER-ASK")
  left=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  left_child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  left_requests=$(model_requests "$left")
  left_request=$(request_of "$left_child" 45)
  asked_at=$SECONDS
  out=$(prompt "COURIER-QUESTION")
  asker=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  questioner=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  asker_requests=$(model_requests "$asker")
  question_form=$(form_of "$questioner" "" 45)
  questioned_at=$SECONDS
  out=$(prompt "COURIER-ASK")
  watched=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  watched_child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  watched_request=$(request_of "$watched_child" 45)
  watched_at=$SECONDS
  terminal_reads() { inbox asks "{\"sessionID\":\"$watched\"}" >/dev/null; }
  check "two children ask for permission and one asks a question, each in a tree of its own" \
    "$([ -n "$left_request" ] && [ -n "$question_form" ] && [ -n "$watched_request" ] && echo true || echo false)"
  left_form=$(top_form "$left" "$left_child")
  asker_form=$(top_form "$asker" "$questioner")
  check "the request is a form in its top session: named after the child, marked as courier's with the request it stands for, offering allow once, reject and a reason of the person's own, never always" \
    "$(api "session/$left/form" | jq -r --arg child "$left_child" --arg request "$left_request" '.data | length == 1 and (.[0] |
      .title == "courier · CHILD-ASKS asks permission" and .metadata == {kind: "question", source: "courier", asks: "permission", from: $child, requestID: $request} and
      (.fields | length == 1 and (.[0] | .key == "decision" and .type == "string" and .custom and .required and ([.options[].value] == ["once", "reject"]) and
        (.description | startswith("CHILD-ASKS asks permission: shell echo courier-asks")))))')"
  check "the question is one too, with the fields of the child's own form" \
    "$(jq -r --arg child "$questioner" --argjson own "$(api "session/$questioner/form" | jq -c '[.data[0].fields[] | {key, type, title, options, custom}]')" '.data | length == 1 and (.[0] |
      .title == "courier · CHILD-QUESTION asks" and (.metadata | .kind == "question" and .source == "courier" and .asks == "question" and .from == $child and (.requestID | startswith("question_"))) and
      ([.fields[] | {key, type, title, options, custom}] == $own) and (.fields[0].description == "CHILD-QUESTION asks: Which greeting?"))' <(api "session/$asker/form"))"
  check "neither form woke its top session, whose model was not called and whose turn stays ended" \
    "$([ "$(unwoken "$left" "$left_requests")" = true ] && [ "$(unwoken "$asker" "$asker_requests")" = true ] && echo true || echo false)"

  scenario "with no terminal seen, the person allows a child's permission request once in the top session's form"
  terminal_reads
  ask_permission ""
  form=$(top_form "$parent" "$child")
  check "the person picks Allow once in the top session's form" "$([ -n "$form" ] && answer_top "$parent" "$form" '{"decision":"once"}' || echo false)"
  check "the child's own request was allowed: its command ran and it reported back, which woke the parent" \
    "$(has_text "$parent" "CHILD DONE shell" 45 >/dev/null; report=$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")');
      [[ $report == *"courier-asks"* && $report != *"Refused"* ]] && [ "$(api "session/$child/permission" | jq -r '.data | length')" = 0 ] && echo true || echo false)"
  check "the parent was told once that it is settled, as allowed once, with the child's report" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; [ "$(notices_with "$parent" answered | jq -r 'length == 1 and (.[0] | contains("answered=\"once\""))')" = true ] && told_with_report "$parent" "$request" || echo false)"
  check "the parent's model was called once after the request, for the report" "$(woken_once "$parent" "$asked_requests")"
  check "no form is left in the top session" "$(no_forms "$parent")"

  scenario "the person rejects another in the form with a reason of their own"
  ask_permission ""
  form=$(top_form "$parent" "$child")
  check "the person types why not in the top session's form" "$([ -n "$form" ] && answer_top "$parent" "$form" '{"decision":"Not on this branch"}' || echo false)"
  check "the child's command was refused with the person's reason, and the child carried on and reported back" \
    "$(has_text "$parent" "CHILD DONE shell" 45 >/dev/null; report=$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")');
      [[ $report == *"Not on this branch"* && $report != *"exited with code"* ]] && echo true || echo false)"
  check "the parent was told once that it was refused" \
    "$(reply_time "$parent" "PARENT WOKE" 45 >/dev/null; notices_with "$parent" answered | jq -r 'length == 1 and (.[0] | contains("answered=\"reject\"") and (contains("unattended") | not))')"

  scenario "the person answers a child's question in the top session's form"
  ask_question COURIER-QUESTION
  form=$(top_form "$parent" "$child")
  check "the person picks an answer in the top session's form" "$([ -n "$form" ] && answer_top "$parent" "$form" '{"q0":"Hi"}' || echo false)"
  check "the child carried on with it and reported back, which woke the parent" \
    "$([ "$(has_text "$parent" 'CHILD GOT [["Hi"]]' 45)" = true ] && [ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  check "the child's call returned OpenCode's own result for the answer" \
    "$(question_call "$child" | jq -r '.status == "completed" and .metadata.answers == [["Hi"]] and (.content[0].text | startswith("User has answered your questions: \"Which greeting?\"=\"Hi\"."))')"
  check "the parent was told once that the person answered it" \
    "$(notices_with "$parent" answered | jq -r 'length == 1 and (.[0] | contains("was answered by the person (User has answered your questions: \"Which greeting?\"=\"Hi\""))')"
  check "the parent's model was called once after the question, for the report" "$(woken_once "$parent" "$asked_requests")"
  check "neither session shows a form any more" "$([ "$(no_forms "$parent")" = true ] && [ "$(forms_of "$child")" = 0 ] && echo true || echo false)"

  scenario "an ask answered in the child's own session withdraws the top session's form"
  terminal_reads
  ask_permission ""
  form=$(top_form "$parent" "$child")
  check "the person allows the child's own request once" \
    "$([ -n "$form" ] && [ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && echo true || echo false)"
  check "courier cancelled the form in the top session, saying it is settled" "$(withdrawn "$parent" "$form")"
  check "the child reported back" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  ask_question COURIER-QUESTION
  form=$(top_form "$parent" "$child")
  check "the person answers the child's own question form" "$([ -n "$form" ] && answer_form "$child" "$child_form" '"Hey"' || echo false)"
  check "courier cancelled that form too" "$(withdrawn "$parent" "$form")"
  check "the child got the answer" "$(has_text "$parent" 'CHILD GOT [["Hey"]]' 45)"

  scenario "dismissing courier's form leaves the ask waiting, ends nobody's turn and wakes nobody; opencode run in the top session cancels a form it cannot show, and fails nothing"
  ask_permission ""
  form=$(top_form "$parent" "$child")
  check "the person dismisses the form in the top session" "$([ -n "$form" ] && [ "$(dismiss_form "$parent" "$form")" = 204 ] && echo true || echo false)"
  check "the child's request still waits in a turn that still runs, and the top session's model was not called" \
    "$([ "$(unwoken "$parent" "$asked_requests")" = true ] && [ "$(finished "$child")" = false ] &&
      api "session/$child/permission" | jq -r --arg request "$request" '[.data[].id] == [$request]' || echo false)"
  check "no form takes its place, and the asks still list the request, as one the top session showed" \
    "$([ "$(forms_of "$parent")" = 0 ] && inbox asks "{\"sessionID\":\"$parent\"}" | jq -r --arg request "$request" '[.output.permissions[] | select(.requestID == $request) | .mirrored] == [true]' || echo false)"
  check "the person allows it in the child's session, and the child reports back" \
    "$([ "$(person "session/$child/permission/$request/reply" '{"decision":"once"}')" = 204 ] && [ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  ask_question COURIER-QUESTION
  form=$(top_form "$parent" "$child")
  ran=true
  prompt_in "$parent" "COURIER-SAY Still waiting." >/dev/null || ran=false
  check "a prompt through opencode run in the top session ends well, having cancelled the form with its own message" \
    "$([ "$ran" = true ] && [ -n "$form" ] && [ -n "$(reply_time "$parent" "Still waiting." 15)" ] &&
      form_state "$parent" "$form" | jq -r '.status == "cancelled" and (.message | startswith("This non-interactive run cannot ask the user questions"))' || echo false)"
  check "the child's question still waits in its own session, and takes the person's answer there" \
    "$([ "$(forms_of "$child")" = 1 ] && [ "$(answer_form "$child" "$child_form" '"Hello"')" = true ] && has_text "$parent" 'CHILD GOT [["Hello"]]' 45 || echo false)"

  scenario "stopping a child whose request waits withdraws the top session's form"
  terminal_reads
  ask_permission ""
  form=$(top_form "$parent" "$child")
  check "the child's turn is interrupted, and its request goes with it" \
    "$([ -n "$form" ] && [[ $(person "session/$child/interrupt") == 20* ]] && turn_ended "$child" && [ "$(api "session/$child/permission" | jq -r '.data | length')" = 0 ] && echo true || echo false)"
  check "courier cancelled the form in the top session" "$(withdrawn "$parent" "$form")"

  scenario "ten minutes after they were asked, with no terminal on their trees, the request is refused and the question closed, each with a reason and with its form; one a terminal reads is not"
  refused_after=
  closed_after=
  for tick in $(seq 0 719); do
    [ $((tick % 15)) = 0 ] && terminal_reads
    [ -z "$refused_after" ] && [ "$(api "session/$left_child/permission" | jq -r '.data | length')" = 0 ] && refused_after=$((SECONDS - asked_at))
    [ -z "$closed_after" ] && [ "$(forms_of "$questioner")" = 0 ] && closed_after=$((SECONDS - questioned_at))
    [ -n "$refused_after" ] && [ -n "$closed_after" ] && [ $((SECONDS - watched_at)) -ge 615 ] && break
    [ $((SECONDS - asked_at)) -ge 700 ] && break
    sleep 1
  done
  echo "  the request was settled after ${refused_after:-no} s, the question after ${closed_after:-no} s"
  check "the request nobody answered was settled after ten minutes, not before" \
    "$([ -n "$refused_after" ] && [ "$refused_after" -ge 595 ] && [ "$refused_after" -le 640 ] && echo true || echo false)"
  check "its child's call failed with courier's reason, and the child carried on and reported back" \
    "$(has_text "$left" "CHILD DONE shell" 45 >/dev/null; report=$(api "session/$left/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains("CHILD DONE shell"))] | join("")');
      [[ $report == *"Refused by courier: nobody answered it in ten minutes, and no terminal had a session of this tree open"* && $report != *"exited with code"* ]] && echo true || echo false)"
  check "the parent was told once that courier refused it, and why" \
    "$(reply_time "$left" "PARENT WOKE" 45 >/dev/null; notices_with "$left" answered | jq -r --arg request "$left_request" 'length == 1 and (.[0] |
      contains("answered=\"reject\" request=\"" + $request + "\" unattended=\"true\"") and contains("was refused by courier: nobody answered it in ten minutes, and no terminal had a session of this tree open"))')"
  check "with the request's own notice and the child's report, in one turn" "$(told_with_report "$left" "$left_request")"
  check "the parent's model was called once after the request, for the report" "$(woken_once "$left" "$left_requests")"
  check "the form the top session showed for it was withdrawn" "$(withdrawn "$left" "$left_form")"
  check "the question nobody answered was closed after ten minutes, not before" \
    "$([ -n "$closed_after" ] && [ "$closed_after" -ge 595 ] && [ "$closed_after" -le 640 ] && echo true || echo false)"
  check "its child was told so, carried on without an answer and reported back" "$(has_text "$asker" "CHILD UNATTENDED" 45)"
  check "its question call failed with courier's reason, which its model read as the call's error" \
    "$(question_call "$questioner" | jq -r '.status == "error" and .error.type == "tool.execution" and
      (.error.message | startswith("Courier closed this question without an answer: nobody answered it in ten minutes, and no terminal had a session of this tree open."))')"
  question=$(reply_time "$asker" "PARENT WOKE" 45 >/dev/null; notices_with "$asker" asks | jq -r '.[0] // "" | capture("request=\"(?<id>[^\"]+)\"").id // empty')
  check "the parent was told once that courier closed it, and why" \
    "$(notices_with "$asker" answered | jq -r --arg request "$question" 'length == 1 and (.[0] |
      contains("answered=\"unattended\" request=\"" + $request + "\"") and contains("was closed by courier without an answer: nobody answered it in ten minutes, and no terminal had a session of this tree open"))')"
  check "with the question's own notice and the child's report, in one turn" "$(told_with_report "$asker" "$question" "CHILD UNATTENDED")"
  check "the parent's model was called once after the question, for the report" "$(woken_once "$asker" "$asker_requests")"
  check "the form the top session showed for it was withdrawn" "$(withdrawn "$asker" "$asker_form")"
  check "the request whose asks a terminal read still waits after $((SECONDS - watched_at)) s, with its form" \
    "$([ $((SECONDS - watched_at)) -ge 615 ] && [ -n "$(top_form "$watched" "$watched_child" 1)" ] && api "session/$watched_child/permission" | jq -r --arg request "$watched_request" '[.data[].id] | index($request) != null' || echo false)"
  check "and takes the person's answer" \
    "$([ "$(person "session/$watched_child/permission/$watched_request/reply" '{"decision":"once"}')" = 204 ] && [ -n "$(reply_time "$watched" "PARENT WOKE" 45)" ] &&
      [ "$(notices_with "$watched" answered | jq -r 'length == 1 and (.[0] | contains("answered=\"once\"") and (contains("unattended") | not))')" = true ] && echo true || echo false)"
}

run_busy() {
  scenario "a reported child the person renames at rest reads idle: its busy time, when its latest execution started, is not past its idle time (#400)"
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$child"
  turn_ended "$parent"
  times=$(session_info "$child" | jq -c '.time')
  echo "  $times"
  check "the host stamped when the child's execution started, after it was created and before its turn's end" \
    "$(jq -r '.busy != null and .busy >= .created and .busy <= .idle' <<<"$times")"
  check "the person renames it" "$(patch_session "$child" '{"title":"Renamed at rest"}')"
  for _ in $(seq 1 10); do [ "$(session_info "$child" | jq -r '.title')" = "Renamed at rest" ] && break; sleep 1; done
  times=$(session_info "$child" | jq -c '.time')
  echo "  $times"
  check "the rename stamped its updated time past its last turn's end, and left its busy time where it was" \
    "$(jq -r '.updated > .idle and .busy <= .idle' <<<"$times")"
  check "which reads as finished by its times" "$(finished "$child")"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  row=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" |
    jq -c --arg id "$child" '.output.rows[] | select(.sessionID == $id) | {title, state, idle, report}')
  echo "  $row"
  check "the panel's row reads it idle since that end, reported, by its new title" \
    "$(jq -r --argjson idle "$(jq '.idle' <<<"$times")" '.title == "Renamed at rest" and .state == "idle" and .idle == $idle and .report.state == "reported"' <<<"$row")"
  summary=$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$parent\"}}" | jq -c '.output')
  echo "  $summary"
  check "and the footer counts it idle, not running" "$(jq -r '.running == 0 and .idle == 1' <<<"$summary")"
  listed=$(prompt "COURIER-TREE-OF $parent" | tool_state courier_tree | jq -c --arg child "$child" '.metadata.metadata.sessions[] | select(.sessionID == $child)')
  echo "  $listed"
  check "courier_tree lists it by its new title, its last turn having succeeded before the rename" \
    "$(jq -r '.title == "Renamed at rest" and .outcome == "succeeded" and .updated > .idle' <<<"$listed")"

  scenario "a courier message whose wake was lost is sent again once the child's busy time shows no execution started since; one started since marks it taken (#400)"
  out=$(prompt "COURIER-TEST")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "the child reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$child"
  turn_ended "$parent"
  api_prompt "$child" "COURIER-HOLD"
  for _ in $(seq 1 30); do [ "$(session_info "$child" | jq -r '.time.busy > .time.idle')" = true ] && break; sleep 1; done
  times=$(session_info "$child" | jq -c '.time')
  echo "  $times"
  check "the prompt started an execution, stamped past the child's last turn's end" "$(jq -r '.busy > .idle' <<<"$times")"
  busy=$(jq -r '.busy' <<<"$times")
  wake_row() { kv get "wake/$1/$2" | jq -r "${@:3}"; }
  stale=msg_courier_e2e_stale
  kv set "wake/$child/$stale" "$(jq -nc --arg from "$parent" --argjson at "$((busy - 60000))" \
    '{at: $at, text: ("<courier from=\"" + $from + "\">STALE</courier>"), running: false, idleAt: $at}')" "report/$child/prompt"
  check "the scheduler marked it as the running execution's to take, and sent nothing" \
    "$(for _ in $(seq 1 20); do [ "$(wake_row "$child" "$stale" '.running')" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "it logged no wake again for it" "$(grep -qF "$stale" "$WORK/server.log" && echo false || echo true)"
  check "and the child's transcript got no message of it" "$(api "session/$child/message" | jq -r --arg id "$stale" 'any(.data[]; .id == $id) | not')"
  kv remove "wake/$child/$stale"
  check "the person interrupts the held turn" "$([[ $(person "session/$child/interrupt") == 20* ]] && echo true || echo false)"
  turn_ended "$child"
  busy=$(session_info "$child" | jq -r '.time.busy // empty')
  check "the child is at rest, its execution ended after it started ($busy)" \
    "$([ -n "$busy" ] && [ "$(session_info "$child" | jq -r '.time.idle >= .time.busy')" = true ] && echo true || echo false)"
  taken() { api "session/$1/message" | jq -r --arg id "$inbox" 'any(.data[]; .id == $id)'; }
  at=$(now_ms)
  text="<courier from=\"$parent\">CHILD-REPORT-NOW</courier>"
  inbox=$(api_post "session/$child/synthetic" "$(jq -nc --arg text "$text" --arg from "$parent" \
    '{text: $text, description: ("Message from " + $from), metadata: {source: "courier", from: $from}, delivery: "steer", resume: false}')" | jq -r '.data.id // empty')
  check "a courier message waits in the idle child's inbox ($inbox)" \
    "$([ -n "$inbox" ] && api "session/$child/inbox" | jq -e --arg id "$inbox" 'any(.data[]; .id == $id)' >/dev/null && echo true || echo false)"
  kv set "wake/$child/$inbox" "$(jq -nc --arg text "$text" --arg from "$parent" --argjson at "$at" \
    '{at: $at, text: $text, description: ("Message from " + $from), running: false, idleAt: $at}')" "report/$child/prompt"
  check "the child's busy time is before the message was enqueued: no execution has started for it" \
    "$(session_info "$child" | jq -r --argjson at "$at" '.time.busy < $at')"
  for _ in $(seq 1 75); do [ "$(taken "$child")" = true ] && break; sleep 1; done
  check "the scheduler woke the child again, which took the message" "$(taken "$child")"
  check "the server log says it was woken again" "$(grep -qF "courier wake: $child left message $inbox waiting while idle; woken again" "$WORK/server.log" && echo true || echo false)"
  check "and the wake again started an execution, stamped at or after the message was enqueued" \
    "$(session_info "$child" | jq -r --argjson at "$at" '.time.busy >= $at')"
  check "the child reported again, waking the parent" "$(has_text "$parent" "CHILD DONE AFTER NUDGE" 45)"
  check "and the watch is over" "$(for _ in $(seq 1 10); do [ -z "$(kv get "wake/$child/$inbox")" ] && { echo true; exit; }; sleep 1; done; echo false)"
  turn_ended "$child"
  turn_ended "$parent"
}

run_spawn_native() {
  scenario "a spawn that still passes native starts a standalone child, native: true and native: false alike"
  child_delay 1000
  parent=$(api_post session "{\"location\":{\"directory\":\"$WORK/project\"}}" | jq -r '.data.id')
  api_prompt "$parent" "COURIER-MIXED"
  members=$(for _ in $(seq 1 45); do
    ids=$(texts "$parent" | sed -n 's/.*Started session \(ses_[A-Za-z0-9]*\) in .*/\1/p' | sort -u)
    [ "$(wc -w <<<"$ids")" -eq 2 ] && { echo "$ids"; break; }
    sleep 1
  done)
  check "two children were started" "$([ "$(wc -w <<<"$members")" -eq 2 ] && echo true || echo false)"
  check "neither has an OpenCode parentID, and each has the courier's ruleset" \
    "$(for id in $members; do
        [ "$(session_info "$id" | jq -r '.parentID == null and .permissions == [{ "action": "automation_*", "resource": "*", "effect": "deny" }, { "action": "opencode_session_interrupt", "resource": "*", "effect": "deny" }]')" = true ] || { echo false; exit; }
      done; [ -n "$members" ] && echo true || echo false)"
  check "OpenCode lists no session under the parent" "$(api "session?parentID=$parent" | jq -r '.data | length == 0')"
  check "the roster records neither with a native field" \
    "$(for id in $members; do [ "$(kv get "roster/$parent/$id" | jq -r '(has("native") | not) and .isolated == false')" = true ] || { echo false; exit; }; done; [ -n "$members" ] && echo true || echo false)"
  check "courier_spawn's results name no native" \
    "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_spawn") | .state] |
      length == 2 and all(.status == "completed" and (.metadata | has("native") | not))')"
  check "the parent's role entry is its role alone" \
    "$(role=$(role_entry_of "$parent"); [[ $role == "opencode-courier role: top of the session tree"* ]] && [[ $role != *$'\n'* ]] && [[ $role != *"background-result"* ]] && echo true || echo false)"
  check "each child asks for permission in a request of its own" \
    "$(for id in $members; do [ -n "$(request_of "$id" 45)" ] || { echo false; exit; }; done; [ -n "$members" ] && echo true || echo false)"
  check "and the parent asked the person nothing itself" "$([ "$(own_forms "$parent")" = 0 ] && echo true || echo false)"
  turn_ended "$parent" 30
  check "courier_tree lists both as courier children, neither marked native or subagent" \
    "$(api_prompt "$parent" "COURIER-TREE-OF $parent"; for _ in $(seq 1 30); do listing=$(api "session/$parent/message" | jq -c '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_tree") | .state] | last // empty'); [ -n "$listing" ] && [ "$(jq -r '.status' <<<"$listing")" = completed ] && break; sleep 1; done
      jq -r '.status == "completed" and (.metadata.sessions | length == 2 and all((has("native") | not) and (has("subagent") | not) and has("report")))' <<<"$listing")"
  check "the parent was told of both requests, each the person's to answer" \
    "$(notices_with "$parent" asks | jq -r 'length == 2 and all((contains("shown=") | not) and contains("The person answers it themselves") and contains("courier_answer"))')"
  check "the person answers each request in its child's session" \
    "$(for id in $members; do
        request=$(api "session/$id/permission" | jq -r '.data[0].id // empty')
        [ -n "$request" ] && [ "$(person "session/$id/permission/$request/reply" '{"decision":"once"}')" = 204 ] || { echo false; exit; }
      done; [ -n "$members" ] && echo true || echo false)"
  check "each child's report reached the parent in a message of its own" \
    "$(for id in $members; do [ "$(has_text "$parent" "<courier from=\"$id\" status=\"done\">" 60)" = true ] || { echo false; exit; }; done
      api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic") | .text | select(contains(" status=\"done\">\nCHILD DONE shell"))] | length == 2')"
  check "OpenCode told the parent of neither child's turn end: the reports are the courier's alone" \
    "$(api "session/$parent/message" | jq -r '[.data[] | select(.type == "synthetic" and .metadata.source == "subagent")] | length == 0')"
  turn_ended "$parent" 30

  scenario "native: true with isolate: true starts an isolated child"
  child_delay 1000
  worktrees=$(git -C "$WORK/project" worktree list | wc -l)
  out=$(prompt "COURIER-NATIVE-ISOLATE")
  parent=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  child=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "courier_spawn started it, naming no native" \
    "$(tool_state courier_spawn <<<"$out" | jq -r '.status == "completed" and (.metadata.metadata | (has("native") | not) and (.sessionID | startswith("ses_")))')"
  check "it runs in a worktree of its own, with no OpenCode parentID" \
    "$([ "$(git -C "$WORK/project" worktree list | wc -l)" = $((worktrees + 1)) ] && [ "$(session_info "$child" | jq -r '.parentID == null')" = true ] && echo true || echo false)"
  check "the roster records it as isolated, with no native field" "$(kv get "roster/$parent/$child" | jq -r '.isolated == true and (has("native") | not)')"
  check "it reported back, waking the parent" "$([ -n "$(reply_time "$parent" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$child"
  turn_ended "$parent"
  check "courier_cleanup removes its worktree" \
    "$(prompt_in "$parent" "COURIER-CLEANUP $child" | tool_state courier_cleanup | jq -r '.status == "completed" and .metadata.metadata.outcome == "removed"')"
}

run_stored_native() {
  scenario "a roster entry 1.1.0 wrote with native: true, its session OpenCode's subagent of its parent, lists once, as the courier child it is"
  child_delay 1000
  out=$(prompt "COURIER-TEST")
  top=$(jq -r 'select(.type == "tool_use") | .sessionID' <<<"$out" | head -1)
  mid=$(tool_state courier_spawn <<<"$out" | jq -r '.metadata.metadata.sessionID')
  check "a child of the top reported back" "$([ -n "$mid" ] && [ -n "$(reply_time "$top" "PARENT WOKE" 45)" ] && echo true || echo false)"
  turn_ended "$mid"
  turn_ended "$top"
  rules='[{"action":"automation_*","resource":"*","effect":"deny"},{"action":"opencode_session_interrupt","resource":"*","effect":"deny"}]'
  leaf=$(api_post session "{\"parentID\":\"$mid\",\"title\":\"Stored native\",\"permissions\":$rules,\"metadata\":{\"courier\":{\"parentID\":\"$mid\"}}}" | jq -r '.data.id')
  kv set "roster/$mid/$leaf" "$(jq -nc --arg leaf "$leaf" --arg mid "$mid" --arg directory "$WORK/project" --argjson at "$(now_ms)" \
    '{ sessionID: $leaf, parentID: $mid, title: "Stored native", directory: $directory, isolated: false, createdAt: $at, reports: "status", native: true }')" "roster/$top/$mid"
  kv set "roster-by-child/$leaf" "{\"ancestors\":[\"$mid\",\"$top\"]}" "roster/$top/$mid"
  kv set "report/$leaf/prompt" "{\"at\":$(now_ms)}" "roster/$top/$mid"
  check "a session OpenCode lists under the child, as 1.1.0 started one with native: true, is on the child's roster with the field" \
    "$([ -n "$leaf" ] && [ "$(api "session?parentID=$mid" | jq -r --arg leaf "$leaf" '[.data[].id] | index($leaf) != null')" = true ] &&
      [ "$(kv get "roster/$mid/$leaf" | jq -r '.native == true and .isolated == false')" = true ] && echo true || echo false)"
  listing=$(prompt_in "$top" "COURIER-TREE-OF $top" | tool_state courier_tree)
  echo "  $(jq -c '[.metadata.metadata.sessions[] | {sessionID, depth, parentID, subagent, native, report}]' <<<"$listing")"
  check "courier_tree lists it once, under its parent, owing a report, with no subagent or native mark" \
    "$(jq -r --arg mid "$mid" --arg leaf "$leaf" '.status == "completed" and (.metadata.metadata.sessions | length == 2 and
      (map(select(.sessionID == $leaf)) | length == 1 and (.[0] | .parentID == $mid and .depth == 2 and .report.owes == true and (has("subagent") | not) and (has("native") | not))))' <<<"$listing")"
  directory=$(node -p 'encodeURIComponent(process.argv[1])' "$WORK/project")
  panel=$(api_post "rpc/courier/tree?directory=$directory" "{\"input\":{\"sessionID\":\"$top\"}}" | jq -c '.output.rows')
  check "the panel has one row for it, with no subagent or native mark" \
    "$(jq -r --arg mid "$mid" --arg leaf "$leaf" 'length == 2 and (map(select(.sessionID == $leaf)) | length == 1 and (.[0] | .parentID == $mid and .depth == 2 and .report.state == "owed" and (has("subagent") | not) and (has("native") | not)))' <<<"$panel")"
  check "the status entry counts it with its parent" \
    "$(api_post "rpc/courier/summary?directory=$directory" "{\"input\":{\"sessionID\":\"$top\"}}" | jq -r '.output | .running + .waiting + .idle + (.stalled // 0) == 2')"

  scenario "it reports to its parent like any child, and OpenCode's own message at its turn end makes its parent owe nothing"
  child_delay 1000
  api_prompt "$leaf" "You were started by session $mid through opencode-courier. Report back to your parent."
  check "its report reached its parent, in a courier message" "$(has_text "$mid" "<courier from=\"$leaf\" status=\"done\">" 45)"
  check "and settled what it owed" "$(for _ in $(seq 1 20); do [ "$(reported "$leaf")" = true ] && { echo true; exit; }; sleep 1; done; echo false)"
  check "OpenCode told its parent of its turn end too, in a message of its own" \
    "$(for _ in $(seq 1 30); do api "session/$mid/message" | jq -e --arg leaf "$leaf" '[.data[] | select(.type == "synthetic" and .metadata.source == "subagent" and .metadata.childID == $leaf)] | length >= 1' >/dev/null && { echo true; exit; }; sleep 1; done; echo false)"
  check "its parent read that message" "$(has_text "$mid" "SAW SUBAGENT END" 30)"
  turn_ended "$leaf"
  turn_ended "$mid"
  check "neither message made its parent owe a report: it was not reminded, and the top was told nothing" \
    "$(sleep 2; [ "$(reported "$mid")" = true ] && [ "$(notices_with "$mid" reminder | jq length)" = 0 ] && [ "$(notices_with "$top" ended | jq length)" = 0 ] && echo true || echo false)"
  check "courier_tree shows it reported done" \
    "$(prompt_in "$top" "COURIER-TREE-OF $top" | tool_state courier_tree | jq -r --arg leaf "$leaf" '.status == "completed" and
      (.metadata.metadata.sessions | map(select(.sessionID == $leaf)) | length == 1 and (.[0].report | .owes == false and .status == "done"))')"

  scenario "it is stopped with its parent and cleaned up by it, and is OpenCode's subagent alone from then on"
  stopped=$(prompt_in "$top" "COURIER-SUBTREE-STOP $mid" | tool_state courier_stop)
  echo "  $(jq -c '.metadata.metadata.stopped' <<<"$stopped")"
  check "courier_stop reached it before its parent, as a courier child" \
    "$(jq -r --arg mid "$mid" --arg leaf "$leaf" '.status == "completed" and (.metadata.metadata.stopped | map([.sessionID, .outcome, has("subagent")]) == [[$leaf, "idle", false], [$mid, "idle", false]])' <<<"$stopped")"
  check "and noted it stopped" "$([ -n "$(kv get "report/$leaf/stopped")" ] && echo true || echo false)"
  api_prompt "$mid" "COURIER-CLEANUP $leaf"
  cleaned=""
  for _ in $(seq 1 30); do
    cleaned=$(api "session/$mid/message" | jq -c '[.data[] | select(.type == "assistant") | .content[]? | select(.type == "tool" and .name == "courier_cleanup") | .state] | last // empty')
    [ -n "$cleaned" ] && [ "$(jq -r '.status' <<<"$cleaned")" != running ] && break
    sleep 1
  done
  check "its parent's courier_cleanup forgot it" "$(jq -r --arg leaf "$leaf" '.status == "completed" and .metadata.outcome == "forgotten" and .metadata.sessionID == $leaf' <<<"${cleaned:-null}")"
  check "its roster entry and report state are gone" \
    "$([ -z "$(kv get "roster/$mid/$leaf")$(kv get "roster-by-child/$leaf")$(kv get "report/$leaf/prompt")$(kv get "report/$leaf/settled")$(kv get "report/$leaf/stopped")" ] && echo true || echo false)"
  turn_ended "$mid"
  check "the session is still there, and courier_tree lists it as OpenCode's subagent of its parent, owing no report" \
    "$([ "$(status_of "$leaf")" = 200 ] && prompt_in "$top" "COURIER-TREE-OF $top" | tool_state courier_tree | jq -r --arg mid "$mid" --arg leaf "$leaf" '.status == "completed" and
      (.metadata.metadata.sessions | map(select(.sessionID == $leaf)) | length == 1 and (.[0] | .subagent == true and .parentID == $mid and (has("report") | not) and (has("native") | not)))')"
}

run_plugin_add() {
  scenario "opencode plugin add installs the packed package and its tools load"
  stop_server
  rm -rf "$WORK/pack"
  mkdir -p "$WORK/pack"
  (cd "$ROOT" && npm pack --pack-destination "$WORK/pack" >"$WORK/pack.log" 2>&1) || { cat "$WORK/pack.log"; exit 1; }
  tarball=$(ls "$WORK"/pack/*.tgz)
  REGISTRY_PORT=$REGISTRY_PORT REGISTRY_TARBALL=$tarball REGISTRY_MANIFEST=$ROOT/package.json node "$ROOT/e2e/registry.mjs" >"$WORK/registry.out" 2>&1 </dev/null &
  REGISTRY_PID=$!
  for _ in $(seq 1 10); do curl -sf "http://127.0.0.1:$REGISTRY_PORT/opencode-courier" >/dev/null && break; sleep 1; done
  curl -sf "http://127.0.0.1:$REGISTRY_PORT/opencode-courier" >/dev/null || { echo "stand-in registry did not start"; cat "$WORK/registry.out"; exit 1; }
  export npm_config_registry="http://127.0.0.1:$REGISTRY_PORT/"
  added=$( (cd "$WORK/project" && "$OPENCODE" plugin add opencode-courier </dev/null >"$WORK/plugin-add.log" 2>&1) && echo ok || echo failed)
  "$OPENCODE" service stop >/dev/null 2>&1 </dev/null || true
  check "plugin add installed it" "$([ "$added" = ok ] && echo true || echo false)"
  check "and added it to the global config" \
    "$(jq -r '.plugins | index("opencode-courier") != null' "$XDG_CONFIG_HOME/opencode/opencode.json" 2>/dev/null || echo false)"
  jq 'del(.plugins)' "$WORK/project/opencode.json" >"$WORK/project/opencode.json.new"
  mv "$WORK/project/opencode.json.new" "$WORK/project/opencode.json"
  log_start=$(($(wc -l <"$WORK/server.log") + 1))
  start_server
  out=$(prompt "COURIER-TREE-OF ses_missing")
  check "its courier_tree tool runs" "$(tool_state courier_tree <<<"$out" | jq -r '.status == "completed" and (.metadata.metadata.sessions | length == 0)')"
  entrypoint=$(tail -n +"$log_start" "$WORK/server.log" |
    sed -n 's|.*msg="loading plugin" id=opencode-courier entrypoint=file://\([^ ]*/node_modules/opencode-courier/dist/index\.js\).*|\1|p' | head -1 || true)
  check "loaded from the installed package" "$([ -n "$entrypoint" ] && echo true || echo false)"
  integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | base64 | tr -d '\n')"
  locked=$(jq -r '.packages["node_modules/opencode-courier"] | "\(.resolved) \(.integrity)"' \
    "${entrypoint%/node_modules/opencode-courier/dist/index.js}/package-lock.json" 2>/dev/null || true)
  check "built from the packed tarball" \
    "$([ "$locked" = "http://127.0.0.1:$REGISTRY_PORT/opencode-courier/-/$(basename "$tarball") $integrity" ] && echo true || echo false)"

  host_version() {
    local bin
    bin=$(command -v "$OPENCODE") || return 1
    node -e '
      const fs = require("node:fs"), path = require("node:path")
      const dir = path.dirname(fs.realpathSync(process.argv[1]))
      for (const file of [path.join(dir, "..", "package.json"), path.join(dir, "package.json")]) {
        try {
          const pkg = JSON.parse(fs.readFileSync(file, "utf8"))
          if (pkg.name === "@opencode/cli" && pkg.version) { console.log(pkg.version); process.exit(0) }
        } catch {}
      }
      process.exit(1)
    ' "$bin" 2>/dev/null || "$OPENCODE" --version | sed 's/^[^0-9]*//'
  }

  pin=$(jq -r '.devDependencies["@opencode/plugin"]' "$ROOT/package.json")
  host=$(host_version)
  check "the plugin's log lines reach the server log" "$(grep -qF "courier watch: following" "$WORK/server.log" && echo true || echo false)"
  if [ "$host" = "$pin" ]; then
    echo "the server log names no version mismatch: OpenCode $host is the pinned version"
    check "no line says the version differs" "$(grep -qF "was built and tested against OpenCode" "$WORK/server.log" && echo false || echo true)"
  else
    echo "the server log names the version mismatch: OpenCode $host is not the pinned $pin"
    check "a line names the pin and this server's version" \
      "$(grep -qF "was built and tested against OpenCode $pin; this server is $host (" "$WORK/server.log" && echo true || echo false)"
  fi
  check "no line says the versions could not be compared" "$(grep -qF "cannot compare the OpenCode version" "$WORK/server.log" && echo false || echo true)"
}

run_epilogue() {
  scenario "the work an unloading instance started finished before its location closed"
  check "no prune, cut-off notice or pending relay failed" \
    "$(grep -qE "courier roster prune:|courier question: stored questions:|courier watch: could not relay pending requests:" "$WORK/server.log" && echo false || echo true)"
}

for group in $GROUP_LIST; do
  group_start=$SECONDS
  "run_${group//-/_}"
  end_scenario
  echo "group $group: $((SECONDS - group_start)) s"
done
run_epilogue

[ -s "$WORK/stalled" ] && failures=$((failures + $(wc -l <"$WORK/stalled")))
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed; rerun with KEEP=1 to keep the server and model logs"
  exit 1
fi
echo "all checks passed"
