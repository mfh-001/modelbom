// Keeps the register issue from inside the repo's own workflow, for teams that don't
// want to install the app. Run by action.yml when `register: true`.
// Talks only to the GitHub API of this repo (GITHUB_API_URL) with the workflow's token,
// and fetches the public calendar. File contents never leave the runner.
// Never fails the job: problems are printed and the step exits 0.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { report, buildIndex, wantsFile, skipPath, MAX_BYTES } from "../site/scan.mjs";
import { GitHub, GitHubError, API } from "./github.js";
import { parseConfig, makeIgnore, CONFIG_PATH, DEFAULTS } from "./config.js";
import { providerLookup } from "./register.js";
import { loadCalendar, findRegister, syncRegister } from "./run.js";
import { registerAllowed } from "./license.js";

// The register may have been opened by the app before, so both count as ours.
export const CREATORS = ["github-actions[bot]", "modelbom-watch[bot]"];
const decoder = new TextDecoder();

// Same file rules as the app, read from the checked out copy. Paths are relative to the repo root.
export function readWorkspace(workspace, sub, ignored) {
  const files = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, d.name);
      const rel = relative(workspace, full).split(sep).join("/");
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (!skipPath(rel + "/x")) walk(full);
        continue;
      }
      if (!d.isFile() || !wantsFile(rel) || ignored(rel)) continue;
      if (statSync(full).size > MAX_BYTES) continue;
      files.push({ path: rel, text: decoder.decode(readFileSync(full)) });
    }
  };
  walk(resolve(workspace, sub));
  return files;
}

async function readCalendar(source, fetchImpl, workspace) {
  if (!source || /^https?:\/\//.test(source)) return loadCalendar(fetchImpl, source || undefined);
  try {
    return JSON.parse(readFileSync(resolve(workspace, source), "utf8"));
  } catch {
    return loadCalendar(async () => { throw new Error("no network for a local calendar"); });
  }
}

function readEvent(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// publicKey is only passed by tests
export async function runCi({ env, fetch = globalThis.fetch, today = new Date().toISOString().slice(0, 10), log = console.log, publicKey }) {
  const full = env.GITHUB_REPOSITORY;
  const workspace = resolve(env.GITHUB_WORKSPACE || process.cwd());
  if (!env.MB_TOKEN || !full) {
    log("ModelBOM: register issue not updated because no GitHub token or repo name was found.");
    return { register: "skipped" };
  }
  const sub = env.MB_PATH || ".";
  if (relative(workspace, resolve(workspace, sub)).startsWith("..")) {
    log(`ModelBOM: register issue not updated because path "${sub}" is outside the repo.`);
    return { register: "skipped" };
  }

  const gh = new GitHub({ auth: "token " + env.MB_TOKEN, fetch, api: env.GITHUB_API_URL || API, userAgent: "modelbom-action" });
  let repo;
  try {
    repo = await gh.get(`/repos/${full}`);
  } catch {
    repo = readEvent(env.GITHUB_EVENT_PATH)?.repository;
  }
  if (!repo?.default_branch) {
    log("ModelBOM: register issue not updated because the repo details could not be read.");
    return { register: "skipped" };
  }
  if (repo.has_issues === false) {
    log("ModelBOM: register issue not updated because issues are turned off for this repo.");
    return { register: "skipped" };
  }
  // pull requests and other branches would overwrite the register with unmerged code
  if (env.GITHUB_REF !== `refs/heads/${repo.default_branch}`) {
    log(`ModelBOM: register issue is only updated on the default branch (${repo.default_branch}).`);
    return { register: "skipped" };
  }

  const owner = full.split("/")[0];
  const lic = registerAllowed({ isPrivate: repo.private !== false, org: owner, key: env.MB_LICENSE_KEY, today, ...(publicKey ? { publicKey } : {}) });
  if (!lic.ok) {
    log(lic.message);
    return { register: "skipped", license: lic.why };
  }
  if (lic.note) log(lic.note);

  let cfgText = null;
  try { cfgText = readFileSync(join(workspace, CONFIG_PATH), "utf8"); } catch { /* no config file */ }
  const days = /^\d+$/.test(env.MB_DAYS || "") ? Number(env.MB_DAYS) : DEFAULTS.days;
  const { config, warnings } = parseConfig(cfgText, { ...DEFAULTS, days });
  const notes = warnings.map((w) => `${CONFIG_PATH}: ${w}`);
  if (config.fix_prs) notes.push("fix_prs is on, but the GitHub Action does not open pull requests. Only the ModelBOM Watch app does.");

  const calendar = await readCalendar(env.MB_CALENDAR, fetch, workspace);
  const result = report(readWorkspace(workspace, sub, makeIgnore(config.ignore)), calendar, config.days, today);

  const issue = await findRegister(gh, full, CREATORS);
  if (!issue && !result.models.length) {
    log("ModelBOM: no model IDs found, so no register issue was created.");
    return { register: "none" };
  }
  const name = full.split("/")[1];
  const ctx = { owner, name, branch: repo.default_branch };
  if (env.GITHUB_SERVER_URL && env.GITHUB_SERVER_URL !== "https://github.com") ctx.server = env.GITHUB_SERVER_URL;
  const out = await syncRegister(gh, { full, issue, result, repo: ctx, providers: providerLookup(buildIndex(calendar)), notes, today });
  log(`ModelBOM: register issue #${out.issue} ${out.register}` + (out.commented ? `, commented about ${out.commented} model(s).` : "."));
  return out;
}

async function main() {
  try {
    await runCi({ env: process.env });
  } catch (e) {
    const hint = e instanceof GitHubError && e.status === 403 ? " Add `permissions: issues: write` to the workflow." : "";
    console.log(`::warning title=ModelBOM::Could not update the register issue (${e.message}).${hint}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
