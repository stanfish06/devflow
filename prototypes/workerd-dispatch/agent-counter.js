import { DurableObject } from "cloudflare:workers";

export class Job extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS numbers (n INTEGER PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS state_reads (last_committed INTEGER NOT NULL)");
  }

  fetch(request) {
    const action = new URL(request.url).pathname.split("/").at(-1);
    const last = this.sql.exec("SELECT coalesce(max(n),0) AS n FROM numbers").one().n;
    if (request.method === "GET" && action === "state") {
      this.sql.exec("INSERT INTO state_reads VALUES (?)", last);
      return Response.json({last_committed: last, goal: 100});
    }
    if (request.method === "GET" && action === "inspect") {
      return Response.json({
        numbers: this.sql.exec("SELECT n FROM numbers ORDER BY n").toArray().map(row => row.n),
        reads: this.sql.exec("SELECT last_committed FROM state_reads ORDER BY rowid").toArray().map(row => row.last_committed),
      });
    }
    const n = Number(action);
    if (request.method !== "PUT" || n !== last + 1 || n > 100) return new Response(null, {status: 409});
    this.sql.exec("INSERT INTO numbers VALUES (?)", n);
    return Response.json(n);
  }
}

export default {
  fetch(request, env) {
    const match = /^\/jobs\/([A-Za-z0-9_-]+)\/(state|inspect|[1-9][0-9]{0,2})$/.exec(new URL(request.url).pathname);
    if (!match) return new Response(null, {status: 404});
    return env.JOBS.getByName(match[1]).fetch(request);
  },
};
