#!/usr/bin/env bash
set -eu
# Only the agent supplies the starting number. The worker acknowledges each committed step.
for ((n=$1; n<=100; n++)); do
  curl --fail --silent --show-error --max-time 2 -X PUT "$2/$n"
  printf '\n'
  sleep 0.15
done
