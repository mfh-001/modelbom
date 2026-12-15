import json
import shutil
import subprocess
from pathlib import Path

import pytest

from modelbom import scan

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "sample_repo"
CAL = ROOT / "data" / "calendar.json"
TODAY = "2026-12-15"


@pytest.fixture(scope="module")
def result():
    cal = json.loads(CAL.read_text())
    return scan.report(str(FIXTURE), cal, 90, scan.dt.date.fromisoformat(TODAY))


def by_id(result):
    return {m["model_id"]: m for m in result["models"]}


def test_finds_expected_models(result):
    assert set(by_id(result)) == {
        "gpt-4o", "gpt-4.5-preview", "anthropic.claude-3-haiku-20240307-v1:0", "gemini-2.5-flash",
        "claude-opus-4-5-20251101", "claude-sonnet-4-6", "o3",
    }


def test_states(result):
    m = by_id(result)
    assert m["gpt-4.5-preview"]["worst"] == "retired"
    assert m["gemini-2.5-flash"]["worst"] == "rerouted"
    assert m["claude-opus-4-5-20251101"]["worst"] == "soon"
    assert m["anthropic.claude-3-haiku-20240307-v1:0"]["worst"] == "retired"


def test_locations(result):
    m = by_id(result)
    assert m["gpt-4o"]["locations"] == [{"file": "src/chat.py", "line": 5}]
    assert m["o3"]["locations"] == [{"file": "config.yaml", "line": 3}]


def test_skips_noise(result):
    ids = set(by_id(result))
    # comment mention, variable name, "ada lovelace", "davinci-resolve", node_modules, markdown
    assert "gpt-4" not in ids and "ada" not in ids and "davinci" not in ids
    files = {loc["file"] for m in result["models"] for loc in m["locations"]}
    assert not any(f.startswith("node_modules") or f.endswith(".md") for f in files)


def test_ambiguous_ids_need_exact_value_and_context():
    index = {"o1": [], "o3": [], "ada": [], "gpt-4o": []}
    assert scan.find_in_text('model = "use o3 here"', "code", index) == []
    assert scan.find_in_text('model = "o3"', "code", index) == [(1, "o3", "o3")]
    assert scan.find_in_text('x = "gpt-4o is fine"', "code", index) == [(1, "gpt-4o", "gpt-4o")]
    # seen in anthropics/anthropic-quickstarts test files
    assert scan.find_in_text('User("ada", "admin", "ada@example.com"),', "code", index) == []
    assert scan.find_in_text('shop.book.new_order("o1", "alice")', "code", index) == []
    assert scan.find_in_text('assert seen == ["o0", "o1", "o2", "o3", "o4"]', "code", index) == []
    assert scan.find_in_text('route = "openai/o3"', "code", index) == [(1, "o3", "openai/o3")]


def test_prefixes_are_stripped():
    index = {"anthropic.claude-3-haiku-20240307-v1:0": [], "gemini-2.5-flash": []}
    assert scan.find_in_text('m = "us.anthropic.claude-3-haiku-20240307-v1:0"', "code", index)[0][1] == \
        "anthropic.claude-3-haiku-20240307-v1:0"
    assert scan.find_in_text("m = 'models/gemini-2.5-flash'", "code", index)[0][1] == "gemini-2.5-flash"


def test_exit_codes(capsys):
    args = [str(FIXTURE), "--calendar", str(CAL), "--today", TODAY]
    assert scan.main(args) == 0
    assert scan.main(args + ["--fail-on", "retired"]) == 1
    assert scan.main(args + ["--fail-on", "soon"]) == 1


def test_github_format(capsys, monkeypatch):
    # the action runs from the repo root with a relative path
    monkeypatch.chdir(FIXTURE.parent)
    scan.main(["sample_repo", "--calendar", str(CAL), "--today", TODAY, "--format", "github"])
    out = capsys.readouterr().out
    assert "::error file=sample_repo/src/chat.py,line=6,title=ModelBOM::gpt-4.5-preview" in out


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_js_matches_python(result):
    out = subprocess.run(
        ["node", str(ROOT / "tests" / "run_scan_js.mjs"), str(FIXTURE), str(CAL), TODAY, "90"],
        capture_output=True, text=True, check=True,
    ).stdout
    js = json.loads(out)

    def norm(r):
        return {m["model_id"]: (m["worst"], sorted((l["file"], l["line"]) for l in m["locations"]),
                                [(p["platform"], p["state"], p["shutdown_date"]) for p in m["platforms"]])
                for m in r["models"]}

    assert norm(js) == norm(result)


def test_register_csv(result):
    rows = scan.register_rows(result, "demo app")
    assert rows[0][0] == "demo app" and len(rows[0]) == len(scan.REGISTER_COLUMNS)
    gpt45 = [r for r in rows if r[1] == "gpt-4.5-preview"][0]
    assert gpt45[5] == "Retired: replace now" and gpt45[10] == "src/chat.py:6"
    assert scan.csv_cell("=HYPERLINK(1)") == "'=HYPERLINK(1)"
    assert scan.csv_cell('a,"b"') == '"a,""b"""'
    import csv, io
    parsed = list(csv.reader(io.StringIO(scan.to_csv(rows))))
    assert parsed[0] == scan.REGISTER_COLUMNS and len(parsed) == len(rows) + 1


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_register_csv_js_matches_python(result):
    js = subprocess.run(
        ["node", str(ROOT / "tests" / "run_scan_js.mjs"), str(FIXTURE), str(CAL), TODAY, "90", "csv"],
        capture_output=True, check=True,
    ).stdout.decode("utf-8")  # bytes, so the \r\n line endings survive
    rows = scan.register_rows(result, "demo app")
    # locations can come out in a different order (walk order vs sorted paths); compare as sets of rows
    norm = lambda text: sorted(text.split("\r\n"))
    assert norm(js) == norm(scan.to_csv(rows))


def test_ties_show_the_providers_own_platform_first():
    cal = json.loads(CAL.read_text())
    index = scan.build_index(cal)
    s = scan.summarize("gpt-4o", index, scan.dt.date(2026, 12, 15), 90)
    assert s["platforms"][0]["platform"] == "OpenAI API"
