import { deepStrictEqual, equal } from "node:assert/strict";
import { appendFile, mkdir, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const version = "1.20261203.1";
const port = process.env.DEVFLOW_WORKER_PORT ?? "48741";
const flags = process.argv.slice(2);
const modes: Record<string, string> = {
  "": "dispatch", "--claude": "live-dispatch", "--check-stack": "check",
  "--counter": "counter", "--claude --counter": "agent-counter",
  "--codex": "codex", "--codex --live": "live-codex", "--claude-sdk": "claude-sdk",
  "--hosted": "hosted", "--claude --hosted": "live-hosted",
};
const mode = modes[flags.sort().join(" ")];
if (flags.some((flag) => !/^--[a-z-]+$/.test(flag)) || !Object.hasOwn(modes, flags.join(" "))) throw new Error("Invalid verifier flags. Supported combinations: " + Object.keys(modes).filter(Boolean).join(", "));
const live = ["live-dispatch", "agent-counter", "live-hosted"].includes(mode);
const claudeSdk = mode === "claude-sdk";
const codex = mode === "codex" || mode === "live-codex";
const hosted = mode === "hosted" || mode === "live-hosted";
const counter = mode === "counter" || mode === "agent-counter";
const checkStack = mode === "check";
const pat = process.env.DEVFLOW_PAT;
const repo = join(import.meta.dir, "../..");
let runnerEnv = process.env;

if ((mode === "live-dispatch" || mode === "agent-counter") && ["docker", "vm"].includes(process.env.DEVFLOW_AGENT_SANDBOX ?? "")) {
  throw new Error("This verifier runs host Bash against a loopback bridge. Use a runner with the host sandbox.");
}
if ((live && !hosted) || checkStack) {
  const status = Bun.spawnSync(["bun", "run", "devflow", "status"], { cwd: repo });
  const output = status.stdout.toString();
  const api = /^API:\s+(\S+)/m.exec(output)?.[1];
  const sync = /^Sync:\s+(\S+)/m.exec(output)?.[1];
  if (status.exitCode !== 0 || !api || !sync) {
    throw new Error("Could not read the local API and Sync routes from bun run devflow status.");
  }

  const caddyData = process.env.XDG_DATA_HOME
    ? join(process.env.XDG_DATA_HOME, "caddy")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Caddy")
      : join(homedir(), ".local", "share", "caddy");
  const caPath = join(caddyData, "pki", "authorities", "local", "root.crt");
  const ca = await Bun.file(caPath).text();
  await Promise.all([api, sync].map(async (origin) => {
    const response = await fetch(origin, { tls: { ca }, signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`DevFlow service ${origin} returned HTTP ${response.status}.`);
    console.log(`DevFlow service reachable: ${origin}`);
  }));

  if (checkStack) process.exit(0);
  if (!pat) throw new Error("Set DEVFLOW_PAT in the shell running the live Claude test.");
  runnerEnv = {
    ...process.env,
    DEVFLOW_API_ORIGIN: api,
    DEVFLOW_SYNC_ORIGIN: sync,
    NODE_EXTRA_CA_CERTS: caPath,
  };
}
const timeoutMs = live ? 120_000 : 20_000;
const pollMs = 100;

const runs = join(homedir(), ".devflow", "workerd-prototype");
await mkdir(runs, { recursive: true });
const run = await mkdtemp(join(runs, "run-"));
await mkdir(join(run, "state"));
await Bun.write(join(run, "worker.js"), Bun.file(join(import.meta.dir, (codex || claudeSdk) ? "codex-worker.js" : hosted ? "hosted-agent.js" : counter && live ? "agent-counter.js" : counter ? "counter.js" : "worker.js")));
console.log(`Run files and logs: ${run}`);

const platform = process.platform;
const arch = { x64: "64", arm64: "arm64" }[process.arch as "x64" | "arm64"];
if (!["linux", "darwin"].includes(platform) || !arch) {
  throw new Error("The prototype verifier supports Linux and macOS on x64 and arm64.");
}
const packageName = `@cloudflare/workerd-${platform}-${arch}`;
await Bun.write(join(run, "package.json"), JSON.stringify({
  private: true,
  dependencies: { [packageName]: version },
}));
const install = Bun.spawn(
  ["bun", "install", "--ignore-scripts", ...(process.env.DEVFLOW_WORKER_OFFLINE === "1" ? ["--offline"] : [])],
  { cwd: run, stdout: Bun.file(join(run, "install.stdout.log")), stderr: Bun.file(join(run, "install.stderr.log")) },
);
if (await install.exited !== 0) throw new Error(`Runtime install failed. See logs in ${run}`);
const executable = join(run, "node_modules", packageName, "bin", "workerd");
const runtime = Bun.spawnSync([executable, "--version"]);
if (runtime.exitCode !== 0) throw new Error(runtime.stderr.toString());
console.log(runtime.stdout.toString().trim());

function start(label: string) {
  return Bun.spawn(
    [executable, "serve", "workerd.capnp", "--socket-addr", `http=127.0.0.1:${port}`],
    { cwd: run, stdout: Bun.file(join(run, `${label}.stdout.log`)), stderr: Bun.file(join(run, `${label}.stderr.log`)) },
  );
}

if (codex || claudeSdk) {
  const { verifyCodex } = await import("./verify-codex");
  await verifyCodex({run, port, start, claudeSdk, live: claudeSdk || mode === "live-codex"});
  process.exit(0);
}

if (hosted) {
  const { verifyHosted } = await import("./verify-hosted");
  await verifyHosted({ run, port, live, start });
  process.exit(0);
}

if (counter && live) {
  const { verifyAgentCounter } = await import("./verify-agent-counter");
  await verifyAgentCounter({ run, port, runnerEnv, start });
  process.exit(0);
}

if (counter) {
  const config = await Bun.file(join(import.meta.dir, "workerd.capnp")).text();
  await Bun.write(join(run, "workerd.capnp"), config.replace("RUNNER_PORT", "1"));
  const endpoint = `http://127.0.0.1:${port}/counter`;
  const sequence = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => first + index);
  let worker = start("first");
  async function waitForCount(count: number) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (worker.exitCode !== null) throw new Error(`workerd exited. See ${run}.`);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (response?.ok) {
        const numbers: number[] = await response.json();
        if (numbers.length === count) return numbers;
        if (numbers.length > count) throw new Error(`Counter passed ${count}.`);
      }
      await Bun.sleep(pollMs);
    }
    throw new Error(`Timed out waiting for ${count}. See ${run}.`);
  }
  async function dispatch() {
    const response = await fetch(endpoint, { method: "PUT" });
    equal(response.status, 200);
  }
  async function printed(label: string) {
    const log = await Bun.file(join(run, `${label}.stdout.log`)).text();
    return log.trim().split(/\s+/).map(Number);
  }
  try {
    await waitForCount(0);
    await dispatch();
    deepStrictEqual(await waitForCount(50), sequence(1, 50));
    worker.kill("SIGKILL");
    await worker.exited;
    equal(worker.signalCode, "SIGKILL");
    deepStrictEqual(await printed("first"), sequence(1, 50));
    console.log(`PID ${worker.pid} printed 1–50, then received SIGKILL.`);

    worker = start("second");
    deepStrictEqual(await waitForCount(50), sequence(1, 50));
    await dispatch();
    const numbers = await waitForCount(100);
    deepStrictEqual(numbers, sequence(1, 100));
    worker.kill("SIGTERM");
    await worker.exited;
    deepStrictEqual(await printed("second"), sequence(51, 100));
    await Bun.write(join(run, "numbers.txt"), numbers.join("\n") + "\n");
    console.log(`PID ${worker.pid} printed 51–100. Full result: ${join(run, "numbers.txt")}`);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGTERM");
    await worker.exited;
  }
  process.exit(0);
}

const id = crypto.randomUUID();
const url = `http://127.0.0.1:${port}/jobs/${id}`;
const reportPath = join(run, "report.md");
const metadataPath = join(run, "agent-session.json");
const promptPath = join(run, "prompt.txt");
const gate = Promise.withResolvers<string>();
const receipt = crypto.randomUUID();
let atGate = false;

type Job = {
  id: string;
  stage: "queued" | "starting" | "running" | "completed" | "failed";
  report?: string;
  error?: string;
};

let result: Omit<Job, "id"> | undefined;
let launches = 0;
let agent: ReturnType<typeof Bun.spawn> | undefined;
let completion: Promise<void> | undefined;
const bridge = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(request) {
    if (live && request.method === "GET" && new URL(request.url).pathname === `/gate/${id}`) {
      atGate = true;
      return new Response(await gate.promise);
    }
    if (request.method !== "PUT" || new URL(request.url).pathname !== `/jobs/${id}`) {
      return Response.json({ stage: "failed", error: "Unknown runner job." }, { status: 404 });
    }
    if (!result) {
      launches += 1;
      result = { stage: live ? "starting" : "running" };
      if (live) {
        try {
          agent = Bun.spawn([
            "bun", join(repo, "apps/cli/src/index.ts"), "--local", "automation", "run",
            "--ensure-task", `workerd-${id}`, "--task-name", "Worker recovery prototype",
            "--session-name", `Worker recovery ${id}`, "--prompt-file", promptPath,
            "--metadata-file", metadataPath, "--model", process.env.DEVFLOW_CLAUDE_MODEL ?? "haiku",
            "--shutdown-on", "stop", "--on-failure", "stop", "--inactivity", "60s",
          ], {
            cwd: run,
            env: runnerEnv,
            stdout: Bun.file(join(run, "agent.stdout.log")),
            stderr: Bun.file(join(run, "agent.stderr.log")),
          });
          completion = agent.exited.then(async (code) => {
            const file = Bun.file(reportPath);
            if (code !== 0 || !(await file.exists())) {
              throw new Error(`DevFlow runner exited with code ${code}. See agent logs in ${run}.`);
            }
            if (file.size > 16_384) throw new Error("Report exceeded 16 KiB.");
            result = { stage: "completed", report: await file.text() };
          }).catch((error: unknown) => {
            result = { stage: "failed", error: String(error) };
          });
        } catch (error) {
          result = { stage: "failed", error: String(error) };
        }
      }
    }
    if (result.stage === "starting" && atGate && await Bun.file(metadataPath).exists()) {
      // Completion can change the result while the metadata check is pending.
      if (result.stage === "starting") result = { stage: "running" };
    }
    return Response.json(result);
  },
});
if (live) {
  const prompt = `Use Bash to run curl -fsS --max-time 110 http://127.0.0.1:${bridge.port}/gate/${id} and wait for its response. Write a short Markdown report at ${reportPath} with the heading "# Worker recovery", one sentence explaining a checkpoint and the returned receipt on a separate line. Write only that file and then exit.`;
  await Bun.write(promptPath, prompt);
}
const config = await Bun.file(join(import.meta.dir, "workerd.capnp")).text();
await Bun.write(join(run, "workerd.capnp"), config.replace("RUNNER_PORT", String(bridge.port)));

async function waitFor(server: ReturnType<typeof start>, expected: Job["stage"] | "ready") {
  const started = performance.now();
  let nextHeartbeat = started + 3000;
  while (performance.now() - started < timeoutMs) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`workerd exited. See logs in ${run}`);
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (expected === "ready" && response?.status === 404) return;
    if (response?.ok) {
      const job: Job = await response.json();
      if (job.stage === "failed") throw new Error(job.error ?? "Runner failed.");
      if (job.stage === expected) return job;
      if (job.stage === "completed") throw new Error(`Job completed before reaching ${expected}`);
    }
    if (performance.now() >= nextHeartbeat) {
      console.log(`Waiting for ${expected}. workerd PID ${server.pid} is active.`);
      nextHeartbeat += 3000;
    }
    await Bun.sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${expected}`);
}

const evidencePath = join(run, "recovery.jsonl");
function record(event: string, details: Record<string, unknown> = {}) {
  return appendFile(evidencePath, `${JSON.stringify({
    timestamp: new Date().toISOString(), mode: live ? "claude" : "fixture",
    jobId: id, event, ...details,
  })}\n`);
}

let server = start("first");
try {
  await waitFor(server, "ready");
  const dispatch = await fetch(url, { method: "PUT" });
  equal(dispatch.status, 200);
  deepStrictEqual(await dispatch.json(), { stage: "queued", id });
  await record("dispatched", { workerdPid: server.pid, stage: "queued" });
  console.log("Dispatched job.");

  await waitFor(server, "running");
  const session = live ? await Bun.file(metadataPath).json() : undefined;
  if (live) equal(agent?.exitCode, null, "DevFlow runner must still be active at SIGKILL");
  await record("running", { workerdPid: server.pid, runnerPid: agent?.pid, session, launches });
  if (live) equal(agent?.exitCode, null, "DevFlow runner must still be active at SIGKILL");
  server.kill("SIGKILL");
  await server.exited;
  equal(server.signalCode, "SIGKILL");
  gate.resolve(receipt);
  await record("killed", { workerdPid: server.pid, signal: server.signalCode });
  console.log(`Killed workerd PID ${server.pid} while the runner job was active.`);

  server = start("second");
  await record("restarted", { workerdPid: server.pid, storageDirectory: join(run, "state") });
  if (!live) {
    const report = "# Worker recovery\n\nA checkpoint preserves progress across a restart.\n";
    await Bun.write(reportPath, report);
    result = { stage: "completed", report };
  }
  const completed = await waitFor(server, "completed");
  equal(completed?.id, id);
  equal(completed?.report, await Bun.file(reportPath).text());
  if (!completed?.report?.includes("# Worker recovery")) throw new Error("Report heading is missing.");
  if (live && !completed.report.includes(receipt)) throw new Error("Report is missing the post-crash receipt.");
  equal(launches, 1);
  await record("completed", {
    workerdPid: server.pid, runnerPid: agent?.pid, launches,
    reportSha256: new Bun.CryptoHasher("sha256").update(completed.report).digest("hex"),
  });

  const duplicate = await fetch(url, { method: "PUT" });
  equal(duplicate.status, 200);
  deepStrictEqual(await duplicate.json(), completed);
  await record("duplicate_dispatch_verified", { workerdPid: server.pid, launches });
  console.log(`Recovery evidence: ${evidencePath}`);
  console.log("The restarted worker finished the existing job. Duplicate dispatch returned the same result.");
} finally {
  gate.resolve(receipt);
  if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
  await server.exited;
  bridge.stop(true);
  if (agent?.exitCode === null && agent.signalCode === null) agent.kill("SIGTERM");
  await completion;
}
