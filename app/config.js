// Reads .github/modelbom.yml. Only a small part of YAML is supported, on purpose:
//
//   fix_prs: true          # true or false
//   days: 180              # whole number, 1 to 730
//   ignore:                # list of path globs, either as "- item" lines
//     - "tests/**"
//     - docs/
//   ignore: [a/**, "b/*.py"]   # or on one line
//
// Comments (#) and blank lines are fine. Anything else is ignored with a warning,
// and bad values fall back to the default.

export const CONFIG_PATH = ".github/modelbom.yml";
export const DEFAULTS = Object.freeze({ fix_prs: false, ignore: [], days: 180 });
const MAX_BYTES = 10_000;
const MAX_IGNORE = 100;

function unquote(s) {
  s = s.trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s.at(-1) === s[0]) return s.slice(1, -1);
  return s;
}

function stripComment(line) {
  // a # only starts a comment at the line start or after a space, and not inside quotes
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

// defaults lets the GitHub Action use its own days input when the file doesn't set days
export function parseConfig(text, defaults = DEFAULTS) {
  const config = { ...defaults, ignore: [] };
  const warnings = [];
  if (text == null) return { config, warnings };
  if (text.length > MAX_BYTES) return { config, warnings: ["file is over 10 KB, so the defaults were used"] };

  let listKey = null;
  const lines = text.split(/\r\n|\r|\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = stripComment(lines[n]).replace(/\s+$/, "");
    if (!raw.trim()) continue;
    const item = raw.match(/^\s+-\s*(.*)$/) || (listKey && raw.match(/^-\s*(.*)$/));
    if (item) {
      if (listKey === "ignore") addIgnore(config, unquote(item[1]), warnings);
      else warnings.push(`line ${n + 1}: list item without a list key`);
      continue;
    }
    listKey = null;
    const kv = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!kv) { warnings.push(`line ${n + 1}: not understood`); continue; }
    const [, key, value] = kv;
    if (key === "fix_prs") {
      const v = unquote(value).toLowerCase();
      if (v === "true" || v === "false") config.fix_prs = v === "true";
      else warnings.push(`fix_prs should be true or false, got "${value}"`);
    } else if (key === "days") {
      const v = unquote(value);
      if (/^\d{1,4}$/.test(v) && Number(v) >= 1 && Number(v) <= 730) config.days = Number(v);
      else warnings.push(`days should be a whole number from 1 to 730, got "${value}"`);
    } else if (key === "ignore") {
      if (value === "") listKey = "ignore";
      else if (/^\[.*\]$/.test(value)) {
        for (const part of value.slice(1, -1).split(",")) if (part.trim()) addIgnore(config, unquote(part), warnings);
      } else addIgnore(config, unquote(value), warnings);
    } else {
      warnings.push(`unknown key "${key}"`);
    }
  }
  return { config, warnings };
}

function addIgnore(config, pattern, warnings) {
  if (!pattern) return;
  if (config.ignore.length >= MAX_IGNORE) { warnings.push(`only the first ${MAX_IGNORE} ignore patterns are used`); return; }
  if (pattern.length > 200) { warnings.push("ignore pattern longer than 200 characters skipped"); return; }
  config.ignore.push(pattern);
}

// Globs: * is anything except /, ** is any number of folders, ? is one character.
// A pattern ending in / means that folder and everything in it.
// A pattern with no / matches the file name in any folder, like .gitignore.
export function globToRegExp(pattern) {
  let p = pattern.replace(/^\.?\//, "");
  if (p.endsWith("/")) p += "**";
  const anywhere = !p.includes("/");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      i++;
      if (p[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(anywhere ? `(?:^|/)${re}$` : `^${re}$`);
}

export function makeIgnore(patterns) {
  const res = patterns.map(globToRegExp);
  return (path) => res.some((r) => r.test(path));
}
