"""Sample repos from the official SDKs' "Used by" lists, clone them and scan them.

usage: python scripts/evidence/longtail.py --out data/evidence/<date> [--pages 20] [--sample 600]

Meant to run in GitHub Actions (see .github/workflows/evidence.yml). The "Used by"
pages list any public repo that declares the SDK as a dependency, so this reaches
small and new projects that code search indexes skip.

GitHub shows dependents newest first and only lets you page forward, so the pool is
the first --pages pages per SDK, i.e. roughly the most recently added dependents.
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import hashlib
import html
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from modelbom import scan  # noqa: E402
import analyze  # noqa: E402

SDKS = {
    "openai/openai-python": "openai",
    "openai/openai-node": "openai",
    "anthropics/anthropic-sdk-python": "anthropic",
    "anthropics/anthropic-sdk-typescript": "anthropic",
    "googleapis/python-genai": "google",
    "googleapis/js-genai": "google",
}
EXCLUDE_OWNERS = {"openai", "anthropics", "google-gemini", "googleapis", "google",
                  "GoogleCloudPlatform", "Azure", "Azure-Samples", "aws", "aws-samples", "awslabs"}
UA = "modelbom-evidence (+https://github.com/mfh-001/modelbom)"


def get(url: str, tries: int = 5) -> str:
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read().decode("utf-8", "replace")
        except Exception as e:  # 429s are common on these pages
            wait = 10 * (attempt + 1)
            print(f"  {url}: {e}, retrying in {wait}s", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"gave up on {url}")


PKG_LINK = re.compile(r'href="(/[^"]+/network/dependents\?package_id=[^"]+)"')
COUNT = re.compile(r"([\d,]+)\s*Repositories")
REPO_ROW = re.compile(r'data-hovercard-type="repository"[^>]*href="/([^/"]+/[^/"]+)"')
NEXT = re.compile(r'href="([^"]*dependents_after=[^"]+)"[^>]*>\s*Next')


def biggest_package(sdk_repo: str) -> tuple[str, int]:
    base = f"https://github.com/{sdk_repo}/network/dependents?dependent_type=REPOSITORY"
    first = get(base)
    links = sorted(set(html.unescape(m) for m in PKG_LINK.findall(first))) or [None]
    best = (base, -1)
    for link in links:
        url = base if link is None else "https://github.com" + link + "&dependent_type=REPOSITORY"
        page = first if link is None else get(url)
        m = COUNT.search(page)
        n = int(m.group(1).replace(",", "")) if m else 0
        if n > best[1]:
            best = (url, n)
        time.sleep(1)
    return best


def dependents(sdk_repo: str, pages: int) -> tuple[list[str], int]:
    url, total = biggest_package(sdk_repo)
    out: list[str] = []
    for _ in range(pages):
        page = get(url)
        out += REPO_ROW.findall(page)
        m = NEXT.search(page)
        if not m:
            break
        url = html.unescape(m.group(1))
        if url.startswith("/"):
            url = "https://github.com" + url
        time.sleep(1.5)
    return out, total


def pick(pool: list[str], n: int, seed: str, per_owner: int = 2) -> list[str]:
    # some owners have dozens of repos in a row on these pages; cap them so one person can't skew it
    out, owners = [], {}
    for r in sorted(pool, key=lambda r: hashlib.sha1((seed + r).encode()).hexdigest()):
        o = r.split("/")[0].lower()
        if owners.get(o, 0) >= per_owner:
            continue
        owners[o] = owners.get(o, 0) + 1
        out.append(r)
        if len(out) == n:
            break
    return out


def scan_repo(repo: str, index: dict, today: dt.date, cutoff: dt.date, url: str | None = None) -> dict:
    tmp = Path(tempfile.mkdtemp(prefix="mb-"))
    try:
        r = subprocess.run(
            ["git", "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags",
             "--filter=blob:limit=1m", url or f"https://github.com/{repo}.git", str(tmp / "r")],
            capture_output=True, text=True, timeout=180,
            env={"GIT_TERMINAL_PROMPT": "0", "PATH": "/usr/bin:/bin:/usr/local/bin"},
        )
        if r.returncode != 0:
            return {"error": "clone failed: " + r.stderr.strip().splitlines()[-1][:200] if r.stderr.strip() else "clone failed"}
        found: dict[str, list[str]] = {}
        for h in scan.scan_path(str(tmp / "r"), index):
            found.setdefault(h["model_id"], []).append(f"{h['file']}:{h['line']}")
        return analyze.classify(found, index, today, cutoff)
    except subprocess.TimeoutExpired:
        return {"error": "clone timed out"}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--pages", type=int, default=20, help="dependents pages per SDK (30 repos each)")
    ap.add_argument("--sample", type=int, default=600)
    ap.add_argument("--seed", default="modelbom-longtail")
    ap.add_argument("--cutoff", default="2027-06-30")
    ap.add_argument("--calendar", default=str(ROOT / "data" / "calendar.json"))
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    today = dt.date.today()
    cutoff = dt.date.fromisoformat(args.cutoff)
    calendar = json.loads(Path(args.calendar).read_text())
    index = scan.build_index(calendar)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    pool: dict[str, set[str]] = {}
    totals = {}
    for sdk_repo, sdk in SDKS.items():
        print(f"dependents of {sdk_repo}", file=sys.stderr)
        repos, totals[sdk_repo] = dependents(sdk_repo, args.pages)
        for r in repos:
            if r.split("/")[0] not in EXCLUDE_OWNERS:
                pool.setdefault(r, set()).add(sdk)
    sample = pick(list(pool), args.sample, args.seed)
    print(f"pool {len(pool)}, sampling {len(sample)}", file=sys.stderr)

    results = {}
    with cf.ThreadPoolExecutor(args.workers) as ex:
        futs = {ex.submit(scan_repo, r, index, today, cutoff): r for r in sample}
        for i, f in enumerate(cf.as_completed(futs), 1):
            repo = futs[f]
            results[repo] = {"sdks": sorted(pool[repo]), **f.result()}
            if i % 25 == 0:
                print(f"  scanned {i}/{len(sample)}", file=sys.stderr)

    summary = analyze.summarize(results, today, cutoff)
    summary.update({
        "source": "GitHub 'Used by' lists of the official SDKs, newest dependents first",
        "sdk_dependents_total": totals,
        "pages_per_sdk": args.pages,
        "pool_size": len(pool),
        "seed": args.seed,
        "calendar_generated_at": calendar.get("generated_at"),
        "clone_errors": sum(1 for r in results.values() if r.get("error")),
    })
    (out_dir / "longtail.json").write_text(json.dumps({**summary, "repos": results}, indent=1) + "\n")
    print(json.dumps({k: v for k, v in summary.items() if k != "top_models"}, indent=1))
    for t in summary["top_models"][:15]:
        print(f"{t['repos']:4d}  {t['state']:9s}  {t['model_id']}")


if __name__ == "__main__":
    main()
