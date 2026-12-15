import datetime as dt
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts" / "evidence"))
sys.path.insert(0, str(ROOT))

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


def test_longtail_pick_caps_owners_and_is_stable():
    import longtail
    pool = [f"bob/r{i}" for i in range(20)] + [f"u{i}/x" for i in range(20)]
    a = longtail.pick(pool, 10, "seed")
    assert a == longtail.pick(list(reversed(pool)), 10, "seed")
    assert sum(r.startswith("bob/") for r in a) <= 2
    assert len(a) == 10


def test_longtail_parses_dependents_html():
    import longtail
    page = ('<a class="text-bold" data-hovercard-type="repository" data-hovercard-url="/gcjordi/vision-demos/hovercard" '
            'href="/gcjordi/vision-demos">vision-demos</a> 533,213\n Repositories '
            '<a rel="nofollow" href="https://github.com/openai/openai-python/network/dependents?dependent_type=REPOSITORY&amp;dependents_after=NTM&amp;package_id=UGF">Next</a>')
    assert longtail.REPO_ROW.findall(page) == ["gcjordi/vision-demos"]
    assert longtail.COUNT.search(page).group(1) == "533,213"
    assert "dependents_after=NTM" in longtail.NEXT.search(page).group(1)


def test_longtail_scan_repo_on_local_clone(tmp_path):
    import shutil
    import subprocess
    import longtail
    from modelbom import scan
    src = tmp_path / "src"
    shutil.copytree(ROOT / "tests" / "fixtures" / "sample_repo", src)
    git = ["git", "-C", str(src), "-c", "user.name=t", "-c", "user.email=t@t"]
    subprocess.run(["git", "init", "-q", str(src)], check=True)
    subprocess.run(git + ["add", "-A"], check=True)
    subprocess.run(git + ["commit", "-qm", "x"], check=True)
    out = longtail.scan_repo("t/sample", scan.build_index(CAL), TODAY, CUTOFF, url=f"file://{src}")
    assert "error" not in out
    assert out["models"]["gpt-4.5-preview"]["state"] == "retired"
    assert out["worst"] == "retired"
    assert longtail.scan_repo("t/missing", scan.build_index(CAL), TODAY, CUTOFF, url=f"file://{tmp_path}/nope")["error"]


def test_undated_claude_alias_uses_anthropic_dated_entry():
    out = analyze.analyze(raw({"a/x": {"app.py": [[1, 'model="claude-haiku-4-5"']]}}), CAL, TODAY, CUTOFF)
    dated = [e for e in CAL["entries"] if e["model_id"] == "claude-haiku-4-5-20251001"][0]
    assert out["repos"]["a/x"]["models"]["claude-haiku-4-5"]["state"] == analyze.state(dated, TODAY, CUTOFF)


def test_findings_numbers_match_evidence_files():
    import findings
    f = findings.build(ROOT / "data" / "evidence" / "2026-12-15", CAL)
    assert f["total"]["with_ids"] == sum(s["with_ids"] for s in f["samples"])
    assert f["total"]["at_risk"] == sum(s["at_risk"] for s in f["samples"])
    assert all(m["state"] in ("retired", "rerouted", "by_cutoff") for m in f["top_at_risk_models"])
    committed = json.loads((ROOT / "site" / "findings.json").read_text())
    assert committed["total"] == f["total"], "run: python scripts/evidence/findings.py data/evidence/2026-12-15"
