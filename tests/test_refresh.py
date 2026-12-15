import datetime as dt
import html
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

playwright = pytest.importorskip("playwright.sync_api")
import refresh  # noqa: E402


def page_from_tsv(text: str) -> str:
    # rebuild an html page from a captured tsv (row spans aren't needed for anthropic)
    tables = {}
    for line in text.split("\n"):
        if not line or line.startswith("#"):
            continue
        n, _, rest = line.partition("\t")
        tables.setdefault(n, []).append(rest.split("\t"))
    body = ""
    for n, rows in tables.items():
        # docs sites put link icons in headings, which shows up as extra lines in innerText
        body += f"<h2>Table {n}<a href='#t{n}'><span>\ue09a</span><br>link</a></h2><table>" + "".join(
            "<tr>" + "".join(f"<td>{html.escape(c)}</td>" for c in r) + "</tr>" for r in rows) + "</table>"
    return f"<html><body><main>{body}</main></body></html>"


@pytest.fixture(scope="module")
def anthropic():
    src = next(s for s in json.loads((ROOT / "data/sources/sources.json").read_text()) if s["key"] == "anthropic")
    text = (ROOT / "data/sources" / src["snapshot"]).read_text()
    return src, text


def capture(tmp_path, page_html):
    f = tmp_path / "page.html"
    f.write_text(page_html)
    with playwright.sync_playwright() as pw:
        b = pw.chromium.launch()
        out = refresh.capture_html(b.new_page(), f.as_uri())
        b.close()
    return out


def test_same_page_means_no_changes(tmp_path, anthropic):
    src, text = anthropic
    when = dt.datetime(2026, 12, 14, 17, 56, tzinfo=dt.timezone.utc)
    recaptured = capture(tmp_path, page_from_tsv(text))
    assert refresh.diff(refresh.entries_for(src, text, when), refresh.entries_for(src, recaptured, when)) == []


def test_changed_date_is_reported(tmp_path, anthropic):
    src, text = anthropic
    when = dt.datetime(2026, 12, 14, 17, 56, tzinfo=dt.timezone.utc)
    edited = text.replace("claude-opus-4-5-20251101\tDeprecated\tNovember 23, 2026\tJanuary 22, 2027",
                          "claude-opus-4-5-20251101\tDeprecated\tNovember 23, 2026\tFebruary 22, 2027")
    assert edited != text
    changes = refresh.diff(refresh.entries_for(src, text, when), refresh.entries_for(src, capture(tmp_path, page_from_tsv(edited)), when))
    assert changes == ["- `anthropic/claude-opus-4-5-20251101`: shutdown_date: 2027-01-22 -> 2027-02-22"]
