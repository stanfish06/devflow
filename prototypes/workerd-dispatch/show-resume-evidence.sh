#!/usr/bin/env bash
set -euo pipefail

# Accept a native Claude transcript or a verifier run directory.
transcript=${1:?Pass a native Claude transcript or a verifier run directory}
if [[ -d $transcript ]]; then
  run=$transcript
  if ! session=$(jq -er '(.thread // .candidate) | select(type=="string" and test("^[0-9a-fA-F-]{36}$"))' "$run/before-resume.json"); then
    echo 'Expected a --claude-sdk run directory with a native session ID in before-resume.json, or a Claude transcript file.' >&2
    exit 1
  fi
  shopt -s nullglob
  matches=("${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$session.jsonl")
  if (( ${#matches[@]} != 1 )); then
    echo "Expected one Claude transcript for $session, found ${#matches[@]}" >&2
    exit 1
  fi
  transcript=${matches[0]}
fi

bun "$(dirname "$0")/transcript-records.ts" "$transcript" | jq -ers '
  def blocks: .message.content | if type == "string" then [{type:"text", text:.}] else . // [] end;
  (map(.type == "user" and .isMeta != true and any(blocks[]; .type == "text" and .text == "resume"))
   | rindex(true) // error("No user resume message")) as $i
  | .[$i+1:] as $later
  | ($later | map(.type == "user" and .isMeta != true and any(blocks[]; .type == "text") and (any(blocks[]; .type == "tool_result") | not)) | index(true)) as $next
  | (.[$i:$i+1] + $later[:($next // ($later|length))]) as $turn
  | [$turn[] | select(.type == "assistant") | blocks[] | select(.type == "tool_use" and .name == "Bash")] as $calls
  | [$turn[] | select(.type == "user") | blocks[] | select(.type == "tool_result")] as $results
  | (first($calls[] as $c | $results[] | select(.tool_use_id == $c.id)
      | (.content | if type == "array" then map(.text // "") | join("") else . end | fromjson?) as $state
      | select($state.last_committed != null) | {call:$c, state:$state})
     // error("No Bash result containing the committed count after resume")) as $read
  | ($calls | map(.id) | index($read.call.id)) as $j
  | "Claude session  \($turn[0].sessionId)",
    "User message    resume",
    "Claude Bash     \($read.call.input.command)",
    "Bash returned   \($read.state|tojson)",
    ($calls[$j+1:][] | "Claude Bash     \(.input.command)")
'
