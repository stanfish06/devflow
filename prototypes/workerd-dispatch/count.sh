#!/usr/bin/env bash
set -eu
# Only the agent supplies the starting number. The worker acknowledges each committed step.
[[ $# -eq 2 && $1 =~ ^([1-9][0-9]?|100)$ && -n $2 ]] || { echo "Usage: count.sh START(1..100) ENDPOINT" >&2; exit 2; }
for ((n=10#$1; n<=100; n++)); do
  curl --fail --silent --show-error --max-time 2 -X PUT "$2/$n"
  printf '\n'
  sleep 0.15
done
