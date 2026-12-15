// Vercel's daily cron calls this with no query string. It then calls itself once per
// installation, and each of those calls itself once per repo. Every call needs the
// CRON_SECRET bearer token, which Vercel adds to cron requests.
import { cronAuthorized, parseJob, fanOut, selfUrl } from "../app/dispatch.js";
import { runRepoJob, listInstallationIds, listRepos } from "../app/run.js";

const json = (status, data) => Response.json(data, { status });

export async function handleCron(request, { env = process.env, ...deps } = {}) {
  if (!cronAuthorized(request.headers.get("authorization"), env.CRON_SECRET)) return json(401, { error: "unauthorized" });
  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) return json(500, { error: "app is not configured" });

  const job = parseJob(new URL(request.url).searchParams);
  if (!job) return json(400, { error: "bad installation or repo" });

  try {
    if (job.repo) return json(200, await runRepoJob(env, job.installation, job.repo, deps));

    const baseUrl = selfUrl(env);
    if (!baseUrl) return json(500, { error: "can't work out this deployment's URL, set APP_URL" });
    const jobs = job.installation
      ? (await listRepos(env, job.installation, deps)).map((repo) => ({ installation: job.installation, repo }))
      : (await listInstallationIds(env, deps)).map((installation) => ({ installation }));
    const results = await fanOut(jobs, { baseUrl, secret: env.CRON_SECRET, fetch: deps.fetch });
    const failed = results.filter((r) => r.error || r.status >= 400).length;
    console.log(JSON.stringify({ installation: job.installation ?? "all", jobs: results.length, failed }));
    return json(200, { jobs: results.length, failed });
  } catch (e) {
    console.error(`cron ${job.installation ?? "all"} ${job.repo ?? ""}: ${e.message}`);
    return json(502, { error: e.message });
  }
}

export const GET = (request) => handleCron(request);
