import datetime as dt
import hashlib
import json
from pathlib import Path

import pytest

from modelbom.build import SOURCES, build
from modelbom.parsers import parse_date, read_tables, strip_footnotes

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def cal():
    return build()


def by_id(cal, key):
    matches = [e for e in cal.entries if e.id == key]
    assert matches, f"{key} not found"
    return matches[0]


# snapshots

def test_snapshots_match_capture_hashes():
    for src in json.loads((SOURCES / "sources.json").read_text()):
        text = (SOURCES / src["snapshot"]).read_text(encoding="utf-8")
        assert hashlib.sha256(text.encode()).hexdigest() == src["sha256_at_capture"], src["snapshot"]


def test_every_entry_row_is_in_its_snapshot(cal):
    files = {}
    for e in cal.entries:
        text = files.setdefault(e.source.snapshot, (SOURCES / e.source.snapshot).read_text(encoding="utf-8"))
        lines = text.split("\n")
        assert e.source.row in lines, e.id
        if e.source.row_continues:
            assert e.source.row_continues in lines, e.id


def test_every_entry_model_id_appears_in_its_row(cal):
    for e in cal.entries:
        assert e.model_id in e.source.row or e.model_id in (e.source.row_continues or ""), e.id


def test_ids_are_unique(cal):
    ids = [e.id for e in cal.entries]
    assert len(ids) == len(set(ids))


def test_committed_calendar_is_up_to_date(cal):
    committed = json.loads((ROOT / "data" / "calendar.json").read_text())
    assert committed == json.loads(cal.model_dump_json()), "run: python -m modelbom.build"


# values checked by hand against the live pages on 2026-12-14. when a refresh changes one of
# these, recheck it on the provider page and update the line, don't just loosen the test

@pytest.mark.parametrize("key,status,date,replacement", [
    ("openai/gpt-4o", "deprecated", "2027-01-14", "gpt-6-luna"),
    ("openai/o3", "retired", "2026-12-11", "gpt-6.2-sol"),  # moved to past deprecations, rechecked 2026-12-15
    ("openai/gpt-image-2", "deprecated", "2027-02-10", "gpt-image-2.6-sunburst or gpt-image-2.6-flare"),
    ("openai/gpt-4-0314", "retired", "2026-03-26", None),
    ("anthropic/claude-opus-4-5-20251101", "deprecated", "2027-01-22", "claude-opus-5-6 or claude-opus-5-5"),  # Anthropic added 5-6 on 2026-12-25
    ("anthropic/claude-3-opus-20240229", "retired", "2026-01-05", "claude-opus-4-8"),
    ("google/gemini-2.5-flash", "rerouted", "2026-12-01", "gemini-3.5-flash-lite"),
    ("google/gemini-3.1-flash-lite", "deprecated", "2027-05-07", "gemini-3.5-flash-lite"),
    ("azure/gpt-4o@2024-05-13", "deprecated", "2027-01-14", "gpt-5.1 (2025-11-13)"),
])
def test_known_entries(cal, key, status, date, replacement):
    e = by_id(cal, key)
    assert e.status.value == status
    assert e.shutdown_date == dt.date.fromisoformat(date)
    if replacement is not None:
        assert e.replacement == replacement


def test_not_before_dates(cal):
    e = by_id(cal, "anthropic/claude-sonnet-4-6")
    assert e.shutdown_date_kind.value == "not_before"
    assert e.shutdown_date == dt.date(2027, 2, 17)


def test_bedrock_region_groups_keep_their_own_dates(cal):
    groups = [e for e in cal.entries if e.model_id == "anthropic.claude-3-haiku-20240307-v1:0"]
    dates = {e.scope: e.shutdown_date for e in groups}
    assert dates["Regions: ca-central-1"] == dt.date(2026, 11, 27)
    assert dates["Regions: eu-central-2, sa-east-1"] == dt.date(2026, 11, 13)


def test_bedrock_dual_endpoint_ids_split(cal):
    ids = {e.model_id for e in cal.entries if e.provider == "DeepSeek" and "Bedrock" in e.platform}
    assert {"deepseek.v3-v1:0", "deepseek.v3.1"} <= ids


def test_openai_feature_rows_are_not_models(cal):
    assert not any("Fine-tuning on" in e.model_id for e in cal.entries)
    assert not any(e.model_id == "Assistants API" for e in cal.entries)


# helpers

def test_parse_date_formats():
    assert parse_date("Dec 11, 2026") == dt.date(2026, 12, 11)
    assert parse_date("**Jan 6, 2027**") == dt.date(2027, 1, 6)
    assert parse_date("January 22, 2027") == dt.date(2027, 1, 22)
    assert parse_date("2027-04-14") == dt.date(2027, 4, 14)
    with pytest.raises(ValueError):
        parse_date("soon")


def test_footnotes_are_split_off():
    assert strip_footnotes("2027-04-14[^3]") == ("2027-04-14", ["3"])


def test_rowspans_expand():
    text = "\n".join([
        "#0\tT",
        "0\tA\tB\tC",
        "0\t^2^x\ty1\tz1",
        "0\ty2\tz2",
        "0\tq\tr\ts",
    ])
    t = read_tables(text)[0]
    assert t.rows == [["x", "y1", "z1"], ["x", "y2", "z2"], ["q", "r", "s"]]


def test_too_many_cells_fails():
    with pytest.raises(ValueError):
        read_tables("#0\tT\n0\tA\tB\n0\t1\t2\t3")


def test_model_ids_have_no_spaces(cal):
    assert not [e.id for e in cal.entries if " " in e.model_id]


def test_endpoints_are_not_models(cal):
    assert not [e.id for e in cal.entries if e.model_id.startswith("/")]


def test_google_id_with_a_note_is_split(cal):
    e = next(e for e in cal.entries if e.id == "google/gemini-live-duplex-1")
    assert e.model_id == "gemini-live-duplex-1"
    assert "Listed on the page as: gemini-live-duplex-1 (v1beta)." in e.notes


def _google_ctx():
    from modelbom.parsers import Ctx
    return Ctx("google", "Gemini API", "https://ai.google.dev/gemini-api/docs/deprecations",
               dt.datetime(2026, 12, 30, tzinfo=dt.timezone.utc), "google.tsv", "0" * 64)


def test_google_feature_tables_are_skipped():
    from modelbom.parsers import Table, parse_google
    model = Table(1, "Models", ["Model", "Release date", "Shutdown date", "Recommended replacement"],
                  rows=[["gemini-x-1", "2025-01-01", "February 1, 2027", "gemini-x-2"]], raw=["1\tgemini-x-1"],
                  span_origin=[None])
    feature = Table(2, "Features", ["Feature or field", "Deprecation date", "Removal date", "Recommended replacement"],
                    rows=[["thinking_budget", "2026-12-01", "2027-03-01", "thinking_level"]], raw=["2\tthinking_budget"])
    ids = [e.model_id for e in parse_google({1: model, 2: feature}, _google_ctx())]
    assert ids == ["gemini-x-1"]


def test_google_unknown_table_still_fails():
    from modelbom.parsers import Table, parse_google
    odd = Table(3, "Odd", ["Something", "Else"], rows=[["a", "b"]], raw=["3\ta"])
    with pytest.raises(ValueError, match="unexpected header"):
        parse_google({3: odd}, _google_ctx())
