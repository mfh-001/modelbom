"""Re-capture the provider pages and update the calendar if anything changed.

    python scripts/refresh.py [--only openai,google] [--report changes.md]

Runs daily in GitHub Actions (.github/workflows/refresh.yml). Uses Playwright and the
same scripts/extract_tables.js as a manual capture. A source file is only replaced when
the entries parsed from it differ from the current calendar (an id, date, status or
replacement changed), so layout or whitespace changes on a page don't cause noise.

Exit code 1 if any page couldn't be read or parsed, so the scheduled run shows as failed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from modelbom import build  # noqa: E402
from modelbom.parsers import PARSERS, Ctx, read_tables  # noqa: E402
import md_tables_to_tsv  # noqa: E402

SOURCES = ROOT / "data" / "sources"
EXTRACT_JS = (ROOT / "scripts" / "extract_tables.js").read_text()
FIELDS = ("id", "status", "shutdown_date", "shutdown_date_kind", "replacement", "notice_date", "scope", "model_version")


def capture_html(page, url: str) -> str:
    page.goto(url, wait_until="networkidle", timeout=90_000)
    page.wait_for_selector("table", timeout=30_000)
    result = page.evaluate(EXTRACT_JS)
    return result["rows"]


def capture_markdown(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "modelbom-refresh (+https://github.com/mfh-001/modelbom)"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return md_tables_to_tsv.convert(r.read().decode("utf-8"))


def entries_for(src: dict, text: str, when: dt.datetime) -> dict[str, dict]:
    ctx = Ctx(provider=src["key"], platform=src["platform"], url=src["url"], retrieved_at=when,
              snapshot=src["snapshot"], sha256=hashlib.sha256(text.encode()).hexdigest())
    out = {}
    for e in PARSERS[src["key"]](read_tables(text), ctx):
        d = json.loads(e.model_dump_json())
        out[d["id"]] = {k: d.get(k) for k in FIELDS}
    return out


def diff(old: dict, new: dict) -> list[str]:
    lines = []
    for k in sorted(set(old) | set(new)):
        if k not in old:
            n = new[k]
            lines.append(f"- added `{k}`: {n['status']}, {n['shutdown_date'] or 'no date'}")
        elif k not in new:
            lines.append(f"- removed `{k}` (no longer on the page)")
        elif old[k] != new[k]:
            changed = [f"{f}: {old[k][f]} -> {new[k][f]}" for f in FIELDS if old[k][f] != new[k][f]]
            lines.append(f"- `{k}`: " + "; ".join(changed))
    return lines


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="comma separated source keys")
    ap.add_argument("--report", default="refresh-report.md")
    args = ap.parse_args(argv)

    manifest = json.loads((SOURCES / "sources.json").read_text())
    current = json.loads(build.OUT.read_text())["entries"]
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    report, failures, changed = [], [], False

    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        for src in manifest:
            if args.only and src["key"] not in args.only.split(","):
                continue
            try:
                text = capture_markdown(src["url"]) if src["url"].endswith(".md") else capture_html(page, src["url"])
                new = entries_for(src, text, now)
                if not new:
                    raise ValueError("no entries parsed")
            except Exception as e:
                failures.append(f"- {src['key']}: {type(e).__name__}: {str(e)[:300]}")
                continue
            old = {e["id"]: {k: e.get(k) for k in FIELDS} for e in current if e["source"]["snapshot"] == src["snapshot"]}
            # statuses derived from dates can change just because time passed; compare against
            # the old page re-read as of today so those show up too
            old_text = (SOURCES / src["snapshot"]).read_text(encoding="utf-8")
            old_today = entries_for(src, old_text, now)
            changes = diff(old, new)
            if not changes:
                report.append(f"### {src['key']}\nNo changes.")
                continue
            changed = True
            page_changed = old_today != new
            (SOURCES / src["snapshot"]).write_text(text, encoding="utf-8")
            src["retrieved_at"] = now.isoformat().replace("+00:00", "Z")
            src["sha256_at_capture"] = hashlib.sha256(text.encode()).hexdigest()
            src["method"] = "scripts/refresh.py in GitHub Actions (Playwright + scripts/extract_tables.js)" \
                if not src["url"].endswith(".md") else "scripts/refresh.py in GitHub Actions (markdown page + scripts/md_tables_to_tsv.py)"
            why = "The page changed." if page_changed else "The page is the same; statuses changed because dates passed."
            report.append(f"### {src['key']}\n{why}\n\n" + "\n".join(changes))
        browser.close()

    if changed:
        (SOURCES / "sources.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        build.main()
    if failures:
        report.append("### Could not read\n" + "\n".join(failures))
    Path(args.report).write_text(f"Checked {now.isoformat()}\n\n" + "\n\n".join(report) + "\n")
    print(Path(args.report).read_text())
    if changed:
        print("::notice::calendar changed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
