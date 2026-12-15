// Turns webhook events into scan jobs and spreads the jobs over separate function calls,
// so one big org doesn't have to fit inside a single function's time limit.
import { timingSafeEqual } from "node:crypto";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function jobsForEvent(event, payload) {
  const inst = payload?.installation?.id;
  if (!inst) return [];
  if (event === "installation" && ["created", "new_permissions_accepted", "unsuspend"].includes(payload.action)) {
    return [{ installation: inst }];
  }
  if (event === "installation_repositories" && payload.action === "added") {
    return (payload.repositories_added || []).map((r) => ({ installation: inst, repo: r.full_name }));
  }
  if (event === "push") {
    const r = payload.repository;
    if (r && !payload.deleted && payload.ref === `refs/heads/${r.default_branch}`) return [{ installation: inst, repo: r.full_name }];
  }
  return [];
}

export function parseJob(searchParams) {
  const installation = searchParams.get("installation");
  const repo = searchParams.get("repo");
  if (installation === null) return repo === null ? {} : null;
  if (!/^\d{1,12}$/.test(installation)) return null;
  if (repo !== null && (!REPO_RE.test(repo) || repo.split("/").some((p) => p === "." || p === ".."))) return null;
  return repo === null ? { installation: Number(installation) } : { installation: Number(installation), repo };
}

export function cronAuthorized(header, secret) {
  if (!secret || typeof header !== "string") return false;
  const got = Buffer.from(header);
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function selfUrl(env) {
  if (env.APP_URL) return env.APP_URL.replace(/\/$/, "");
  const host = env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL;
  return host ? `https://${host}` : null;
}

// Calls /api/cron once per job and waits for all of them. Each call is its own function run.
export async function fanOut(jobs, { baseUrl, secret, fetch = globalThis.fetch, concurrency = 8 }) {
  const results = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (i < jobs.length) {
      const job = jobs[i++];
      const qs = new URLSearchParams({ installation: String(job.installation), ...(job.repo ? { repo: job.repo } : {}) });
      try {
        const res = await fetch(`${baseUrl}/api/cron?${qs}`, { headers: { Authorization: `Bearer ${secret}` } });
        results.push({ ...job, status: res.status });
      } catch (e) {
        results.push({ ...job, error: e.message });
      }
    }
  }));
  return results;
}

// Lets work carry on after the response is sent. Vercel exposes waitUntil through this
// global (the same thing @vercel/functions reads). Returns false when it isn't there.
export function background(promise) {
  const ctx = globalThis[Symbol.for("@vercel/request-context")]?.get?.();
  if (typeof ctx?.waitUntil !== "function") return false;
  ctx.waitUntil(promise);
  return true;
}
