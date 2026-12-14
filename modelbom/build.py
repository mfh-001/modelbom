"""Build data/calendar.json from the snapshots in data/sources.

    python -m modelbom.build

Fails loudly if a snapshot changed since it was captured or a row can't be read.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import shutil
from pathlib import Path

from .parsers import PARSERS, Ctx, read_tables
from .schema import Calendar

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / "data" / "sources"
OUT = ROOT / "data" / "calendar.json"
SITE_COPY = ROOT / "site" / "calendar.json"


def build() -> Calendar:
    manifest = json.loads((SOURCES / "sources.json").read_text())
    entries = []
    for src in manifest:
        path = SOURCES / src["snapshot"]
        text = path.read_text(encoding="utf-8")
        sha = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if sha != src["sha256_at_capture"]:
            raise SystemExit(f"{path.name} changed since capture (sha256 {sha}). Re-capture it, don't edit it.")
        ctx = Ctx(
            provider=src["key"],
            platform=src["platform"],
            url=src["url"],
            retrieved_at=dt.datetime.fromisoformat(src["retrieved_at"].replace("Z", "+00:00")),
            snapshot=src["snapshot"],
            sha256=sha,
        )
        entries.extend(PARSERS[src["key"]](read_tables(text), ctx))

    ids = [e.id for e in entries]
    dupes = {i for i in ids if ids.count(i) > 1}
    if dupes:
        raise SystemExit(f"duplicate ids: {sorted(dupes)}")

    entries.sort(key=lambda e: (e.shutdown_date or dt.date.max, e.provider, e.model_id))
    return Calendar(
        generated_at=max(dt.datetime.fromisoformat(s["retrieved_at"].replace("Z", "+00:00")) for s in manifest),
        sources=manifest,
        entries=entries,
    )


def main() -> None:
    cal = build()
    OUT.write_text(cal.model_dump_json(indent=1) + "\n")
    shutil.copyfile(OUT, SITE_COPY)
    by = {}
    for e in cal.entries:
        by[e.source.snapshot] = by.get(e.source.snapshot, 0) + 1
    print(f"wrote {len(cal.entries)} entries: {by}")


if __name__ == "__main__":
    main()
