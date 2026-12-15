"""Turn raw grep.app lines into the "repos using retiring models" numbers.

usage: python scripts/evidence/analyze.py data/evidence/<date>/raw.json [--cutoff 2027-06-30]

Each line goes through modelbom.scan.find_in_text, the same matching the scanner uses.
A model is judged on its home platform (OpenAI ids on the OpenAI API, claude-* on
Anthropic's API, gemini-* on the Gemini API, Bedrock ids on Bedrock). Azure dates are
only used when Azure is the only place the id is listed.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from modelbom import scan  # noqa: E402


def home_entries(entries: list[dict], index: dict | None = None) -> list[dict]:
    native = [e for e in entries if e["source"]["snapshot"] != "azure.tsv"]
    if native or index is None:
        return native or entries
    # undated anthropic ids like claude-haiku-4-5 follow their dated version
    # (Anthropic's page: "This retirement includes claude-opus-4-5, the same model's ID without a date")
    model_id = entries[0]["model_id"]
    if model_id.startswith("claude-"):
        dated = [e for k, v in index.items() if re.fullmatch(re.escape(model_id) + r"-\d{8}", k)
                 for e in v if e["source"]["snapshot"] == "anthropic.tsv"]
        if dated:
            return dated
    return entries


def state(e: dict, today: dt.date, cutoff: dt.date) -> str:
    if e["status"] == "retired":
        return "retired"
    if e["status"] == "rerouted":
        return "rerouted"
    d = e.get("shutdown_date")
    if not d:
        return "no_date"
    d = dt.date.fromisoformat(d)
    if e["shutdown_date_kind"] != "exact":
        return "later"
    if d < today:
        return "retired"
    return "by_cutoff" if d <= cutoff else "later"


ORDER = ["retired", "rerouted", "by_cutoff", "later", "no_date"]


def model_state(entries: list[dict], today: dt.date, cutoff: dt.date, index: dict | None = None) -> str:
    # bedrock lists one entry per region group; take the earliest bad news
    return min((state(e, today, cutoff) for e in home_entries(entries, index)), key=ORDER.index)


def classify(found: dict[str, list[str]], index: dict, today: dt.date, cutoff: dt.date) -> dict:
    """found: model id -> ["path:line", ...] for one repo"""
    states = {m: model_state(index[m], today, cutoff, index) for m in found}
    worst = min(states.values(), key=ORDER.index) if states else None
    return {"models": {m: {"state": states[m], "where": found[m][:5]} for m in found}, "worst": worst}


def summarize(repos: dict, today: dt.date, cutoff: dt.date) -> dict:
    scanned = {k: r for k, r in repos.items() if not r.get("error")}
    with_models = [r for r in scanned.values() if r["models"]]
    at_risk = [r for r in with_models if r["worst"] in ("retired", "rerouted", "by_cutoff")]
    all_risk = [r for r in with_models if all(v["state"] in ("retired", "rerouted", "by_cutoff") for v in r["models"].values())]
    model_counts = collections.Counter((m, v["state"]) for r in scanned.values() for m, v in r["models"].items())
    return {
        "today": today.isoformat(),
        "cutoff": cutoff.isoformat(),
        "sample_size": len(repos),
        "repos_scanned": len(scanned),
        "repos_with_model_ids": len(with_models),
        "repos_at_risk": len(at_risk),
        "share_at_risk_of_repos_with_ids": round(len(at_risk) / len(with_models), 4) if with_models else None,
        "share_at_risk_of_scanned": round(len(at_risk) / len(scanned), 4) if scanned else None,
        # stricter: every model id the repo mentions is retired, rerouted or gone by the cutoff
        "repos_all_ids_at_risk": len(all_risk),
        "share_all_ids_at_risk_of_repos_with_ids": round(len(all_risk) / len(with_models), 4) if with_models else None,
        "worst_state_counts": dict(collections.Counter(r["worst"] for r in with_models)),
        "top_models": [{"model_id": m, "state": s, "repos": c} for (m, s), c in model_counts.most_common(40)],
    }


def analyze(raw: dict, calendar: dict, today: dt.date, cutoff: dt.date) -> dict:
    index = scan.build_index(calendar)
    repos = {}
    for repo, rec in raw["repos"].items():
        found = {}
        for path, lines in rec["files"].items():
            kind = scan.wants_file(path)
            if not kind or any(part in scan.SKIP_DIRS for part in path.split("/")[:-1]):
                continue
            for line_no, text in dict((n, t) for n, t in lines).items():
                for _, model_id, _ in scan.find_in_text(text, kind, index):
                    found.setdefault(model_id, []).append(f"{path}:{line_no}")
        repos[repo] = {"sdks": rec["sdks"], **classify(found, index, today, cutoff),
                       "truncated": any(p >= raw["maxPagesRepo"] for p in rec["pages"])}
    out = summarize(repos, today, cutoff)
    out["pool_size"] = len(raw["pool"])
    out["repos_truncated"] = sum(r["truncated"] for r in repos.values())
    out["collected"] = {k: raw[k] for k in ("started", "finished", "seed", "regexes", "excludeOwners", "poolNote") if k in raw}
    out["repos"] = repos
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("raw")
    ap.add_argument("--calendar", default=str(ROOT / "data" / "calendar.json"))
    ap.add_argument("--cutoff", default="2027-06-30")
    ap.add_argument("--today")
    args = ap.parse_args()
    raw = json.loads(Path(args.raw).read_text())
    today = dt.date.fromisoformat(args.today or raw["started"][:10])
    out = analyze(raw, json.loads(Path(args.calendar).read_text()), today, dt.date.fromisoformat(args.cutoff))
    dest = Path(args.raw).with_name("summary.json")
    dest.write_text(json.dumps(out, indent=1) + "\n")
    s = {k: v for k, v in out.items() if k not in ("repos", "top_models")}
    print(json.dumps(s, indent=1))
    for t in out["top_models"][:20]:
        print(f"{t['repos']:4d}  {t['state']:9s}  {t['model_id']}")


if __name__ == "__main__":
    main()
