# Durable counter recovery

| Pi reference implementation | DevFlow prototype adaptation |
| --- | --- |
| [Conversation context and tool results](https://github.com/earendil-works/pi/blob/main/packages/durable/src/harness/context.ts) | DevFlow's existing session continuation restores Claude's provider transcript. The initial tool call contains the job URL. The verifier persists the DevFlow task, session and host identity in the run directory. |
| [Tool execution and checkpoints](https://github.com/earendil-works/pi/blob/main/packages/durable/src/harness/tool.ts) | The child loop commits each step directly to the worker. A resumed agent queries the same worker to determine which steps committed. |
| [Durable Object SQLite storage](https://github.com/earendil-works/pi/blob/main/packages/durable/src/storage/sqlite/cloudflare.ts) | The counter uses workerd's SQLite API directly. Its numbers table holds committed steps, and state_reads records the value returned to the agent. |

The prototype reuses DevFlow's Claude runner and native continuation API. Pi serves as the design reference.

In the worker-hosted variant, `hosted-agent.js` stores ordered conversation
entries and pending tool call IDs in the same Durable Object database as the
counter. Like Pi's tool checkpoints, a pending call survives process loss.
The counter records an interrupted tool result on reopen, then supplies the
restored transcript to inference. Each child write must carry an active call
ID and commit the next integer. The test in `verify-hosted.ts` replaces the
worker and adapter before submitting the user's resume turn.

## Project workers on the board

| Prototype source | Board integration |
| --- | --- |
| [Durable Object dispatch and alarm](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/worker.js) | [Worker alarm](apps/api/src/devflow/worker-supervisor-job.js) stores the next check and recovery budget under the task ID. The [API supervisor](apps/api/src/devflow/worker-supervisor.ts) enrolls the project's primary session and re-enrolls active workers after restart. |
| [Native conversation recovery](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/codex-worker.js) | [Worker control](apps/api/src/devflow/worker-control.ts) requeues a lost initial launch or resumes the same session with its saved native agent ID. The existing project daemon runs Claude or Codex in the selected workspace with its configured GitHub identity and sandbox. |
| [Verifier process control](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/verify-codex.ts) | [Project draft promotion](apps/api/src/effects/project-workspace/create-task-v2.ts) creates the workspace, first agent session and worker link in one transaction. [Board controls](apps/web/src/minimalist/components/BoardPage.tsx) show supervisor state and the primary agent separately. |
| [Ordered transcript and tool completion](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/hosted-agent.js) | The [worker SQLite journal](apps/api/src/devflow/worker-supervisor-job.js) stores the provider's call ID, arguments and result with a monotonic sequence. The [daemon event handler](apps/api/src/orpc/daemon/sessions/events/create.ts) commits the board event and its provider payload together in PostgreSQL. The supervisor retries delivery to SQLite by event ID, including when the agent is idle. |
| [Supplying recorded history to inference](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/hosted-agent.js) | [Recovery](apps/api/src/devflow/worker-journal.ts) supplies the assignment and a bounded tail of recorded events on a manual resume or a lost-agent retry. The runner can start a fresh native thread with this context when the host transcript is missing. [Board recovery test](apps/e2e/tests/project-worker-journal.spec.ts) launches an actual project daemon and Codex against a loopback model fixture. |
| [Committed counter steps and state reads](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/hosted-agent.js) | [Script storage](apps/api/src/devflow/worker-supervisor-scripts.js) accepts any JSON checkpoint and output. One SQLite transaction fences the attempt and commits the next version. A resumed [script executor](apps/api/src/devflow/worker-script-executor.ts) supplies the last committed state to the original JavaScript module. |
| [Agent-driven counter recovery](https://github.com/stanfish06/devflow/blob/fc6ec4756a932084cbe9f174cbe23f9e58a074ba/prototypes/workerd-dispatch/verify-hosted.ts) | [Task orchestration](apps/api/src/devflow/worker-orchestration.ts) exposes scoped child prompts and script submissions. The [board recovery test](apps/e2e/tests/project-worker-orchestration.spec.ts) kills the outer daemon and script at an undisclosed step. After the board receives “resume”, the native agent queries the saved checkpoint and continues the same job. |

The counter records application progress on each increment. For issue and PR work, a completed Bash result records what the agent observed. If an external write occurred and its result never reached DevFlow, the resumed agent must check the remote operation before retrying.
