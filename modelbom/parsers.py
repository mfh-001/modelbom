"""Turn extracted provider tables (data/sources/*.tsv) into calendar entries.

Rules we follow everywhere:
- A value comes from the source row or it stays empty.
- When we derive something (for example "retired" because the shutdown date is
  before the day we read the page), the rule is written next to the code and
  shown on the site.
- Rows we can't parse raise an error. They are never skipped silently.
"""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field

from .schema import DateKind, Entry, Source, Status


# ---------- reading the TSV snapshots ----------

@dataclass
class Table:
    number: int
    title: str
    header: list[str]
    rows: list[list[str]] = field(default_factory=list)
    raw: list[str] = field(default_factory=list)
    # for rows that reuse cells from a row above (row span), the raw line those cells came from
    span_origin: list[str | None] = field(default_factory=list)


def read_tables(text: str) -> dict[int, Table]:
    """Read the '#n<TAB>title' + 'n<TAB>cells' layout. Expands row spans marked ^k^."""
    tables: dict[int, Table] = {}
    titles: dict[int, str] = {}
    pending: dict[int, list[tuple[int, str]]] = {}  # table -> [(rows_left, value)] per column
    origin: dict[int, str | None] = {}
    for line in text.split("\n"):
        if not line:
            continue
        if line.startswith("#"):
            num, _, title = line[1:].partition("\t")
            titles[int(num)] = title.strip()
            continue
        num_s, _, rest = line.partition("\t")
        num = int(num_s)
        cells = rest.split("\t")
        if num not in tables:
            tables[num] = Table(num, titles.get(num, ""), cells)
            pending[num] = [(0, "")] * len(cells)
            continue
        t = tables[num]
        # rebuild full row: columns still covered by an earlier rowspan come first
        full: list[str] = []
        it = iter(cells)
        spans = pending[num]
        used_span = False
        for col in range(len(t.header)):
            left, value = spans[col]
            if left > 0:
                full.append(value)
                spans[col] = (left - 1, value)
                used_span = True
                continue
            cell = next(it, "")
            m = re.match(r"^\^(\d+)\^(.*)$", cell)
            if m:
                cell = m.group(2)
                spans[col] = (int(m.group(1)) - 1, cell)
                origin[num] = line
            full.append(cell)
        if next(it, None) is not None:
            raise ValueError(f"table {num}: more cells than header in row: {line!r}")
        t.rows.append(full)
        t.raw.append(line)
        t.span_origin.append(origin.get(num) if used_span else None)
    return tables


# ---------- small helpers ----------

FOOTNOTE = re.compile(r"\[\^(\d+)\]")


def strip_footnotes(s: str) -> tuple[str, list[str]]:
    notes = FOOTNOTE.findall(s)
    return FOOTNOTE.sub("", s).strip(), notes


def parse_date(s: str) -> dt.date:
    s = s.strip().replace("**", "")
    for fmt in ("%b %d, %Y", "%B %d, %Y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    raise ValueError(f"can't read date {s!r}")


def empty(s: str | None) -> bool:
    return s is None or s.strip() in ("", "\u2014", "-", "N/A")  # \u2014 is the dash some pages use for "none"


def clean_id_text(s: str) -> str:
    return s.replace("`", "").strip()


@dataclass
class Ctx:
    provider: str
    platform: str
    url: str
    retrieved_at: dt.datetime
    snapshot: str
    sha256: str

    def source(self, table: Table, i: int) -> Source:
        return Source(
            url=self.url,
            retrieved_at=self.retrieved_at,
            snapshot=self.snapshot,
            snapshot_sha256=self.sha256,
            table=table.title or f"table {table.number}",
            row=table.raw[i],
            row_continues=table.span_origin[i],
        )

    @property
    def read_on(self) -> dt.date:
        return self.retrieved_at.date()


# ---------- OpenAI ----------
# Tables: "Upcoming deprecations" (status column), "Past deprecations".
# Rows about features or endpoints (no `model-id` in backticks) are left out of the
# model calendar for now.

def parse_openai(tables: dict[int, Table], ctx: Ctx) -> list[Entry]:
    out: list[Entry] = []
    for t in tables.values():
        if t.title not in ("Upcoming deprecations", "Past deprecations"):
            continue
        h = [c.lower() for c in t.header]
        i_date = h.index("shutdown date")
        i_model = next(i for i, c in enumerate(h) if c.startswith("affected model"))
        i_repl = next(i for i, c in enumerate(h) if "replacement" in c)
        i_notice = h.index("notice date")
        i_status = h.index("status") if "status" in h else None
        for n, row in enumerate(t.rows):
            cell = row[i_model].strip()
            if not cell.startswith("`"):
                # A feature, an endpoint, or something done *on* a model
                # ("Fine-tuning on `ada`"). Not a model shutdown.
                continue
            ids = re.findall(r"`([^`]+)`", cell.split(" Historical price")[0])
            date_cell = row[i_date].replace("**", "").strip()
            extra_notes = []
            if date_cell.endswith("Earliest estimate"):
                date_cell = date_cell[: -len("Earliest estimate")]
                extra_notes.append("OpenAI marks this shutdown date as an earliest estimate.")
            date = parse_date(date_cell)
            if t.title == "Past deprecations":
                status = Status.retired
            else:
                label = row[i_status].strip().lower()
                status = {"deprecated": Status.deprecated}.get(label)
                if status is None:
                    raise ValueError(f"OpenAI: unknown status {row[i_status]!r}")
            for mid in ids:
                out.append(Entry(
                    id=f"openai/{mid}",
                    provider="OpenAI",
                    platform=ctx.platform,
                    model_id=mid,
                    status=status,
                    shutdown_date=date,
                    shutdown_date_kind=DateKind.exact,
                    notice_date=None if empty(row[i_notice]) else parse_date(row[i_notice]),
                    replacement=None if empty(row[i_repl]) else clean_id_text(row[i_repl]),
                    after_shutdown=None,
                    notes=extra_notes + (
                        ["OpenAI says fine-tuned versions follow the base model's shutdown date."]
                        if t.title == "Upcoming deprecations" else []),
                    source=ctx.source(t, n),
                ))
    # The same model can appear twice when OpenAI re-announced a date. Keep the
    # later shutdown date and say so.
    by_id: dict[str, Entry] = {}
    for e in out:
        prev = by_id.get(e.id)
        if prev is None:
            by_id[e.id] = e
            continue
        keep, drop = (e, prev) if e.shutdown_date > prev.shutdown_date else (prev, e)
        keep.notes.append(
            f"The page also lists an earlier shutdown date of {drop.shutdown_date.isoformat()} "
            f"for this model in another row. We use the later date."
        )
        by_id[e.id] = keep
    return list(by_id.values())


# ---------- Anthropic ----------
# Table 0 is the model status table. Later tables are the deprecation history,
# which also lists the recommended replacement and older retired models.

def parse_anthropic(tables: dict[int, Table], ctx: Ctx) -> list[Entry]:
    status_t = tables[0]
    history = [t for k, t in sorted(tables.items()) if k > 0 and t.header[:2] == ["Retirement date", "Deprecated model"]]
    repl: dict[str, tuple[str, Table, int]] = {}
    for t in history:
        for n, row in enumerate(t.rows):
            repl.setdefault(row[1], (row[2], t, n))

    out: list[Entry] = []
    seen: set[str] = set()
    for n, (mid, state, deprecated, retire) in enumerate(status_t.rows):
        state_l = state.lower()
        status = {"active": Status.active, "deprecated": Status.deprecated,
                  "retired": Status.retired, "legacy": Status.legacy}.get(state_l)
        if status is None:
            raise ValueError(f"Anthropic: unknown state {state!r}")
        r = retire.strip()
        if r.lower().startswith("not sooner than"):
            kind, date = DateKind.not_before, parse_date(r[len("not sooner than"):])
        elif r.lower() in ("to be announced", "n/a", ""):
            kind, date = DateKind.none, None
        else:
            kind, date = DateKind.exact, parse_date(r)
        notes = []
        if kind == DateKind.not_before and date < ctx.read_on:
            notes.append("The 'not sooner than' date has passed and the page still lists this model as Active.")
        out.append(Entry(
            id=f"anthropic/{mid}",
            provider="Anthropic",
            platform=ctx.platform,
            model_id=mid,
            status=status,
            shutdown_date=date,
            shutdown_date_kind=kind,
            notice_date=None if empty(deprecated) else parse_date(deprecated),
            replacement=repl[mid][0] if mid in repl else None,
            after_shutdown="Requests fail (the Messages API returns 404 not_found_error)." if status != Status.active else None,
            notes=notes,
            source=ctx.source(status_t, n),
        ))
        seen.add(mid)

    # Older models only appear in the history tables.
    for mid, (replacement, t, n) in repl.items():
        if mid in seen:
            continue
        date = parse_date(t.rows[n][0])
        # Derived: the retirement date is before the day we read the page.
        status = Status.retired if date < ctx.read_on else Status.deprecated
        out.append(Entry(
            id=f"anthropic/{mid}",
            provider="Anthropic",
            platform=ctx.platform,
            model_id=mid,
            status=status,
            shutdown_date=date,
            shutdown_date_kind=DateKind.exact,
            replacement=replacement,
            after_shutdown="Requests fail (the Messages API returns 404 not_found_error).",
            notes=["Status worked out from the retirement date; this model is only in the deprecation history."],
            source=ctx.source(t, n),
        ))
    return out


# ---------- Google (Gemini API) ----------
# No status column. Rules:
#   "No shutdown date announced"          -> active, no date
#   "N/A" + replacement says "routes"     -> rerouted, no date
#   a date + replacement says "route"     -> rerouted if the date has passed, else deprecated
#   a date otherwise                      -> retired if passed, else deprecated

def parse_google(tables: dict[int, Table], ctx: Ctx) -> list[Entry]:
    out: dict[str, Entry] = {}
    for t in tables.values():
        h = [c.lower() for c in t.header]
        if "shutdown date" not in h:
            raise ValueError(f"Google table {t.number}: unexpected header {t.header}")
        i_id, i_shut, i_repl = 0, h.index("shutdown date"), h.index("recommended replacement")
        for n, row in enumerate(t.rows):
            mid, shut, repl_text = row[i_id].strip(), row[i_shut].strip(), row[i_repl].strip()
            routes = bool(re.search(r"\broute", repl_text))
            m = re.match(r"^(.*?)\s*\((.*)\)$", repl_text)
            replacement = (m.group(1) if m else repl_text) or None
            note = m.group(2) if m else None
            if replacement and replacement.lower().startswith("none"):
                replacement = None
            if shut.lower() == "no shutdown date announced":
                status, kind, date = Status.active, DateKind.none, None
            elif shut.upper() == "N/A":
                if not routes:
                    raise ValueError(f"Google: N/A shutdown without routing note: {row}")
                status, kind, date = Status.rerouted, DateKind.none, None
            else:
                date, kind = parse_date(shut), DateKind.exact
                passed = date < ctx.read_on
                if routes:
                    status = Status.rerouted if passed else Status.deprecated
                else:
                    status = Status.retired if passed else Status.deprecated
            after = None
            if routes:
                after = f"Calls are routed to {replacement} instead of failing." if replacement else "Calls are routed to another model."
            elif date is not None:
                after = None
            entry = Entry(
                id=f"google/{mid}",
                provider="Google",
                platform=ctx.platform,
                model_id=mid,
                status=status,
                shutdown_date=date,
                shutdown_date_kind=kind,
                replacement=replacement,
                after_shutdown=after,
                notes=[note] if note else [],
                source=ctx.source(t, n),
            )
            if mid in out:
                prev = out[mid]
                if (prev.shutdown_date, prev.status) != (entry.shutdown_date, entry.status):
                    raise ValueError(f"Google: {mid} appears twice with different data")
                continue
            out[mid] = entry
    return list(out.values())


# ---------- AWS Bedrock (legacy lifecycle page) ----------
# Every model on this page is Legacy or past EOL. Dates can differ by region, so
# each region group is its own entry. Rule: EOL date before the day we read the
# page -> retired, otherwise legacy.

def parse_bedrock(tables: dict[int, Table], ctx: Ctx) -> list[Entry]:
    out: list[Entry] = []
    counts: dict[str, int] = {}
    for t in tables.values():
        h = [c.lower() for c in t.header]
        idx = {name: h.index(name) for name in
               ("model provider", "model name", "model id", "regions", "legacy date", "eol date",
                "public extended access start date")}
        for n, row in enumerate(t.rows):
            raw_ids = row[idx["model id"]]
            ids = []
            for part in raw_ids.split(","):
                part = part.strip()
                m = re.match(r"^(\S+)\s*(\((.*)\))?$", part)
                if not m:
                    raise ValueError(f"Bedrock: can't read model id {part!r}")
                ids.append((m.group(1), m.group(3)))
            eol = parse_date(row[idx["eol date"]])
            status = Status.retired if eol < ctx.read_on else Status.legacy
            ext = row[idx["public extended access start date"]].strip()
            notes = [f"Provider: {row[idx['model provider']]}. Model name: {row[idx['model name']]}."]
            if not empty(ext):
                notes.append(f"Public extended access start date on the page: {ext}.")
            for mid, endpoint in ids:
                key = f"aws-bedrock/{mid}"
                counts[key] = counts.get(key, 0) + 1
                scope = row[idx["regions"]]
                out.append(Entry(
                    id=f"{key}#{counts[key]}",
                    provider=row[idx["model provider"]],
                    platform="Amazon Bedrock" + (f" ({endpoint})" if endpoint else ""),
                    model_id=mid,
                    status=status,
                    shutdown_date=eol,
                    shutdown_date_kind=DateKind.exact,
                    notice_date=parse_date(row[idx["legacy date"]]),
                    after_shutdown="Requests fail unless you have a private arrangement with the provider.",
                    scope=f"Regions: {scope}",
                    notes=notes,
                    source=ctx.source(t, n),
                ))
    return out


# ---------- Microsoft Foundry (Azure) ----------
# Lifecycle labels on the page: GA, Preview, Legacy, Deprecated, Retired.
# GA and Preview models still have a scheduled retirement date.
# Fine-tuning schedules (the table with training/deployment dates) are not
# included yet.

AZURE_STATUS = {"ga": Status.active, "preview": Status.active, "legacy": Status.legacy,
                "deprecated": Status.deprecated, "retired": Status.retired}


def parse_azure(tables: dict[int, Table], ctx: Ctx) -> list[Entry]:
    out: list[Entry] = []
    seen: dict[str, int] = {}
    for t in tables.values():
        h = [c.lower() for c in t.header]
        if "lifecycle" not in h:
            continue  # fine-tuning table
        for n, row in enumerate(t.rows):
            model, version, life, date_s, repl = row
            date_s, notes_a = strip_footnotes(date_s)
            repl, notes_b = strip_footnotes(repl)
            status = AZURE_STATUS.get(life.strip().lower())
            if status is None:
                raise ValueError(f"Azure: unknown lifecycle {life!r}")
            date = None if empty(date_s) else parse_date(date_s)
            notes = [f"Page lifecycle label: {life}."]
            if date and date < ctx.read_on and status != Status.retired:
                notes.append("The retirement date has passed but the page has not changed the label.")
            fn = sorted(set(notes_a + notes_b), key=int)
            if fn:
                notes.append("See footnote " + ", ".join(fn) + " on the source page.")
            v = None if empty(version) else version.strip()
            mid = model.strip()
            key = f"azure/{mid}" + (f"@{v}" if v else "")
            seen[key] = seen.get(key, 0) + 1
            if seen[key] > 1:
                key = f"{key}#{seen[key]}"
            out.append(Entry(
                id=key,
                provider=t.title or "Microsoft Foundry",
                platform=ctx.platform,
                model_id=mid,
                model_version=v,
                status=status,
                shutdown_date=date,
                shutdown_date_kind=DateKind.exact if date else DateKind.none,
                replacement=None if empty(repl) else repl,
                notes=notes,
                source=ctx.source(t, n),
            ))
    return out


PARSERS = {
    "openai": parse_openai,
    "anthropic": parse_anthropic,
    "google": parse_google,
    "aws-bedrock": parse_bedrock,
    "azure": parse_azure,
}
