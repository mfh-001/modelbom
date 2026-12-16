// Draft pull requests that swap a model ID for the provider's named replacement.
// No network here; app/run.js does the GitHub calls.
import { changesFor, changesMarkdown } from "./changes.js";
import { findInText, summarize, QUOTED } from "../site/scan.mjs";
import { AT_RISK, escapeMd, blobUrl, platformLabel } from "./register.js";

const MAX_BODY = 60_000;

export function isConcreteId(s) {
  return typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/.test(s) && /\d/.test(s);
}

// Same rule as scripts/evidence/analyze.py: a model is judged on its home platform,
// so the provider's own rows win over Microsoft Foundry when both exist.
export function homePlatforms(platforms) {
  const native = platforms.filter((p) => p.platform !== "Microsoft Foundry");
  return native.length ? native : platforms;
}

// A model gets a fix PR only when every home row for it is retired, rerouted or
// inside the alert window, and the home rows that name a replacement all name the
// same single model ID. The replacement must not be at risk itself.
// Anything less clear is left to a person.
export function fixCandidates(result, index) {
  const out = [];
  for (const m of result.models) {
    const home = homePlatforms(m.platforms);
    if (!home.every((p) => AT_RISK.has(p.state))) continue;
    const named = [...new Set(home.map((p) => p.replacement).filter(Boolean))];
    if (named.length !== 1 || !isConcreteId(named[0]) || named[0] === m.model_id) continue;
    if (index.has(named[0]) && AT_RISK.has(summarize(named[0], index, result.checked_on, result.days).worst)) continue;
    out.push({ model_id: m.model_id, replacement: named[0], platforms: m.platforms, locations: m.locations });
  }
  return out;
}

// Replaces "id", 'id' and `id` on the lines where the scanner found this id.
// Everything else on the line, and the line endings, stay as they were.
export function editFile(text, kind, index, modelId, replacement) {
  const lines = new Set(findInText(text, kind, index).filter((h) => h[1] === modelId).map((h) => h[0]));
  const parts = text.split(/(\r\n|\r|\n)/);
  const changes = [];
  for (const n of [...lines].sort((a, b) => a - b)) {
    const before = parts[2 * (n - 1)];
    const after = before.replace(QUOTED, (m, a, b, c) => ((a ?? b ?? c) === modelId ? m[0] + replacement + m[0] : m));
    if (after !== before) {
      parts[2 * (n - 1)] = after;
      changes.push({ line: n, before, after });
    }
  }
  return { text: parts.join(""), changes };
}

export function branchName(modelId) {
  const slug = modelId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "").replace(/\.lock$/i, "-lock");
  return `modelbom/replace-${slug}`;
}

// pulls: every PR (any state) whose head is our branch.
// A PR someone closed is an answer, so we never open another one for the same branch.
export function prDecision(pulls) {
  if (pulls.some((p) => p.state === "open")) return { action: "skip", reason: "a pull request for this branch is already open" };
  if (pulls.length) return { action: "skip", reason: "a pull request for this branch was closed before" };
  return { action: "create" };
}

function fence(lines) {
  const longest = Math.max(2, ...lines.map((l) => Math.max(0, ...(l.match(/`+/g) || []).map((s) => s.length))));
  const f = "`".repeat(longest + 1);
  return [f + "diff", ...lines, f].join("\n");
}

const DATE_KIND = { exact: "", not_before: " (not before this date)", none: "" };

function statusLine(p) {
  if (p.state === "retired") return `retired${p.shutdown_date ? " since " + p.shutdown_date : ""}`;
  if (p.state === "rerouted") return `rerouted, calls already go to \`${p.replacement}\``;
  return `shuts down on ${p.shutdown_date}${DATE_KIND[p.shutdown_date_kind] || ""}`;
}

// edits: [{path, changes: [{line, before, after}]}]
export function prTitle(c) {
  return `Replace ${c.model_id} with ${c.replacement}`;
}

export function prBody(c, edits, repo, untouched = []) {
  const parts = [
    `<!-- modelbom:fix ${c.model_id} -->`,
    `This draft swaps \`${c.model_id}\` for \`${c.replacement}\`, the replacement the provider names on its deprecation page.`,
    "",
    "| Platform | Status | Source |",
    "|---|---|---|",
    ...c.platforms.map((p) => `| ${escapeMd(platformLabel(p))} | ${escapeMd(statusLine(p))} | [provider page](<${p.source}>) |`),
    "",
    "**Test this before you merge it.** A different model can behave differently, cost a different amount, and give different output, including output format, length and tool calling. Prompts tuned for the old model may need changes. ModelBOM only changed the model name.",
    "",
    "The replacement is the one the model's own provider names. If you call this model through another platform, such as a Microsoft Foundry deployment, check that platform's row above, since its date and replacement can differ. If your platform isn't listed, this change may not apply to you.",
    "",
  ];
  const sets = changesFor(c.model_id, c.platforms);
  if (sets.length) parts.push("### What changes with the replacement", "", changesMarkdown(sets, escapeMd), "");
  parts.push("### Changed lines", "");
  let size = parts.join("\n").length;
  let skipped = 0;
  for (const e of edits) {
    const block = [`[${escapeMd(e.path)}](${blobUrl(repo, e.path, e.changes[0].line)})`, "",
      fence(e.changes.flatMap((ch) => [`@@ line ${ch.line} @@`, "-" + ch.before, "+" + ch.after])), ""].join("\n");
    if (size + block.length > MAX_BODY - 2000) { skipped += e.changes.length; continue; }
    parts.push(block);
    size += block.length;
  }
  if (skipped) parts.push(`${skipped} more changed lines did not fit here. They are all in the diff.`, "");
  parts.push("Only quoted strings that are exactly the model ID were changed. The rest of each line is untouched.");
  if (untouched.length) {
    parts.push("", `These places also mention \`${c.model_id}\` but were left alone (unquoted, part of a longer string, or in a file that couldn't be edited safely). Check them by hand:`, "",
      ...untouched.slice(0, 50).map((l) => `- [${escapeMd(l.file)}:${l.line}](${blobUrl(repo, l.file, l.line)})`));
    if (untouched.length > 50) parts.push(`- and ${untouched.length - 50} more`);
  }
  parts.push("", "This pull request will not be merged automatically. If you close it, ModelBOM won't open it again.");
  return parts.join("\n");
}
