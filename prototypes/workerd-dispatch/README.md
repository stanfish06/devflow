# Durable dispatch prototype

Set `DEVFLOW_WORKER_OFFLINE=1` to install the pinned workerd binary exclusively from the Bun cache. The default dispatch, counter, hosted, and Codex verifiers can all run without an inference provider.

## Durable Object with the Claude Agent SDK

From the DevFlow root, with workspace dependencies installed and Claude Code signed in, run:

```sh
bun run prototypes/workerd-dispatch/verify.ts --claude-sdk
```

The worker dispatches two live Haiku turns through the local SDK host. The Durable Object
stores a candidate Claude session ID before dispatch and confirms it after the SDK returns a successful turn. Claude Code writes its transcript
on the host and executes Bash there. Each loop iteration commits one number to the
worker's `numbers` table. The verifier kills workerd and the SDK host's process group
mid-loop, starts both again on the same storage, and sends only `resume`. The worker
passes the saved ID as the SDK's `resume` option. Claude reads the checkpoint and launches
a new Bash loop. Recovery requires the worker database and Claude's session files to survive.

The verifier prints the resumed Bash call and its actual tool result. To inspect the
same evidence again without invoking a model, pass the printed run directory:

```sh
./prototypes/workerd-dispatch/show-resume-evidence.sh "$run"
```

While the job is running, `GET /jobs/<id>/inspect` returns the committed number,
session ID, native transcript path once available, and recorded state reads.
The verifier authenticates inspect and turn requests with a run-local bearer token. Its SDK bridge binds one job to one session. Each state read requires an active turn lease and records that turn’s ID. `before-resume.json` and
`after-resume.json` capture that endpoint. The SDK host binds to loopback.
Set `DEVFLOW_CLAUDE_PORT` to override its port or `DEVFLOW_CLAUDE_MODEL` to select a model.

## Durable Object with native Codex

```sh
bun run prototypes/workerd-dispatch/verify.ts --codex
bun run prototypes/workerd-dispatch/verify.ts --codex --live
```

Both modes start a real `codex app-server`. The first uses a local Responses
API fixture with an isolated Codex home; the second uses the authenticated
provider and transcript storage configured for Codex. Live runs prefer the installed managed app-server binary and inherit its configured model and reasoning effort. Set `DEVFLOW_CODEX_BIN` to select a specific executable. The
worker connects via a loopback WebSocket, sends `thread/start`, saves the native
thread ID and transcript path in SQLite, and sends the job as a turn.
After both processes are killed, the verifier starts new processes and sends
only `resume` to the worker. The worker uses `thread/resume` before starting
that turn. Codex runs the shell tool and queries the job's state endpoint. Each shell receives its turn’s immutable lease-file path. The verifier checks that the original counting shell exits. The offline verifier also releases a delayed first-turn shell after the resumed agent reads state and checks that its attempt to commit the next number returns HTTP 409.

The run directory has `before-resume.json` and `after-resume.json`. Both include
the native thread ID, transcript path, committed count and recorded state
reads. `DEVFLOW_WORKER_PORT` and `DEVFLOW_CODEX_PORT` override the two local
ports. Use a trusted local environment for this prototype's loopback listeners.

## Worker-hosted agent

```sh
bun run prototypes/workerd-dispatch/verify.ts --hosted
bun run prototypes/workerd-dispatch/verify.ts --hosted --claude
```

The first command uses a fixture model. The second requests model decisions
from the authenticated Haiku CLI with its built-in tools disabled and its
session persistence turned off. Both run the tool loop inside the Durable
Object. The worker builds each inference request from its SQLite transcript,
executes the selected tool, and records its result. A local adapter runs the
shell child and forwards inference requests.

The test kills workerd at an undisclosed intermediate count. The child's next
write fails and the child exits. A fresh workerd opens the database, marks the
unanswered tool call interrupted, and receives only `resume`. The transcript
must show a state read and a new count call starting at the next number.
The verifier checks that the committed rows contain exactly 1–100. A lost host reply retries the same call ID so the host can report the original child’s exit. The run directory contains `before-resume.json` and
`transcript.json`; the underlying SQLite tables are `transcript`,
`pending`, and `numbers`.

## External DevFlow runner comparison

Run the interrupted loop with DevFlow's Claude runner from the repository root:

```sh
bun run prototypes/workerd-dispatch/verify.ts --counter --claude
```

This uses two Haiku turns in one DevFlow session. Each confirmed number is a
SQLite row committed by the Durable Object. The verifier kills workerd at a
random intermediate count. The shell loop exits on its next failed write and
DevFlow finishes saving the turn. The verifier starts a new workerd process and
a fresh DevFlow daemon using the host and session identity in `session.json`.
The sole follow-up message is `resume`. DevFlow restores Claude's provider
session. Claude queries the original job's state and chooses the next number.

The verifier uses a separate inspection endpoint so its reads never count as
agent reads. Compare `before-resume.json` and `after-resume.json`, or query
the job's SQLite file:

```sql
SELECT last_committed FROM state_reads ORDER BY rowid;
SELECT min(n), max(n), count(*) FROM numbers;
```

Run the counter to see a checkpoint resume without model calls:

```sh
bun run prototypes/workerd-dispatch/verify.ts --counter
```

The first workerd prints 1 through 50 and is killed. The verifier starts another
workerd on the same SQLite directory and sends the same dispatch request. The
second process prints 51 through 100. The verifier compares both stdout logs and
writes the full recovered sequence to `numbers.txt`.

From the DevFlow root, run the restart test with a fixture runner:

```sh
bun run prototypes/workerd-dispatch/verify.ts
```

To use the existing DevFlow Claude runner, start the local DevFlow stack, sign
in to Claude Code on the host, and export `DEVFLOW_PAT` in the shell running the
test. The verifier takes the API and sync URLs from `bun run devflow status` and
uses the local Caddy CA for TLS.

```sh
bun run prototypes/workerd-dispatch/verify.ts --claude
```

To check just the two service addresses and TLS, run:

```sh
bun run prototypes/workerd-dispatch/verify.ts --check-stack
```

The live test uses Claude Haiku by default. Set `DEVFLOW_CLAUDE_MODEL` to select
another Claude model. The test creates one DevFlow task and session and asks the
agent to write a short Markdown report in the verifier's working directory.

The verifier installs pinned native workerd in a fresh directory under
`~/.devflow/workerd-prototype/` and prints the path. It supports Linux and macOS
on x64 and arm64. Set `DEVFLOW_WORKER_PORT` to change the default loopback
port of 48741.

The Durable Object hands off the job ID to a loopback runner bridge. The bridge
keeps the runner process alive across a workerd restart and starts at most one
runner per job for the lifetime of the verifier. The verifier sends SIGKILL
after the runner reports that it is active, restarts workerd against the same
SQLite state, and checks that the original job ID returns the report. In Claude
mode, runner readiness means DevFlow wrote the session IDs and the automation
process is still active.

Recovery covers a workerd process failure. The bridge keeps its launch record
in memory, so bridge or host recovery would require a persistent runner registry
or reconnection through DevFlow's session API.

The run directory contains `recovery.jsonl`, which records dispatch, the observed
running job, confirmed SIGKILL, restart, report validation, and duplicate
dispatch. Every event includes the job ID. The running event in Claude mode
includes the DevFlow session and runner PID. The completion event includes the
launch count and the SHA-256 of `report.md`. SQLite holds the latest job state.
