#!/usr/bin/env bash
set -euo pipefail
if ! { command -v dmtcp_launch >/dev/null && [[ $(dmtcp_launch --version 2>&1) == *"4.2.0"* ]]; }; then
  exec nix shell --impure --expr 'with import <nixpkgs> {}; dmtcp.overrideAttrs (_: {
    version = "4.2.0"; src = builtins.fetchTarball {
      url = "https://github.com/dmtcp/dmtcp/archive/refs/tags/v4.2.0.tar.gz";
      sha256 = "sha256-Cuy03xZ+6damxFsTBLPNYQ0BP/S90B6N35jlSYLoCgE=";
    };
  })' -c bash "$0"
fi
umask 077
root="${DEVFLOW_HOME:-$HOME/.devflow}/workerd-prototype"
mkdir -p "$root"
run=$(mktemp -d "$root/bash-XXXXXX")
printf 'Run directory: %s\n' "$run"
cd "$run"
mkdir images tmp
# The checkpoint contains process memory. Launch the test with only the required environment.
clean=(env -i "HOME=$run" "PATH=$PATH" "DMTCP_TMPDIR=$run/tmp")
portfile="$run/port"
cleanup() {
  if [[ -s "$portfile" ]]; then
    timeout -k 2 5 "${clean[@]}" dmtcp_command -p "$(<"$portfile")" --quit >> coordinator.log 2>&1 || true
  fi
  if [[ -n ${original:-} ]] && kill -0 "$original" 2>/dev/null; then
    kill -KILL "$original" 2>/dev/null || true
    wait "$original" 2>/dev/null || true
  fi
}
trap cleanup EXIT
cat > job.sh <<'JOB'
set -eu
nonce="$RANDOM-$RANDOM-$RANDOM"
for ((i=1; i<=100; i++)); do
  printf '%s %s\n' "$i" "$nonce" >> output
  sleep 0.1
done
JOB
"${clean[@]}" dmtcp_launch --new-coordinator --coord-port 0 --port-file "$portfile" --ckptdir "$run/images" bash job.sh >launch.log 2>&1 &
original=$!
deadline=$((SECONDS+30))
while [[ ! -s output ]] || (( $(wc -l < output) < 30 )); do
  kill -0 "$original" || { cat launch.log; exit 1; }
  (( SECONDS < deadline )) || { echo 'Timeout waiting for output'; exit 1; }
  sleep 0.1
done
timeout -k 2 30 "${clean[@]}" dmtcp_command -p "$(<"$portfile")" --kcheckpoint > checkpoint.log 2>&1 || [[ $? == 2 ]]
deadline=$((SECONDS+10))
while kill -0 "$original" 2>/dev/null; do
  (( SECONDS < deadline )) || { echo "Checkpoint completed but original process did not exit" >&2; exit 1; }
  sleep 0.1
done
wait "$original" || true
original=
rg -q "checkpointed and killed" checkpoint.log
cut=$(wc -l < output)
((cut > 0 && cut < 100))
printf 'Original process stopped after %s lines.\n' "$cut"
shopt -s nullglob
images=(images/*.dmtcp)
(( ${#images[@]} > 0 )) || { echo "No completed checkpoint images. Inspect $run/images and $run/launch.log" >&2; exit 1; }
portfile="$run/restart-port"
timeout 40 env -i "HOME=$run" "PATH=$PATH" "DMTCP_TMPDIR=$run/tmp" dmtcp_restart --new-coordinator --port 0 --port-file "$portfile" "${images[@]}" > restore.log 2>&1
awk 'NR==1 {nonce=$2} NF!=2 || $1!=NR || $2!=nonce {bad=1} END { exit (bad || NR!=100) }' output
printf 'Restored image continued from %s to 100 with the same shell-local nonce.\n' "$((cut+1))"
