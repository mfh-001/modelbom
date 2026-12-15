import { verifySignature } from "../app/github.js";
import { jobsForEvent, fanOut, selfUrl, background } from "../app/dispatch.js";

const json = (status, data) => Response.json(data, { status });

export async function handleWebhook(request, { env = process.env, fetch = globalThis.fetch } = {}) {
  if (request.method !== "POST") return json(405, { error: "POST only" });
  if (!env.GITHUB_WEBHOOK_SECRET || !env.CRON_SECRET) return json(500, { error: "app is not configured" });

  const raw = Buffer.from(await request.arrayBuffer());
  if (!verifySignature(env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get("x-hub-signature-256"))) {
    return json(401, { error: "bad signature" });
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return json(400, { error: "body is not JSON" });
  }

  const event = request.headers.get("x-github-event");
  const jobs = jobsForEvent(event, payload);
  if (!jobs.length) return json(200, { event, jobs: 0 });

  const baseUrl = selfUrl(env);
  if (!baseUrl) return json(500, { error: "can't work out this deployment's URL, set APP_URL" });
  const work = fanOut(jobs, { baseUrl, secret: env.CRON_SECRET, fetch })
    .then((r) => console.log(JSON.stringify({ event, jobs: r })))
    .catch((e) => console.error(`webhook ${event}: ${e.message}`));

  // GitHub gives up on a delivery after 10 seconds, so answer first when we can.
  if (background(work)) return json(202, { event, jobs: jobs.length });
  await work;
  return json(200, { event, jobs: jobs.length });
}

export const POST = (request) => handleWebhook(request);
