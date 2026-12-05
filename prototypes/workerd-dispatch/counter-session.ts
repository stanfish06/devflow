// Each invocation has a fresh runner process. Only the persisted session reference crosses the restart.
import { createApiORPCClient } from "../../apps/cli/src/orpc/client";
import { runPreparedAutomation } from "../../apps/cli/src/commands/automation-run";
import { resolveEnvironmentConfig } from "../../apps/cli/src/lib/macros";

const config = resolveEnvironmentConfig("local");
const pat = process.env.DEVFLOW_PAT;
if (!pat) throw new Error("DEVFLOW_PAT is required");
const client = createApiORPCClient(config.apiOrigin, pat);
const sessionFile = Bun.file("session.json");
const resume = process.argv[2] === "resume";
const prepared = resume ? await sessionFile.json() : await client.automation.run.prepare({
  taskMode: "ensure", slug: `counter-${crypto.randomUUID()}`,
  task: {name: "Recover counting job", workflowType: "oneshot", worktreeTiming: "never"},
  hostId: crypto.randomUUID(), sessionName: "Counter", prompt: await Bun.file("initial.prompt").text(),
  workingDirectory: process.cwd(), codingAgent: "claude", provider: "anthropic", model: "haiku", permissionsMode: "bypass",
});
if (resume) {
  await client.sessions.continue({sessionId: prepared.sessionId, text: "resume", model: "haiku", permissionsMode: "bypass"});
} else {
  await Bun.write(sessionFile, JSON.stringify(prepared));
}
process.exit(await runPreparedAutomation("local", config, {
  pat, shutdownOn: "stop", onFailure: "stop", inactivity: 60_000,
}, prepared));
