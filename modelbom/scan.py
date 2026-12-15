"""Find model IDs in a codebase and check them against the calendar.

    python -m modelbom.scan PATH [--days 90] [--fail-on retired|soon|never] [--format text|github|json]

Stdlib only, so the GitHub Action can run it without installing anything.
site/scan.mjs does the same matching in the browser. Keep the two in sync
(tests/test_scan.py runs both on the same fixture).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

DEFAULT_CALENDAR_URL = "https://modelbom.vercel.app/calendar.json"
BUNDLED_CALENDAR = Path(__file__).resolve().parent.parent / "data" / "calendar.json"

SKIP_DIRS = {".git", "node_modules", "vendor", "dist", "build", ".venv", "venv", "__pycache__",
             "site-packages", ".next", ".tox", ".mypy_cache", ".pytest_cache", "coverage"}
SKIP_FILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock",
              "uv.lock", "Pipfile.lock", "go.sum", "calendar.json"}
CODE_EXT = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rb", ".java", ".kt",
            ".cs", ".php", ".rs", ".swift", ".scala", ".ex", ".exs", ".ipynb", ".sh"}
CONFIG_EXT = {".yml", ".yaml", ".toml", ".json", ".ini", ".cfg", ".conf", ".env", ".properties", ".tf", ".hcl"}
MAX_BYTES = 1_000_000

QUOTED = re.compile(r"\"([^\"\n]{1,200})\"|'([^'\n]{1,200})'|`([^`\n]{1,200})`")
# unquoted config values: `model: gpt-4o`, `MODEL=gpt-4o`
CONFIG_VALUE = re.compile(r"[:=]\s*([A-Za-z0-9][A-Za-z0-9._:/@-]{1,150})\s*(?:#.*)?$")
TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]*[A-Za-z0-9]|[A-Za-z0-9]")
REGION_PREFIX = re.compile(r"^(us|eu|apac|jp|au|ca|us-gov|global)\.(?=[a-z]+\.)")

# short ids like o1/ada also show up as order ids or names, so they need one of these on the line
MODEL_CONTEXT = re.compile(r"model|engine|deployment", re.I)
PROVIDER_PREFIX = re.compile(r"^(openai|anthropic|google|gemini|azure|bedrock|models)/", re.I)

RANK = {"retired": 0, "rerouted": 1, "soon": 2, "scheduled": 3, "no_date": 4}


def wants_file(path: str) -> str | None:
    name = os.path.basename(path)
    if name in SKIP_FILES:
        return None
    if name.startswith(".env"):
        return "config"
    ext = os.path.splitext(name)[1].lower()
    if ext in CODE_EXT:
        return "code"
    if ext in CONFIG_EXT:
        return "config"
    return None


def is_ambiguous(model_id: str) -> bool:
    # ids like "ada", "o3", "whisper" show up in normal code, so they only count
    # as a whole value, on a line that looks model related
    return len(model_id) <= 4 or not re.search(r"\d", model_id)


def build_index(calendar: dict) -> dict[str, list[dict]]:
    index: dict[str, list[dict]] = {}
    for e in calendar["entries"]:
        index.setdefault(e["model_id"], []).append(e)
    return index


def candidates(value: str) -> list[str]:
    out = [value]
    if "/" in value:
        out.append(value.rsplit("/", 1)[1])  # models/gemini-x, openai/gpt-4o, OpenRouter style
    stripped = REGION_PREFIX.sub("", out[-1])
    if stripped != out[-1]:
        out.append(stripped)  # bedrock cross-region ids like us.anthropic.claude-...
    return out


def find_in_text(text: str, kind: str, index: dict) -> list[tuple[int, str, str]]:
    """Return (line number, model id, matched text) for each hit."""
    hits = []
    for n, line in enumerate(text.splitlines(), 1):
        values = [next(g for g in m.groups() if g is not None) for m in QUOTED.finditer(line)]
        if kind == "config":
            m = CONFIG_VALUE.search(line)
            if m:
                values.append(m.group(1))
        seen = set()
        has_context = bool(MODEL_CONTEXT.search(line))
        for value in values:
            whole = value.strip()
            for c in candidates(whole):
                if c in index and c not in seen:
                    if is_ambiguous(c) and not (has_context or PROVIDER_PREFIX.match(whole)):
                        continue
                    seen.add(c)
                    hits.append((n, c, whole))
            for tok in TOKEN.findall(value):
                for c in candidates(tok):
                    if c in index and c not in seen and not is_ambiguous(c):
                        seen.add(c)
                        hits.append((n, c, tok))
    return hits


def entry_state(e: dict, today: dt.date, days: int) -> str:
    if e["status"] == "retired":
        return "retired"
    if e["status"] == "rerouted":
        return "rerouted"
    if not e.get("shutdown_date"):
        return "no_date"
    d = dt.date.fromisoformat(e["shutdown_date"])
    if d < today:
        return "retired" if e["shutdown_date_kind"] == "exact" else "scheduled"
    if e["shutdown_date_kind"] == "exact" and (d - today).days <= days:
        return "soon"
    return "scheduled"


def summarize(model_id: str, index: dict, today: dt.date, days: int) -> dict:
    platforms = []
    for e in index[model_id]:
        platforms.append({
            "platform": e["platform"],
            "status": e["status"],
            "shutdown_date": e.get("shutdown_date"),
            "shutdown_date_kind": e["shutdown_date_kind"],
            "replacement": e.get("replacement"),
            "scope": e.get("scope"),
            "version": e.get("model_version"),
            "state": entry_state(e, today, days),
            "source": e["source"]["url"],
        })
    # ties go to the provider's own platform, so it's the one shown first
    platforms.sort(key=lambda p: (RANK[p["state"]], p["shutdown_date"] or "9999", p["platform"] == "Microsoft Foundry"))
    return {"model_id": model_id, "worst": platforms[0]["state"], "platforms": platforms}


def scan_path(root: str, index: dict) -> list[dict]:
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            kind = wants_file(full)
            if not kind:
                continue
            try:
                if os.path.getsize(full) > MAX_BYTES:
                    continue
                text = Path(full).read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            rel = os.path.relpath(full, root)
            for line, model_id, matched in find_in_text(text, kind, index):
                found.append({"file": rel, "line": line, "model_id": model_id, "matched": matched})
    return found


def load_calendar(source: str | None) -> dict:
    if source and not source.startswith("http"):
        return json.loads(Path(source).read_text())
    url = source or DEFAULT_CALENDAR_URL
    try:
        with urllib.request.urlopen(url, timeout=15) as r:
            return json.loads(r.read())
    except Exception as e:  # offline or site down: use the copy shipped with the code
        print(f"could not fetch {url} ({e}), using bundled calendar", file=sys.stderr)
        return json.loads(BUNDLED_CALENDAR.read_text())


def report(root: str, calendar: dict, days: int, today: dt.date) -> dict:
    index = build_index(calendar)
    hits = scan_path(root, index)
    models = {}
    for h in hits:
        models.setdefault(h["model_id"], summarize(h["model_id"], index, today, days))
        models[h["model_id"]].setdefault("locations", []).append({"file": h["file"], "line": h["line"]})
    ordered = sorted(models.values(), key=lambda m: (RANK[m["worst"]], m["model_id"]))
    return {"checked_on": today.isoformat(), "days": days,
            "calendar_generated_at": calendar.get("generated_at"), "models": ordered}


REGISTER_COLUMNS = ["System", "Model ID", "Platform", "Version", "Scope", "Attention", "Lifecycle status",
                    "Shutdown date", "Date type", "Suggested replacement", "Used in", "Places used",
                    "Evidence (provider page)", "Dates checked on", "Register generated on"]
ATTENTION = {"retired": "Retired: replace now", "rerouted": "Rerouted: calls go to another model",
             "soon": "Shuts down within {days} days", "scheduled": "Has a shutdown date", "no_date": "No date announced"}
DATE_TYPE = {"exact": "fixed", "not_before": "not before", "none": "none announced"}


def register_rows(result: dict, system: str) -> list[list[str]]:
    """One row per model id and platform entry, for an AI system register."""
    rows = []
    checked = (result.get("calendar_generated_at") or "")[:10]
    for m in result["models"]:
        locs = m["locations"]
        used = "; ".join(f"{l['file']}:{l['line']}" for l in locs[:10]) + ("; ..." if len(locs) > 10 else "")
        for p in m["platforms"]:
            attention = ATTENTION[p["state"]].format(days=result["days"])
            rows.append([system, m["model_id"], p["platform"], p["version"] or "", p["scope"] or "", attention, p["status"],
                         p["shutdown_date"] or "", DATE_TYPE[p["shutdown_date_kind"]], p["replacement"] or "",
                         used, str(len(locs)), p["source"], checked, result["checked_on"]])
    return rows


def csv_cell(v: str) -> str:
    # keep spreadsheets from treating a cell as a formula
    if v[:1] in ("=", "+", "-", "@"):
        v = "'" + v
    if any(c in v for c in ',"\n\r'):
        v = '"' + v.replace('"', '""') + '"'
    return v


def to_csv(rows: list[list[str]]) -> str:
    return "".join(",".join(csv_cell(c) for c in r) + "\r\n" for r in [REGISTER_COLUMNS] + rows)


def describe(p: dict) -> str:
    if p["state"] == "retired":
        s = f"retired on {p['platform']}"
        if p["shutdown_date"]:
            s += f" ({p['shutdown_date']})"
    elif p["state"] == "rerouted":
        s = f"rerouted on {p['platform']}, calls go to {p['replacement'] or 'another model'}"
    elif p["shutdown_date"]:
        word = "not before" if p["shutdown_date_kind"] == "not_before" else "shuts down"
        s = f"{word} {p['shutdown_date']} on {p['platform']}"
    else:
        s = f"no shutdown date on {p['platform']}"
    if p["replacement"] and p["state"] != "rerouted":
        s += f", suggested replacement: {p['replacement']}"
    return s


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="modelbom.scan")
    ap.add_argument("path", nargs="?", default=".")
    ap.add_argument("--days", type=int, default=90, help="warn when a model shuts down within this many days")
    ap.add_argument("--fail-on", choices=["retired", "soon", "never"], default="never")
    ap.add_argument("--format", choices=["text", "github", "json", "csv"], default="text")
    ap.add_argument("--system", help="system name for the register (csv); defaults to the folder name")
    ap.add_argument("--calendar", help="path or URL of calendar.json")
    ap.add_argument("--today", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)

    today = dt.date.fromisoformat(args.today) if args.today else dt.date.today()
    result = report(args.path, load_calendar(args.calendar), args.days, today)

    if args.format == "json":
        print(json.dumps(result, indent=1))
    elif args.format == "csv":
        system = args.system or os.path.basename(os.path.abspath(args.path))
        sys.stdout.write(to_csv(register_rows(result, system)))
    else:
        for m in result["models"]:
            worst = m["platforms"][0]
            for loc in m["locations"]:
                msg = f"{m['model_id']}: {describe(worst)}"
                if len(m["platforms"]) > 1:
                    msg += f" ({len(m['platforms'])} entries, see modelbom.vercel.app/?q={m['model_id']})"
                if args.format == "github":
                    # annotations need paths relative to the repo root, not to the scanned folder
                    path = os.path.normpath(os.path.join(args.path, loc["file"]))
                    level = {"retired": "error", "rerouted": "warning", "soon": "warning"}.get(m["worst"], "notice")
                    print(f"::{level} file={path},line={loc['line']},title=ModelBOM::{msg}")
                elif m["worst"] in ("retired", "rerouted", "soon"):
                    print(f"{loc['file']}:{loc['line']}: {msg}")
        counts = {}
        for m in result["models"]:
            counts[m["worst"]] = counts.get(m["worst"], 0) + 1
        print(f"modelbom: {len(result['models'])} model ids found "
              f"({counts.get('retired', 0)} retired, {counts.get('rerouted', 0)} rerouted, "
              f"{counts.get('soon', 0)} shutting down within {args.days} days)", file=sys.stderr)

    worst = {m["worst"] for m in result["models"]}
    if args.fail_on == "retired" and "retired" in worst:
        return 1
    if args.fail_on == "soon" and worst & {"retired", "rerouted", "soon"}:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
