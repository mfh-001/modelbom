import { changesFor, changesMarkdown } from "./changes.js";
import { deflateRawSync, inflateRawSync } from "node:zlib";

// Builds the body of the register issue. No network here.
// The body has to come out byte for byte the same when nothing changed, so it holds
// nothing that moves on its own (no "last checked" time, no file counts).

export const TITLE = "ModelBOM: AI model register";
export const MARKER = "<!-- modelbom:register -->";
export const AT_RISK = new Set(["retired", "rerouted", "soon"]);
const STATE_RE = /<!-- modelbom:state ([A-Za-z0-9+/=]*) -->/;
const MAX_BODY = 60_000; // GitHub's limit is 65536 characters
const MAX_LOG = 30;
const SITE = "https://modelbom.vercel.app";

const LABEL = { retired: "Retired", rerouted: "Rerouted", soon: "Shuts down within {days} days",
  scheduled: "Has a shutdown date", no_date: "No date announced" };
const label = (state, days) => LABEL[state].replace("{days}", days);
const lower = (state, days) => label(state, days).toLowerCase();

export function escapeMd(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/[\\`*_[\]<>|]/g, "\\$&").replace(/\r?\n|\r/g, " ");
}

const code = (s) => "`" + String(s).replace(/`/g, "") + "`";
const looksLikeId = (s) => /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/.test(s);
const path = (p) => p.split("/").map(encodeURIComponent).join("/");

// repo.server is only set on GitHub Enterprise Server
export function blobUrl(repo, file, line) {
  return `${repo.server || "https://github.com"}/${repo.owner}/${repo.name}/blob/${path(repo.branch)}/${path(file)}#L${line}`;
}

// Bedrock lists one model several times, once per group of regions, so the plain
// platform name isn't unique.
const idCount = (n) => `${n} model ${n === 1 ? "ID" : "IDs"}`;

export function platformLabel(p) {
  return p.platform + (p.version ? ` version ${p.version}` : "") + (p.scope ? ` (${p.scope})` : "");
}

// What we remember between runs, kept in a hidden comment in the issue body.
export function snapshot(result) {
  const models = {};
  for (const m of result.models) {
    const p = {};
    for (const x of m.platforms) p[platformLabel(x)] = [x.state, x.shutdown_date, x.replacement];
    models[m.model_id] = { w: m.worst, p };
  }
  return models;
}

export function parseState(body) {
  const m = (body || "").match(STATE_RE);
  if (!m) return null;
  try {
    const s = JSON.parse(inflateRawSync(Buffer.from(m[1], "base64")).toString("utf8"));
    if (!s || typeof s.models !== "object" || !Array.isArray(s.log)) return null;
    return s;
  } catch {
    return null;
  }
}

export function diffSnapshots(prev, next, days) {
  const log = [];
  const newlyAtRisk = [];
  for (const [id, n] of Object.entries(next)) {
    const o = prev[id];
    if (!o) {
      log.push(`${code(id)} found (${lower(n.w, days)})`);
      if (AT_RISK.has(n.w)) newlyAtRisk.push(id);
      continue;
    }
    if (o.w !== n.w) {
      log.push(`${code(id)}: now ${lower(n.w, days)}, was ${lower(o.w, days)}`);
      if (AT_RISK.has(n.w) && !AT_RISK.has(o.w)) newlyAtRisk.push(id);
    }
    if (!o.p || !Object.keys(o.p).length) continue; // slimmed state, nothing to compare
    for (const [platform, [, date, repl]] of Object.entries(n.p)) {
      const op = o.p[platform];
      if (!op) { log.push(`${code(id)} on ${escapeMd(platform)}: added to the calendar`); continue; }
      if (op[1] !== date) log.push(`${code(id)} on ${escapeMd(platform)}: shutdown date changed from ${op[1] || "none"} to ${date || "none"}`);
      if (op[2] !== repl) log.push(`${code(id)} on ${escapeMd(platform)}: suggested replacement changed from ${escapeMd(op[2] || "none")} to ${escapeMd(repl || "none")}`);
    }
  }
  for (const id of Object.keys(prev)) if (!next[id]) log.push(`${code(id)} no longer found`);
  return { log, newlyAtRisk };
}

function describe(p, days) {
  let s;
  if (p.state === "rerouted") s = `rerouted on ${p.platform}, calls go to ${p.replacement || "another model"}`;
  else if (p.state === "retired") s = `retired on ${p.platform}` + (p.shutdown_date ? ` (${p.shutdown_date})` : "");
  else if (p.state === "soon") s = `shuts down on ${p.platform} on ${p.shutdown_date}`;
  else s = `${lower(p.state, days)} on ${p.platform}`;
  if (p.replacement && p.state !== "rerouted") s += `, suggested replacement: ${p.replacement}`;
  return s;
}

function table(result, repo, providers, maxLocs, maxRows) {
  const out = ["| Model ID | Provider | Platform | Status | Shutdown date | Suggested replacement | Used in | Source |",
    "|---|---|---|---|---|---|---|---|"];
  let rows = 0;
  let cut = 0;
  for (const m of result.models) {
    const locs = m.locations;
    const used = locs.slice(0, maxLocs).map((l) => `[${escapeMd(l.file)}:${l.line}](${blobUrl(repo, l.file, l.line)})`).join("<br>")
      + (locs.length > maxLocs ? `<br>and ${locs.length - maxLocs} more` : "");
    // provider's own platform first, same rule as fix PRs
    const ordered = [...m.platforms.filter((p) => p.platform !== "Microsoft Foundry"), ...m.platforms.filter((p) => p.platform === "Microsoft Foundry")];
    ordered.forEach((p, i) => {
      if (rows >= maxRows) { cut++; return; }
      rows++;
      const status = label(p.state, result.days) + (p.status && p.status.toLowerCase() !== p.state ? ` (${escapeMd(p.status)})` : "");
      const date = p.shutdown_date ? p.shutdown_date + (p.shutdown_date_kind === "not_before" ? " (not before)" : "") : "";
      const repl = !p.replacement ? "" : looksLikeId(p.replacement) ? code(p.replacement) : escapeMd(p.replacement);
      out.push(`| ${code(m.model_id)} | ${escapeMd(providers(m.model_id, p.platform))} | ${escapeMd(platformLabel(p))} | ${status} | ${date} | ${repl} | ${i === 0 ? used : ""} | [provider page](<${p.source}>) |`);
    });
  }
  if (cut) out.push("", `${cut} more rows did not fit in this issue. Run the scanner on the repo to get the full list.`);
  return out.join("\n");
}

export function render({ result, repo, providers, notes = [], log }, limits = { maxLocs: 5, maxRows: Infinity }) {
  const counts = { retired: 0, rerouted: 0, soon: 0 };
  for (const m of result.models) if (m.worst in counts) counts[m.worst]++;
  const risky = counts.retired + counts.rerouted + counts.soon;
  const parts = [MARKER,
    `ModelBOM Watch keeps this issue up to date. It lists the AI model IDs found on the \`${escapeMd(repo.branch)}\` branch and when each one shuts down, based on the providers' own deprecation pages.`,
    ""];
  if (!result.models.length) parts.push("No known model IDs were found in this repo.");
  else if (!risky) parts.push(`${idCount(result.models.length)} found. None are retired, rerouted, or shutting down within ${result.days} days.`);
  else parts.push(`${idCount(result.models.length)} found. **${risky} need attention:** ${counts.retired} retired, ${counts.rerouted} rerouted, ${counts.soon} shutting down within ${result.days} days.`);
  if (result.models.length) {
    parts.push("", "Each row is one platform that lists the model. The scanner can't tell which platform your code calls, so check the rows for the one you use.",
      "", table(result, repo, providers, limits.maxLocs, limits.maxRows));
  }
  const seen = new Set();
  const sets = result.models.filter((m) => m.worst in counts).flatMap((m) => changesFor(m.model_id, m.platforms))
    .filter((c) => !seen.has(c) && seen.add(c));
  if (sets.length) {
    parts.push("", "<details><summary>What changes with the replacement</summary>", "", changesMarkdown(sets, escapeMd), "", "</details>");
  }
  if (notes.length) parts.push("", "Notes:", ...notes.map((n) => `- ${escapeMd(n)}`));
  parts.push("", "### Changes", "", ...log.map(([date, text]) => `- ${date}: ${text}`));
  parts.push("", `Found with the same matching rules as the [free scanner](${SITE}/scan). Dates come from the [ModelBOM calendar](${SITE}), which links each date to the provider page it came from. This text is rewritten on every scan, so comment below instead of editing it. Closing this issue stops the comments, but the table keeps updating. Settings go in \`.github/modelbom.yml\`.`);
  return parts.join("\n");
}

const visible = (body) => (body || "").replace(STATE_RE, "").replace(/\r\n/g, "\n").trimEnd();

// prevBody is null when there is no issue yet. cache is stored as is and handed back by
// parseState next time, so unchanged repos don't have to be read again.
// changed is false when only the hidden state would differ: the issue history should
// only show real changes.
export function updateRegister({ prevBody, result, repo, providers, notes = [], today, cache = null }) {
  const prev = parseState(prevBody);
  const models = snapshot(result);
  let log = prev ? prev.log : [];
  let newlyAtRisk = [];
  if (!prev) {
    const risky = result.models.filter((m) => AT_RISK.has(m.worst)).length;
    log = [[today, `first scan, ${idCount(result.models.length)} found, ${risky} need attention`]];
  } else {
    const d = diffSnapshots(prev.models, models, result.days);
    newlyAtRisk = d.newlyAtRisk;
    log = [...d.log.map((t) => [today, t]), ...log].slice(0, MAX_LOG);
  }
  const args = { result, repo, providers, notes, log };
  let body = render(args);
  const state = encodeState(models, log, cache);
  for (const limits of [{ maxLocs: 1, maxRows: Infinity }, { maxLocs: 1, maxRows: 300 }, { maxLocs: 1, maxRows: 100 }]) {
    if (body.length + state.length < MAX_BODY) break;
    body = render(args, limits);
  }
  body += "\n\n" + state + "\n";
  return { body, changed: visible(body) !== visible(prevBody), newlyAtRisk };
}

function encodeState(models, log, cache) {
  const enc = (state) => "<!-- modelbom:state " + deflateRawSync(JSON.stringify(state)).toString("base64") + " -->";
  let s = enc({ models, log, cache });
  if (s.length > 20_000) s = enc({ models, log });
  if (s.length > 20_000) {
    // very large repos: keep only the overall state per model, so date changes per platform go unreported
    const slim = {};
    for (const [id, m] of Object.entries(models)) slim[id] = { w: m.w, p: {} };
    s = enc({ models: slim, log });
  }
  return s;
}

export function riskComment(result, ids) {
  const byId = new Map(result.models.map((m) => [m.model_id, m]));
  const lines = ids.map((id) => {
    const m = byId.get(id);
    const where = m.locations.length === 1 ? "Used in 1 place" : `Used in ${m.locations.length} places`;
    return `- ${code(id)}: ${escapeMd(describe(m.platforms[0], result.days))}. ${where}.`;
  });
  return [ids.length === 1 ? "This model now needs attention:" : "These models now need attention:", "", ...lines, "",
    "The table in the issue description has the details and a link to each provider page."].join("\n");
}

export function providerLookup(index) {
  return (modelId, platform) => (index.get(modelId) || []).find((e) => e.platform === platform)?.provider || "";
}
