import { $ } from "bun";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { randomInt } from "node:crypto";
import { join } from "node:path";

type Options = {
  run: string; port: string; runnerEnv: NodeJS.ProcessEnv;
  start: (label: string) => Bun.Subprocess;
};

export async function verifyAgentCounter({ run, port, runnerEnv, start }: Options) {
  const endpoint = `http://127.0.0.1:${port}/jobs/${crypto.randomUUID()}`;
  const config = await Bun.file(join(import.meta.dir, "workerd.capnp")).text();
  await Bun.write(join(run, "workerd.capnp"), config.replace("RUNNER_PORT", "1"));
  const script = join(run, "count.sh");
  await Bun.write(script, Bun.file(join(import.meta.dir, "count.sh")));
  const prompt = `Count from 1 through 100. Your job is ${endpoint}. Use Bash to run curl -fsS ${endpoint}/state to inspect the worker's committed progress, then choose the next integer and run bash ${$.escape(script)} START ${endpoint} in the foreground, substituting the integer for START. On interruption, end this turn immediately. On resume, inspect that job's state again before continuing. Do not change files or retry failed commands within the same turn.`;
  await Bun.write(join(run, "initial.prompt"), prompt);
  const cut = randomInt(25, 76);
  let worker = start("first");
  let agent: Bun.Subprocess | undefined;

  async function inspect(): Promise<{numbers: number[]; reads: number[]}> {
    const response = await fetch(endpoint + "/inspect", {signal: AbortSignal.timeout(2000)});
    equal(response.status, 200);
    return response.json();
  }
  async function ready() {
    for (let i = 0; i < 100; i++) {
      if (worker.exitCode !== null) throw new Error("workerd failed during startup");
      try { return await inspect(); } catch { await Bun.sleep(50); }
    }
    throw new Error("Counter startup timeout");
  }
  function launch(mode: "start" | "resume") {
    return Bun.spawn(["bun",join(import.meta.dir,"counter-session.ts"), mode], {cwd: run, env: runnerEnv,
      stdout: Bun.file(join(run, mode + ".stdout")), stderr: Bun.file(join(run, mode + ".stderr"))});
  }
  async function finish(proc: Bun.Subprocess) {
    const end = Date.now() + 120_000;
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < end) {
      console.log(`Waiting for DevFlow runner PID ${proc.pid}`);
      await Promise.race([proc.exited, Bun.sleep(5000)]);
    }
    equal(proc.exitCode, 0, `DevFlow runner failed or timed out; see ${run}`);
  }
  try {
    deepStrictEqual((await ready()).numbers, []);
    agent = launch("start");
    const deadline = Date.now() + 120_000;
    let heartbeat = 0;
    while (true) {
      const {numbers} = await inspect();
      if (numbers.length >= cut) break;
      if (agent.exitCode !== null || Date.now() >= deadline) throw new Error(`Interrupted before cutoff. See ${run}/start.stderr`);
      if (Date.now() >= heartbeat) {
        console.log(`First turn, ${numbers.length} committed`);
        heartbeat = Date.now() + 5000;
      }
      await Bun.sleep(35);
    }
    worker.kill("SIGKILL");
    await worker.exited;
    equal(worker.signalCode, "SIGKILL");
    // The next PUT fails, ending the child loop. Let DevFlow persist the interrupted turn and shut down.
    await finish(agent);
    worker = start("second");
    const before = await ready();
    const checkpoint = before.numbers.length;
    ok(checkpoint >= cut && checkpoint < 100);
    await Bun.write(join(run, "before-resume.json"), JSON.stringify(before));
    agent = launch("resume");
    await finish(agent);
    const after = await inspect();
    deepStrictEqual(after.numbers, Array.from({length: 100}, (_, i) => i + 1));
    ok(after.reads.slice(before.reads.length).includes(checkpoint), "Resumed agent must read the stored checkpoint");
    await Bun.write(join(run, "after-resume.json"), JSON.stringify(after));
    console.log(`Same DevFlow session resumed. Agent read ${checkpoint}; next accepted write was ${checkpoint + 1}; final count 100.`);
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) agent.kill();
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await Promise.all([worker.exited, agent?.exited]);
  }
}
