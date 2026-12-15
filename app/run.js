// Scans one repo and updates its register issue and fix PRs. This is the part that talks to GitHub.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { report, resultFromLocations, buildIndex, wantsFile, skipPath, MAX_BYTES } from "../site/scan.mjs";
import { appClient, installationClient, GitHubError } from "./github.js";
import { parseConfig, makeIgnore, CONFIG_PATH } from "./config.js";
import { canScan } from "./plan.js";
import { TITLE, MARKER, updateRegister, riskComment, parseState, providerLookup } from "./register.js";
import { fixCandidates, editFile, branchName, prDecision, prTitle, prBody } from "./fixpr.js";

export const MAX_FILES = 600; // same cap as the scan page
const CALENDAR_URL = "https://modelbom.vercel.app/calendar.json";
const CACHE_DAYS = 7;

export async function loadCalendar(fetchImpl = globalThis.fetch, url = process.env.MODELBOM_CALENDAR_URL || CALENDAR_URL) {
  try {
    const r = await fetchImpl(url);
    if (r.ok) {
      const c = await r.json();
      if (Array.isArray(c?.entries)) return c;
    }
  } catch {
    // fall through to the copy deployed with the app
  }
  return JSON.parse(readFileSync(new URL("../data/calendar.json", import.meta.url), "utf8"));
}

async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

const seg = (s) => s.split("/").map(encodeURIComponent).join("/");
const loose = new TextDecoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;

// Changes when a model ID is added to or removed from the calendar, since that can
// turn a string we skipped last time into a match.
export function calendarIdsHash(index) {
  return createHash("sha256").update([...index.keys()].sort().join("\n")).digest("hex").slice(0, 16);
}

// Only issues opened by one of these logins count, so nobody else can plant a fake register.
export async function findRegister(gh, full, creators) {
  const issues = [];
  for (const login of creators) issues.push(...await gh.paginate(`/repos/${full}/issues?state=all&creator=${encodeURIComponent(login)}`));
  return issues.filter((i) => !i.pull_request && (i.body || "").includes(MARKER)).sort((a, b) => a.number - b.number)[0] || null;
}

// Creates or edits the register issue and posts the "needs attention" comment.
// Shared by the app and the GitHub Action so both write the same issue.
export async function syncRegister(gh, { full, issue, result, repo, providers, notes, today, cache = null }) {
  const u = updateRegister({ prevBody: issue?.body ?? null, result, repo, providers, notes, today, cache });
  const out = {};
  if (!issue) {
    const created = await gh.post(`/repos/${full}/issues`, { title: TITLE, body: u.body });
    out.register = "created";
    out.issue = created?.number;
    return out;
  }
  out.issue = issue.number;
  if (u.changed) {
    await gh.patch(`/repos/${full}/issues/${issue.number}`, { body: u.body });
    out.register = "updated";
  } else out.register = "unchanged";
  // a closed register means people don't want the pings, so only the table keeps updating
  if (u.newlyAtRisk.length && issue.state === "open") {
    await gh.post(`/repos/${full}/issues/${issue.number}/comments`, { body: riskComment(result, u.newlyAtRisk) });
    out.commented = u.newlyAtRisk.length;
  }
  return out;
}

export async function scanRepo(gh, { installation, full, calendar, today, slug, log = () => {} }) {
  const [owner, name] = full.split("/");
  const repo = await gh.get(`/repos/${full}`);
  if (repo.archived || repo.disabled) return { repo: full, skipped: "archived" };
  if (!canScan(repo, installation)) return { repo: full, skipped: "needs a paid plan" };

  const branch = repo.default_branch;
  let head;
  try {
    head = (await gh.get(`/repos/${full}/git/ref/heads/${seg(branch)}`)).object.sha;
  } catch (e) {
    if (e.status === 404 || e.status === 409) return { repo: full, skipped: "empty" };
    throw e;
  }
  const tree = await gh.get(`/repos/${full}/git/trees/${head}?recursive=1`);
  const index = buildIndex(calendar);
  const idsHash = calendarIdsHash(index);
  const issue = repo.has_issues ? await findRegister(gh, full, [slug + "[bot]"]) : null;
  const prev = issue ? parseState(issue.body) : null;

  let result, notes, config, cache;
  const c = prev?.cache;
  if (c && c.tree === tree.sha && c.ids === idsHash && daysBetween(c.at, today) < CACHE_DAYS) {
    // nothing in the repo changed since the last full read
    ({ config, notes } = c);
    const locs = new Map(Object.entries(c.locs).map(([id, ls]) => [id, ls.map(([file, line]) => ({ file, line }))]));
    result = resultFromLocations(locs, calendar, config.days, today, index);
    cache = c;
  } else {
    notes = [];
    const cfgEntry = tree.tree.find((t) => t.path === CONFIG_PATH && t.type === "blob");
    let parsed = parseConfig(null);
    if (cfgEntry && cfgEntry.size > 10_000) parsed.warnings.push("file is over 10 KB, so the defaults were used");
    else if (cfgEntry) parsed = parseConfig(loose.decode((await gh.blob(owner, name, cfgEntry.sha)) || new Uint8Array()));
    config = parsed.config;
    notes.push(...parsed.warnings.map((w) => `${CONFIG_PATH}: ${w}`));

    const ignored = makeIgnore(config.ignore);
    let files = tree.tree.filter((t) => t.type === "blob" && t.mode !== "120000" && t.size <= MAX_BYTES
      && !skipPath(t.path) && wantsFile(t.path) && !ignored(t.path));
    if (tree.truncated) notes.push("GitHub returned a partial file list because the repo is very large, so some files were not read.");
    if (files.length > MAX_FILES) {
      notes.push(`Only the first ${MAX_FILES} matching files were read. Use ignore in ${CONFIG_PATH} to skip folders that don't matter.`);
      files = files.slice(0, MAX_FILES);
    }
    const texts = await pool(files, 8, async (t) => {
      const bytes = await gh.blob(owner, name, t.sha);
      return { path: t.path, text: bytes ? loose.decode(bytes) : "" };
    });
    result = report(texts, calendar, config.days, today);
    const locs = {};
    for (const m of result.models) locs[m.model_id] = m.locations.map((l) => [l.file, l.line]);
    cache = { tree: tree.sha, ids: idsHash, at: today, config, notes, locs };
  }

  const wantFixes = config.fix_prs && installation.permissions?.contents === "write";
  const shownNotes = [...notes];
  if (config.fix_prs && !wantFixes) shownNotes.push("fix_prs is on, but the app has not been given write access to code, so no pull requests were opened.");

  const out = { repo: full, models: result.models.length, register: "none", fixes: [] };
  const ctx = { owner, name, branch };
  if (!repo.has_issues) out.register = "issues are turned off";
  else if (issue || result.models.length) {
    const s = await syncRegister(gh, { full, issue, result, repo: ctx, providers: providerLookup(index), notes: shownNotes, today, cache });
    out.register = s.register;
    if (s.commented) out.commented = s.commented;
  }

  if (wantFixes) {
    for (const cand of fixCandidates(result, index)) {
      try {
        out.fixes.push(await openFixPr(gh, { full, owner, branch, head, tree, index, cand, ctx }));
      } catch (e) {
        out.fixes.push({ model: cand.model_id, error: e.message });
      }
    }
  }
  log(out);
  return out;
}

async function openFixPr(gh, { full, owner, branch, head, tree, index, cand, ctx }) {
  const prBranch = branchName(cand.model_id);
  if (prBranch === branch) return { model: cand.model_id, skipped: "branch name clashes with the default branch" };
  const pulls = await gh.paginate(`/repos/${full}/pulls?state=all&head=${encodeURIComponent(owner + ":" + prBranch)}`);
  const decision = prDecision(pulls);
  if (decision.action !== "create") return { model: cand.model_id, skipped: decision.reason };

  const byPath = new Map(tree.tree.map((t) => [t.path, t]));
  const files = [...new Set(cand.locations.map((l) => l.file))];
  const edits = [];
  const newBlobs = [];
  const changedAt = new Set();
  for (const path of files) {
    const entry = byPath.get(path);
    if (!entry) continue;
    const bytes = await gh.blob(owner, ctx.name, entry.sha);
    let text;
    try { text = strict.decode(bytes); } catch { continue; } // not valid UTF-8, leave it alone
    const edited = editFile(text, wantsFile(path), index, cand.model_id, cand.replacement);
    if (!edited.changes.length) continue;
    const blob = await gh.post(`/repos/${full}/git/blobs`, { content: Buffer.from(edited.text, "utf8").toString("base64"), encoding: "base64" });
    newBlobs.push({ path, mode: entry.mode, type: "blob", sha: blob.sha });
    edits.push({ path, changes: edited.changes });
    for (const ch of edited.changes) changedAt.add(`${path}:${ch.line}`);
  }
  if (!edits.length) return { model: cand.model_id, skipped: "no quoted occurrences to change" };

  const newTree = await gh.post(`/repos/${full}/git/trees`, { base_tree: tree.sha, tree: newBlobs });
  const commit = await gh.post(`/repos/${full}/git/commits`, { message: prTitle(cand), tree: newTree.sha, parents: [head] });

  // Only reached when no PR has ever used this branch, so nobody is working on it.
  let created = false;
  try {
    await gh.get(`/repos/${full}/git/ref/heads/${seg(prBranch)}`);
    await gh.patch(`/repos/${full}/git/refs/heads/${seg(prBranch)}`, { sha: commit.sha, force: true });
  } catch (e) {
    if (e.status !== 404) throw e;
    await gh.post(`/repos/${full}/git/refs`, { ref: `refs/heads/${prBranch}`, sha: commit.sha });
    created = true;
  }

  const untouched = cand.locations.filter((l) => !changedAt.has(`${l.file}:${l.line}`));
  try {
    const pr = await gh.post(`/repos/${full}/pulls`, {
      title: prTitle(cand), head: prBranch, base: branch, draft: true, body: prBody(cand, edits, ctx, untouched),
    });
    return { model: cand.model_id, pr: pr.number };
  } catch (e) {
    // e.g. draft PRs aren't available for private repos on GitHub Free. We don't fall back to a normal PR.
    if (created) await gh.request("DELETE", `/repos/${full}/git/refs/heads/${seg(prBranch)}`).catch(() => {});
    throw e;
  }
}

// One installation, one repo. Used by the cron route for each fanned out job.
export async function runRepoJob(env, installationId, full, deps = {}) {
  const app = appClient(env, deps);
  const installation = await app.get(`/app/installations/${installationId}`);
  if (installation.suspended_at) return { repo: full, skipped: "installation suspended" };
  const { slug } = await app.get("/app");
  const gh = await installationClient(app, installationId, deps);
  const calendar = deps.calendar || (await loadCalendar(deps.fetch));
  const today = deps.today || new Date().toISOString().slice(0, 10);
  return scanRepo(gh, { installation, full, calendar, today, slug, log: deps.log || ((o) => console.log(JSON.stringify(o))) });
}

export async function listInstallationIds(env, deps = {}) {
  const app = appClient(env, deps);
  const all = await app.paginate("/app/installations");
  return all.filter((i) => !i.suspended_at).map((i) => i.id);
}

export async function listRepos(env, installationId, deps = {}) {
  const app = appClient(env, deps);
  const gh = await installationClient(app, installationId, deps);
  const repos = await gh.paginate("/installation/repositories", "repositories");
  return repos.filter((r) => !r.archived && !r.disabled).map((r) => r.full_name);
}

export { GitHubError };
