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
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from modelbom import scan  # noqa: E402


def home_entries(entries: list[dict]) -> list[dict]:
    native = [e for e in entries if e["source"]["snapshot"] != "azure.tsv"]
    return native or entries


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


def model_state(entries: list[dict], today: dt.date, cutoff: dt.date) -> str:
    # bedrock lists one entry per region group; take the earliest bad news
    return min((state(e, today, cutoff) for e in home_entries(entries)), key=ORDER.index)


def analyze(raw: dict, calendar: dict, today: dt.date, cutoff: dt.date) -> dict:
    index = scan.build_index(calendar)
    repos = {}
    model_counts = collections.Counter()
    for repo, rec in raw["repos"].items():
        found = {}
        for path, lines in rec["files"].items():
            kind = scan.wants_file(path)
            if not kind or any(part in scan.SKIP_DIRS for part in path.split("/")[:-1]):
                continue
            for line_no, text in dict((n, t) for n, t in lines).items():
                for _, model_id, _ in scan.find_in_text(text, kind, index):
                    found.setdefault(model_id, []).append(f"{path}:{line_no}")
        states = {m: model_state(index[m], today, cutoff) for m in found}
        worst = min(states.values(), key=ORDER.index) if states else None
        truncated = any(p >= raw["maxPagesRepo"] for p in rec["pages"])
        repos[repo] = {"sdks": rec["sdks"], "models": {m: {"state": states[m], "where": found[m][:5]} for m in found},
                       "worst": worst, "truncated": truncated}
        for m in found:
            model_counts[(m, states[m])] += 1

    n = len(repos)
    with_models = [r for r in repos.values() if r["models"]]
    at_risk = [r for r in with_models if r["worst"] in ("retired", "rerouted", "by_cutoff")]
    by_worst = collections.Counter(r["worst"] for r in with_models)
    return {
        "today": today.isoformat(),
        "cutoff": cutoff.isoformat(),
        "sample_size": n,
        "pool_size": len(raw["pool"]),
        "repos_with_model_ids": len(with_models),
        "repos_at_risk": len(at_risk),
        "share_at_risk_of_repos_with_ids": round(len(at_risk) / len(with_models), 4) if with_models else None,
        "share_at_risk_of_sample": round(len(at_risk) / n, 4) if n else None,
        "worst_state_counts": dict(by_worst),
        "repos_truncated": sum(r["truncated"] for r in repos.values()),
        "top_models": [{"model_id": m, "state": s, "repos": c} for (m, s), c in model_counts.most_common(40)],
        "collected": {k: raw[k] for k in ("started", "finished", "seed", "regexes", "excludeOwners") if k in raw},
        "repos": repos,
    }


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
