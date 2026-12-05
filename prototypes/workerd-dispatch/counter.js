import { DurableObject } from "cloudflare:workers";

export class Job extends DurableObject {
  async fetch(request) {
    const storage = this.ctx.storage;
    const numbers = await storage.get("numbers") ?? [];
    if (request.method === "PUT" && numbers.length < 100) {
      await storage.setAlarm(Date.now());
    }
    return Response.json(numbers);
  }

  async alarm() {
    const storage = this.ctx.storage;
    const numbers = await storage.get("numbers") ?? [];
    const end = numbers.length < 50 ? 50 : 100;
    for (let number = numbers.length + 1; number <= end; number += 1) {
      numbers.push(number);
      await storage.put("numbers", numbers);
      console.log(number);
    }
  }
}

export default {
  fetch(request, env) {
    return env.JOBS.getByName("counter").fetch(request);
  },
};
