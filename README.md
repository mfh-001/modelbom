# ModelBOM

Shutdown dates for the AI models in your code, with a source for every date.

OpenAI, Anthropic, Google, AWS and Microsoft each publish retirement schedules on their own docs pages, in their own formats. When a model shuts down, calls to it fail, or in some cases quietly go to a different model. ModelBOM collects those schedules into one list you can search.

Site: https://modelbom.vercel.app

## What's in it

About 560 model entries from five provider pages, re-read every day (the live count is on the site):

| Platform | Page |
|---|---|
| OpenAI API | https://developers.openai.com/api/docs/deprecations |
| Claude API and other Anthropic-operated platforms | https://platform.claude.com/docs/en/about-claude/model-deprecations |
| Gemini API | https://ai.google.dev/gemini-api/docs/deprecations |
| Amazon Bedrock (models launched before Sep 7, 2026) | https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.html |
| Microsoft Foundry | https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirement-schedule |

Each entry in `data/calendar.json` has the model ID, platform, status, shutdown date, the provider's suggested replacement, and the exact table row it came from.

## How the data is collected

1. The provider page is opened in a browser.
2. `scripts/extract_tables.js` copies every table as tab-separated text and prints a sha256 of it.
3. That text is saved to `data/sources/` without edits, and the hash goes into `data/sources/sources.json`.
4. `python -m modelbom.build` checks each hash, parses the tables, and writes `data/calendar.json`. Rows that don't fit the expected format stop the build.

Nothing is typed in by hand. A GitHub Action re-reads every page daily with the same script (`scripts/refresh.py`). When a model ID, date, status or replacement changes, it opens a pull request listing exactly what changed.

## Not covered yet

- Google Vertex AI
- Bedrock models launched after September 7, 2026 (their dates are on individual model cards)
- Fine-tuning schedules
- Feature and endpoint shutdowns that aren't tied to a model ID

## Scan a repo

On the site: https://modelbom.vercel.app/scan. Paste a public GitHub repo. It runs in your browser.

As a GitHub Action, in `.github/workflows/modelbom.yml`:

```yaml
name: modelbom
on: [push, pull_request]
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: mfh-001/modelbom@v1
        with:
          days: 90         # warn when a model shuts down within this many days
          fail-on: never   # or: retired, soon
```

It adds a warning to each line that uses a retired, rerouted or soon-to-retire model. It reads the latest calendar from the site and falls back to the copy in the action if the site can't be reached.

To also keep the "ModelBOM: AI model register" issue in your repo, without installing the GitHub App, turn on `register` and give the workflow permission to write issues:

```yaml
name: modelbom
on:
  push:
  pull_request:
  schedule:
    - cron: "0 6 * * *"   # daily, so calendar changes reach you without a push
permissions:
  contents: read
  issues: write
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: mfh-001/modelbom@v1
        with:
          register: true
          # license-key: ${{ secrets.MODELBOM_LICENSE_KEY }}   # private repos, after the beta
```

The issue is the same one the app keeps: same table, same change list, and a comment only when a model newly needs attention. It is only updated on runs for the default branch, so pull requests don't change it. `ignore` and `days` in `.github/modelbom.yml` apply to it (if the file has no `days`, the action's `days` input is used).

Your code stays in your CI. The action reads files on the runner and sends nothing except requests to your own repo's GitHub API (with the workflow's `GITHUB_TOKEN`) to read the repo details and write the issue. The only other request is a download of the public calendar.

`register` is free on public repos. On private repos it is free during the beta, through January 31, 2027. After that it needs a `license-key` (see https://modelbom.vercel.app/pricing). The key is checked offline. Without a valid key the scan and the warnings still run, the issue is not updated, and the log says why. A missing or wrong key never fails the build.

From the command line (Python 3.10+, no dependencies):

```
python -m modelbom.scan /path/to/repo --days 90 --fail-on never
```

For an AI system register (one row per model and platform, with status, shutdown date, suggested replacement, where it's used and the provider page as evidence):

```
python -m modelbom.scan /path/to/repo --format csv --system "Billing assistant" > register.csv
```

The scan page has the same export as a "Download register (CSV)" button.

What the scanner looks at: quoted strings in code files, and values in YAML, TOML, JSON and .env files. Short or common IDs (`o3`, `whisper`) only match when the whole string is the ID and the line mentions a model, engine or deployment. It can't tell which platform your code calls, so each result lists every platform where that ID appears. IDs built at runtime aren't seen.

## ModelBOM Watch (GitHub App)

Beta, free during the beta. Install it at https://github.com/apps/modelbom-watch.

A GitHub App that scans every repo you install it on, public or private, with the same rules as the scanner above. It keeps one issue per repo, "ModelBOM: AI model register", up to date with each model ID, where it's used, its shutdown date, the suggested replacement and the provider page. It comments only when a model newly needs attention, and if you turn it on, opens draft pull requests that switch to the provider's named replacement. It never merges anything.

There is no database: the register lives in an issue in your own repo. What it reads, what it logs, the permissions it asks for, the config file and how to self-host are in [docs/github-app.md](docs/github-app.md).

Everything is free on public repos, plus one private repo. More private repos: $19 per GitHub organization per month, or $190 per year. Free for everyone during the beta, through January 31, 2027. See https://modelbom.vercel.app/pricing. What it reads and keeps: https://modelbom.vercel.app/data.

## Work on it

```
pip install -e ".[dev]"
python -m modelbom.build
python -m pytest -q
node --test tests/app/
python -m http.server -d site
```

## Found a wrong date?

Open an issue with the model ID and a link to the provider page. Corrections come from re-capturing the page, not from editing the data by hand.

## License

See LICENSE.
