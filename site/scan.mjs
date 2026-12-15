// Same matching as modelbom/scan.py. If you change one, change the other.
// tests/test_scan.py runs both on tests/fixtures/sample_repo.

export const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", ".venv", "venv",
  "__pycache__", "site-packages", ".next", ".tox", ".mypy_cache", ".pytest_cache", "coverage"]);
const SKIP_FILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock",
  "uv.lock", "Pipfile.lock", "go.sum", "calendar.json"]);
const CODE_EXT = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rb", ".java", ".kt",
  ".cs", ".php", ".rs", ".swift", ".scala", ".ex", ".exs", ".ipynb", ".sh"]);
const CONFIG_EXT = new Set([".yml", ".yaml", ".toml", ".json", ".ini", ".cfg", ".conf", ".env", ".properties", ".tf", ".hcl"]);
export const MAX_BYTES = 1_000_000;

export const QUOTED = /"([^"\n]{1,200})"|'([^'\n]{1,200})'|`([^`\n]{1,200})`/g;
const CONFIG_VALUE = /[:=]\s*([A-Za-z0-9][A-Za-z0-9._:/@-]{1,150})\s*(?:#.*)?$/;
const TOKEN = /[A-Za-z0-9][A-Za-z0-9._:/@-]*[A-Za-z0-9]|[A-Za-z0-9]/g;
const REGION_PREFIX = /^(us|eu|apac|jp|au|ca|us-gov|global)\.(?=[a-z]+\.)/;
const MODEL_CONTEXT = /model|engine|deployment/i;
const PROVIDER_PREFIX = /^(openai|anthropic|google|gemini|azure|bedrock|models)\//i;
const RANK = { retired: 0, rerouted: 1, soon: 2, scheduled: 3, no_date: 4 };

export function wantsFile(path) {
  const name = path.split("/").pop();
  if (SKIP_FILES.has(name)) return null;
  if (name.startsWith(".env")) return "config";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
  if (CODE_EXT.has(ext)) return "code";
  if (CONFIG_EXT.has(ext)) return "config";
  return null;
}

export function skipPath(path) {
  return path.split("/").slice(0, -1).some((d) => SKIP_DIRS.has(d));
}

const isAmbiguous = (id) => id.length <= 4 || !/\d/.test(id);

export function buildIndex(calendar) {
  const index = new Map();
  for (const e of calendar.entries) {
    if (!index.has(e.model_id)) index.set(e.model_id, []);
    index.get(e.model_id).push(e);
  }
  return index;
}

function candidates(value) {
  const out = [value];
  if (value.includes("/")) out.push(value.slice(value.lastIndexOf("/") + 1));
  const last = out[out.length - 1];
  const stripped = last.replace(REGION_PREFIX, "");
  if (stripped !== last) out.push(stripped);
  return out;
}

export function findInText(text, kind, index) {
  const hits = [];
  text.split(/\r\n|\r|\n/).forEach((line, i) => {
    const values = [...line.matchAll(QUOTED)].map((m) => m[1] ?? m[2] ?? m[3]);
    if (kind === "config") {
      const m = line.match(CONFIG_VALUE);
      if (m) values.push(m[1]);
    }
    const seen = new Set();
    const hasContext = MODEL_CONTEXT.test(line);
    for (const value of values) {
      const whole = value.trim();
      for (const c of candidates(whole)) {
        if (index.has(c) && !seen.has(c)) {
          if (isAmbiguous(c) && !(hasContext || PROVIDER_PREFIX.test(whole))) continue;
          seen.add(c); hits.push([i + 1, c, whole]);
        }
      }
      for (const tok of value.match(TOKEN) || []) {
        for (const c of candidates(tok)) {
          if (index.has(c) && !seen.has(c) && !isAmbiguous(c)) { seen.add(c); hits.push([i + 1, c, tok]); }
        }
      }
    }
  });
  return hits;
}

function entryState(e, today, days) {
  if (e.status === "retired") return "retired";
  if (e.status === "rerouted") return "rerouted";
  if (!e.shutdown_date) return "no_date";
  if (e.shutdown_date < today) return e.shutdown_date_kind === "exact" ? "retired" : "scheduled";
  const diff = (Date.parse(e.shutdown_date) - Date.parse(today)) / 864e5;
  if (e.shutdown_date_kind === "exact" && diff <= days) return "soon";
  return "scheduled";
}

export function summarize(modelId, index, today, days) {
  const platforms = index.get(modelId).map((e) => ({
    platform: e.platform, status: e.status, shutdown_date: e.shutdown_date ?? null,
    shutdown_date_kind: e.shutdown_date_kind, replacement: e.replacement ?? null, scope: e.scope ?? null,
    version: e.model_version ?? null, state: entryState(e, today, days), source: e.source.url,
  }));
  // ties go to the provider's own platform, so it's the one shown first
  const foundry = (p) => (p.platform === "Microsoft Foundry" ? 1 : 0);
  platforms.sort((a, b) => RANK[a.state] - RANK[b.state] || (a.shutdown_date ?? "9999").localeCompare(b.shutdown_date ?? "9999") || foundry(a) - foundry(b));
  return { model_id: modelId, worst: platforms[0].state, platforms };
}

// files: [{path, text}] -> same shape as report() in scan.py
export function report(files, calendar, days, today) {
  const index = buildIndex(calendar);
  const locations = new Map();
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (skipPath(f.path)) continue;
    const kind = wantsFile(f.path);
    if (!kind) continue;
    for (const [line, id] of findInText(f.text, kind, index)) {
      if (!locations.has(id)) locations.set(id, []);
      locations.get(id).push({ file: f.path, line });
    }
  }
  return resultFromLocations(locations, calendar, days, today, index);
}

// locations: Map of model id -> [{file, line}], as found by report(). Lets the
// GitHub app re-date an earlier scan without reading the files again.
export function resultFromLocations(locations, calendar, days, today, index = buildIndex(calendar)) {
  const models = [];
  for (const [id, locs] of locations) if (index.has(id)) models.push({ ...summarize(id, index, today, days), locations: locs });
  models.sort((a, b) => RANK[a.worst] - RANK[b.worst] || (a.model_id < b.model_id ? -1 : 1));
  return { checked_on: today, days, calendar_generated_at: calendar.generated_at ?? null, models };
}

const REGISTER_COLUMNS = ["System", "Model ID", "Platform", "Version", "Scope", "Attention", "Lifecycle status",
  "Shutdown date", "Date type", "Suggested replacement", "Used in", "Places used",
  "Evidence (provider page)", "Dates checked on", "Register generated on"];
const ATTENTION = { retired: "Retired: replace now", rerouted: "Rerouted: calls go to another model",
  soon: "Shuts down within {days} days", scheduled: "Has a shutdown date", no_date: "No date announced" };
const DATE_TYPE = { exact: "fixed", not_before: "not before", none: "none announced" };

// one row per model id and platform entry, for an AI system register
export function registerRows(result, system) {
  const rows = [];
  const checked = (result.calendar_generated_at || "").slice(0, 10);
  for (const m of result.models) {
    const locs = m.locations;
    const used = locs.slice(0, 10).map((l) => `${l.file}:${l.line}`).join("; ") + (locs.length > 10 ? "; ..." : "");
    for (const p of m.platforms) {
      rows.push([system, m.model_id, p.platform, p.version || "", p.scope || "", ATTENTION[p.state].replace("{days}", result.days),
        p.status, p.shutdown_date || "", DATE_TYPE[p.shutdown_date_kind], p.replacement || "", used, String(locs.length),
        p.source, checked, result.checked_on]);
    }
  }
  return rows;
}

function csvCell(v) {
  // keep spreadsheets from treating a cell as a formula
  if (["=", "+", "-", "@"].includes(v.slice(0, 1))) v = "'" + v;
  if (/[,"\n\r]/.test(v)) v = '"' + v.replace(/"/g, '""') + '"';
  return v;
}

export function toCsv(rows) {
  return [REGISTER_COLUMNS, ...rows].map((r) => r.map(csvCell).join(",") + "\r\n").join("");
}
