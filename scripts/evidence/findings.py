"""Build site/findings.json for the findings page from the committed evidence files.

usage: python scripts/evidence/findings.py data/evidence/2026-12-15

No repo names go into the output, only counts and model ids.
"""

from __future__ import annotations

import collections
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from modelbom import scan  # noqa: E402
import analyze  # noqa: E402

RISK = ("retired", "rerouted", "by_cutoff")


def sample_block(name: str, source: str, s: dict) -> dict:
    return {
        "name": name,
        "source": source,
        "sampled": s["sample_size"],
        "scanned": s.get("repos_scanned", s["sample_size"]),
        "with_ids": s["repos_with_model_ids"],
        "at_risk": s["repos_at_risk"],
        "all_at_risk": s["repos_all_ids_at_risk"],
    }


def build(evidence_dir: Path, calendar: dict) -> dict:
    g = json.loads((evidence_dir / "grepapp-summary.json").read_text())
    lt = json.loads((evidence_dir / "longtail.json").read_text())
    index = scan.build_index(calendar)

    counts: collections.Counter = collections.Counter()
    states = {}
    worst = collections.Counter()
    for s in (g, lt):
        for r in s["repos"].values():
            if not r.get("models"):
                continue
            worst[r["worst"]] += 1
            for m, v in r["models"].items():
                counts[m] += 1
                states[m] = v["state"]

    top = []
    for m, n in counts.most_common():
        if states[m] not in RISK:
            continue
        home = analyze.home_entries(index[m], index)
        e = min(home, key=lambda x: x.get("shutdown_date") or "9999")
        top.append({"model_id": m, "repos": n, "state": states[m], "platform": e["platform"],
                    "shutdown_date": e.get("shutdown_date"), "replacement": e.get("replacement")})
        if len(top) == 15:
            break

    samples = [
        sample_block("Popular repos", "grep.app code search, repos importing the OpenAI, Anthropic or Google SDK", g),
        sample_block("Long tail", "GitHub's \"Used by\" lists of the six official SDKs, newest first", lt),
    ]
    total = {k: sum(s[k] for s in samples) for k in ("sampled", "scanned", "with_ids", "at_risk", "all_at_risk")}
    return {
        "checked_on": lt["today"],
        "cutoff": lt["cutoff"],
        "calendar_generated_at": calendar["generated_at"],
        "samples": samples,
        "total": total,
        "worst_state_counts": dict(worst),
        "top_at_risk_models": top,
    }


def main() -> None:
    evidence_dir = Path(sys.argv[1])
    calendar = json.loads((ROOT / "data" / "calendar.json").read_text())
    out = build(evidence_dir, calendar)
    (ROOT / "site" / "findings.json").write_text(json.dumps(out, indent=1) + "\n")
    print(json.dumps({k: out[k] for k in ("samples", "total")}, indent=1))


if __name__ == "__main__":
    main()
