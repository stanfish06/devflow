import { DurableObject } from "cloudflare:workers";

export class Job extends DurableObject {
  async fetch(request) {
    const storage = this.ctx.storage;
    if (request.method === "GET") {
      const job = await storage.get("job");
      return job ? Response.json(job) : new Response(null, { status: 404 });
    }
    const job = await storage.transaction(async (transaction) => {
      const existing = await transaction.get("job");
      if (existing) return existing;

      const queued = { stage: "queued", id: new URL(request.url).pathname.split("/").pop() };
      await transaction.put("job", queued);
      await transaction.setAlarm(Date.now());
      return queued;
    });
    return Response.json(job);
  }

  async alarm() {
    const storage = this.ctx.storage;
    const job = await storage.get("job");
    if (!job || job.stage === "completed" || job.stage === "failed") return;

    // Persist the next poll before making a request that can outlive this process.
    await storage.setAlarm(Date.now() + 500);
    let result;
    try {
      const response = await this.env.RUNNER.fetch(`http://runner/jobs/${job.id}`, {
        method: "PUT", signal: AbortSignal.timeout(3000),
      });
      if (response.status === 404) result = {stage: "failed", error: "Runner no longer recognizes this job."};
      else if (response.ok) result = await response.json();
    } catch { return; }
    if (!result || (result.id !== undefined && result.id !== job.id)) return;
    const next = {id: job.id, stage: result.stage};
    if (result.stage === "completed" && typeof result.report === "string") next.report = result.report;
    else if (result.stage === "failed" && typeof result.error === "string") next.error = result.error;
    else if (result.stage !== "starting" && result.stage !== "running") return;
    await storage.transaction(async (transaction) => {
      await transaction.put("job", next);
      if (result.stage === "completed" || result.stage === "failed") {
        await transaction.deleteAlarm();
      }
    });
  }
}

export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(/^\/jobs\/([a-zA-Z0-9_-]+)$/);
    if (!match) return new Response(null, { status: 404 });
    if (!["PUT", "GET"].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: "PUT, GET" } });
    }
    return env.JOBS.getByName(match[1]).fetch(request);
  },
};
