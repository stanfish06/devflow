## Setup
```sh
nix develop
bun install
bun run devflow setup   # once: keys, config, containers, database migrations, agent image
bun run devflow up      # Ctrl-C stops everything
```

Open https://app.devflow.localhost:47443. You are signed in as the local user.

1. Settings → Projects → Add project: the repository's remote (`git@github.com:you/repo.git`), a
   name, and the path of an existing checkout. Each task gets its own worktree and branch.
2. Pick a size in the composer: Small (implement, then PR), Medium (RPI: research questions →
   research → design → outline → implement → PR), Large (PRD/TDD), or "Don't know yet".
3. Type the prompt and send. Approve commands in the thread when the permission mode asks.

Other commands:

| Command | Does |
|---|---|
| `bun run devflow up --dev` | UI on the Vite dev server with hot reload |
| `bun run devflow status` | URLs and container state |
| `bun run devflow down` | stop the containers (data stays in Docker volumes) |
| `bun run devflow env` | the generated environment (secrets masked) |
| `bun run devflow api --help` | the CLI against this stack, e.g. `bun run devflow api sync tasks` |
| `bun run devflow e2e` | Playwright end-to-end tests against the running stack (installed Chrome) |
| `bun run devflow desktop` | the native desktop client (`apps/desktop`, macOS and Linux) against the running stack; needs `nix develop` for Rust, extra arguments go to cargo (e.g. `--release`) |
| `bun run devflow up --port 48443` | run on 48443 (all ports shifted with it); later commands keep the port |
| `bun run devflow remote <ssh-host>` | make another machine (e.g. a `cloud` VM: `bun run devflow remote vm`) a host of this server, listed in the host picker while it runs |
| `bun run devflow setup-vm` | build the base VM that agent VMs clone (Ubuntu image download plus provisioning, 15-30 minutes, once per VM template), so the first VM task after `up` does not wait on it. Refuses while a daemon or another base build is running |
| `bun run devflow vm [ls \| shell <name> \| stop <name> \| rm <name>]` | list the agent VMs, open a shell in one, stop or delete one |
| `bun run devflow clean [--yes] [--force] [--days N] [--no-gh]` | show, then with `--yes` free, disk: worktrees (and VMs) of archived, done or merged tasks, `node_modules` of worktrees idle `N` days (default 7), logs older than 14 days. Worktrees with uncommitted or unpushed work or a running session are kept (`--force` drops the first two) |

## Project workers

In the minimalist sidebar, open a project's menu and choose **New worker**. You can also choose **Board → New worker** and select a project. Enter a prompt such as “Update PR #42 to address the review comments.” Select the agent, host, permissions and GitHub account as you would for a project task. **Start worker** opens its card on the board. The adjacent menu lets you **Save as draft** and start it later.

The card shows the worker and its primary agent separately. Open it to read the conversation or respond to an approval. **Pause worker** requests an interrupt. After the agent acknowledges it, **Resume worker** continues the assignment on the same board card. **Kill worker** requests cancellation and permanently disables supervision for that worker. Its task, conversation and worktree remain available for inspection.

Each started worker has its own SQLite database at `$DEVFLOW_HOME/workers/<stack>/state/devflow-supervised-task-v1/<object>.sqlite`. The default `DEVFLOW_HOME` is `~/.devflow`. The API remembers the directory for each PostgreSQL database across listener-port changes. The workerd process holds an exclusive lock on its stack directory. The API uses Python 3 on Linux and macOS to pass that lock through process startup and to stop workerd when the API exits. The Nix shell and API image include Python 3.

In SQLite, `worker_identity` holds the board task ID. `worker_journal` and `worker_journal_chunks` hold the assignment, agent messages, tool calls and reported results. Bash results include the call ID, output and exit information supplied by the provider. Codex supplies combined output. Claude can supply separate stdout and stderr. The supervisor uses workerd’s internal `_cf_KV` storage for its task ID, enrollment, retry budget and recovery receipt. A job saves its own progress through `job.commit`.

PostgreSQL holds the board card and agent status. Its `worker_journal_events` table retains reported provider payloads alongside committed board events so the supervisor can deliver them to SQLite and rebuild the journal. A recovery turn combines the journal with the full pending instruction, including messages the user queued together.

For a container deployment, mount a named volume at `/home/hono/.devflow/workers` and reattach it when replacing the API. If an older container wrote journals into its own filesystem, stop it and copy that directory into the volume before starting its replacement. If an upgrade changes the database login or API port before a mapping exists, set `DEVFLOW_WORKER_STATE_DIR` to the existing stack directory.

From the DevFlow checkout, pass the task ID from the card URL to print the SQLite file path and its ordered journal. The command opens the database read-only and works while the API is offline.

```sh
bun run scripts/inspect-worker.ts <board-task-uuid>
```

The `worker_transcript` SQLite view reassembles large payloads. Its `tool_call_id` and `tool_result_for_id` columns match commands to results.

On recovery, the host reopens the native conversation when available. If the transcript is missing, the runner starts a new native conversation on the same DevFlow session using the original assignment and recent journal entries. The recovery prompt reserves space for the latest completed tool and its input. SQLite retains the reported payload. Results that exceed the daemon’s request limit carry a truncation marker. A native command can begin before its notification is saved. After a crash the agent must inspect the worktree or remote operation before retrying work with an unknown outcome. A completed turn stays idle.

### Delegate from a task agent

Start a project task and ask, for example, “Spawn a worker to resolve issue #42. When it has a draft PR, ask it to update the tests.” Claude and Codex can create a child worker, send it follow-up prompts, and list or inspect their workers. Each child gets a board card in the same project. Once a job is accepted by the child, pausing or killing the parent leaves that job under the child’s controls. Start a fresh Codex task to use these tools if its native thread predates the upgrade.

For checkpointed work, the agent can call `devflow_run_worker_script` with a JavaScript module and JSON input. Omitting the worker ID runs the job on the current task. The module runs in a separate workerd process with access to its checkpoint and input. Repository files and network services are available through the project agent according to its permissions. A script can record its next position and a corresponding output in one transaction:

```js
export default async function (job) {
  for (let n = (job.checkpoint?.n ?? 0) + 1; n <= job.input.target; n++) {
    await job.commit({ n }, n)
  }
  return job.checkpoint
}
```

After an interruption, say **resume**. The agent can use `devflow_list_workers` and `devflow_inspect_worker` to discover the job ID, read the last committed state and page through its outputs. By default an interrupted script pauses when its lease expires. The agent calls `devflow_resume_worker_script` to run the module again with that state. A script submitted with `onInterrupt: "retry"` requeues automatically. An operation between checkpoints can run again. Use the same request key when retrying a submission or child prompt.

The per-worker SQLite database stores job definitions, lease attempts and current state in `worker_script_jobs`. Each row of `worker_script_checkpoints` contains a job ID, version, state and optional output. PostgreSQL’s `worker_orchestration_commands` records the parent task, request key, target and job or prompt ID. It retains a pending script until the supervisor confirms delivery to SQLite.

On an existing installation, run `bun install` and `bun run devflow setup` before starting the updated stack. With the stack running, exercise the board controls and native recovery with local fixtures:

```sh
DEVFLOW_E2E_BROWSER_CHANNEL=chromium PLAYWRIGHT_BROWSERS_PATH="${DEVFLOW_HOME:-$HOME/.devflow}/browsers" bun run devflow e2e project-workers.spec.ts project-worker-journal.spec.ts project-worker-orchestration.spec.ts
```

## Agent VMs

A project whose agents need Docker (or a whole OS) can run them in Lima VMs: Settings → Projects →
Sandbox → VM. Each new task of such a project then runs either in its own VM (default for Medium,
Large and "Don't know yet") or in the host's shared VM (default for Small); the composer's VM menu
overrides the default. Claude Code and Codex both run inside the VM, with Docker, nix, mise, bun,
Node and gh installed.

- To size a new task VM, select **Own VM**, open its menu, enter **vCPUs** and **Memory (GiB)**, and
  select **Apply** before starting the task. Each blank field inherits its default from the host
  running the VM. Later sessions in the task reuse that VM.
- The first VM provisions a base image once (a ~1 GB download plus provisioning, 15-30 minutes,
  about 5 GB); run `bun run devflow setup-vm` before `up` to do it ahead of time. Every VM after
  that is a full copy of it, so each VM costs disk space as it fills.
- Host paths are mounted at the same paths in the VM; `~/.codex` is mounted for Codex sessions.
- After pulling this change, run `bun run devflow setup` once to apply its database migration.
- Every port at or above 1024 that something listens on in a VM is forwarded to `127.0.0.1` on the
  host running the daemon, on the same port when it is free; the task's details list the mapping.
  A port the guest listens on only on its loopback (`127.0.0.1`, `::1`) gets any free host port,
  so a guest's build cache or language server never takes the port of the host's own copy.
- A VM stops `DEVFLOW_VM_IDLE_STOP_MINUTES` after its last session; a task's own VM is deleted when
  the task is archived. A task deleted without being archived keeps its VM until
  `bun run devflow vm rm <name>`.
- A task's own VM mounts only that task's worktrees; the shared VM mounts every task's. Both mount
  `~/.devflow/run` (every session's GitHub credentials) and the repositories' git directories.
- The Docker sandbox applies to Claude Code only; Codex keeps its own sandbox on the host unless the
  project's sandbox is VM.

## Settings

Copy `.env.example` to `.env` at the repository root and set what you use:

| Variable | Default | Effect |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude subscription token for sandboxed agents and helper calls |
| `DEVFLOW_AGENT_SANDBOX` | `docker` | sandbox for projects left at "Host default": `docker`, `vm` (shared Lima VM) or `none` (on the host) |
| `DEVFLOW_VM_CPUS`, `DEVFLOW_VM_MEMORY_GIB`, `DEVFLOW_VM_DISK_GIB` | `4`, `8`, `60` | size of each agent VM |
| `DEVFLOW_VM_IDLE_STOP_MINUTES` | `60` | stop a VM this long after its last session; `0` keeps it running |
| `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET` | placeholders | your own GitHub App, for the GitHub issue picker and PR status in the UI |
| `GITHUB_ACCOUNT_TOKEN_KEY` | generated into `.env` once | encrypts the GitHub accounts stored in Settings → GitHub accounts; changing it means adding them again |
| `DEVFLOW_HOME` | `~/.devflow` | config, keys, logs, sandbox Claude config |
| `DEVFLOW_PREFETCH_CHROMIUM` | `1` | `up` and `host` download the task browser's Chromium into `DEVFLOW_HOME/browsers` (about 150 MB, once); `0` leaves it to the browser's first start |

## Artifacts

- Config and keys: `~/.devflow/config.json`, `~/.devflow/keys/`.
- Logs: `~/.devflow/logs/` (daemon logs `devflowd-*.jsonl`); `bun run devflow up` prints every
  service's output prefixed with its name.
- Data: Docker volumes `devflow_postgresql_data`, `devflow_minio_data`, `devflow_redis`,
  `devflow_durable-streams-data`.
- Task worktrees: `~/.devflow/workspaces/`; task documents: `<worktree>/.devflow/tasks/`.
