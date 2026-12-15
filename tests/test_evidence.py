import datetime as dt
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts" / "evidence"))

import analyze  # noqa: E402

CAL = json.loads((ROOT / "data" / "calendar.json").read_text())
TODAY = dt.date(2026, 12, 15)
CUTOFF = dt.date(2027, 6, 30)


def raw(repos):
    return {"maxPagesRepo": 5, "pool": {r: ["openai"] for r in repos}, "started": "2026-12-15T00:00:00Z",
            "repos": {r: {"sdks": ["openai"], "files": f, "totals": [1, 0], "pages": [1, 0]} for r, f in repos.items()}}


def test_classifies_repos():
    out = analyze.analyze(raw({
        "a/old": {"app.py": [[3, 'client.create(model="gpt-4.5-preview")']]},
        "a/soon": {"app.py": [[1, 'model = "claude-opus-4-5-20251101"']]},
        "a/fine": {"app.py": [[1, 'model = "claude-sonnet-5-5"']]},
        "a/none": {"README.md": [[1, '"gpt-4.5-preview"']]},  # markdown isn't scanned
    }), CAL, TODAY, CUTOFF)
    r = out["repos"]
    assert r["a/old"]["worst"] == "retired"
    assert r["a/soon"]["worst"] == "by_cutoff"
    assert r["a/fine"]["worst"] in ("later", "no_date")
    assert r["a/none"]["worst"] is None
    assert out["repos_with_model_ids"] == 3 and out["repos_at_risk"] == 2


def test_home_platform_beats_azure():
    # gpt-4o is on the OpenAI API and on Azure; the OpenAI date decides
    out = analyze.analyze(raw({"a/x": {"app.py": [[1, 'model="gpt-4o"']]}}), CAL, TODAY, CUTOFF)
    openai = [e for e in CAL["entries"] if e["model_id"] == "gpt-4o" and e["source"]["snapshot"] == "openai.tsv"][0]
    expected = analyze.state(openai, TODAY, CUTOFF)
    assert out["repos"]["a/x"]["models"]["gpt-4o"]["state"] == expected
