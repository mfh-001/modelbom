# ModelBOM Watch (GitHub App)

Beta. Free while the beta runs.

ModelBOM Watch is a GitHub App that checks every repo you install it on, public or private, for AI model IDs and tells you when one is retired or about to shut down. It uses the same matching rules and the same calendar as the free scanner and GitHub Action. The calendar, scanner and Action stay free.

## What it does

- **Scans each repo** on install, when repos are added, on every push to the default branch, and once a day. The daily run is there so that a date change in the calendar reaches you even if nobody pushes.
- **Keeps a register issue** called "ModelBOM: AI model register" in each repo where it finds at least one model ID. The issue lists each model ID, where it is used (file and line), the provider and platform, its status, the shutdown date, the provider's suggested replacement, and a link to the provider page the date came from.
  - The app edits the same issue in place. It only edits it when something you can see has changed, so the issue's edit history is a record of real changes.
  - A dated "Changes" list at the bottom says what changed: a model found or gone, a status change, a new shutdown date or replacement.
  - It posts a comment only when a model newly needs attention (retired, rerouted, or shutting down inside your alert window), so you get a notification for that and nothing else.
  - It finds the issue again by a hidden marker in its text, so you can rename it. Don't remove the hidden comments at the end of the text; they hold what the app needs to tell what changed. If they go missing the app starts a fresh change list.
  - Closing the issue stops the comments. The table keeps updating. The app never reopens it.
- **Opens draft pull requests** if you turn them on (see the config file below). A draft PR is only opened when all of these are true:
  - every calendar row for that model ID on its home platform says it is retired, rerouted, or shutting down inside your alert window. The home platform is the provider's own API (OpenAI API for gpt-4o, not Microsoft Foundry), the same rule the findings use. Other platforms are still listed in the PR so Foundry users can see their own date and replacement,
  - the home rows that name a replacement all name the same single model ID (not a sentence, not a choice of two),
  - that replacement isn't retired or shutting down soon itself.

  Each PR is on its own branch, `modelbom/replace-<model id>`, one per model ID per repo. It only changes quoted strings that are exactly the model ID, such as `"gpt-4o"`, on the lines the scanner found. It does not touch unquoted config values, longer strings, comments, or files that aren't valid UTF-8; the PR lists those places so you can check them by hand. The PR body lists every changed line, the shutdown date, and the source link, and says plainly that the new model can behave, cost and answer differently and needs testing.

## What it does not do

- It never merges anything and never pushes to your default branch. It only writes to branches under `modelbom/`.
- It never reopens a pull request a person closed, and never opens a second one for the same model while one is open. A closed (or merged) PR on a `modelbom/` branch means that model is left alone for good in that repo.
- It doesn't run your code, call any AI model, or send your code anywhere except back to your own repo.
- It can't tell which platform your code calls. `gpt-4o` on the OpenAI API and on Azure have different dates, so the register lists every platform where the ID appears.
- It doesn't see model IDs built at runtime, for example from environment variables.
- It creates no issue in repos where it finds no model IDs.

## Permissions and why

| Permission | Level | Why |
|---|---|---|
| Metadata | read | Required by GitHub for every app. Repo names, default branch, whether it is private. |
| Contents | read and write | Read: to list and read files. Write: only to create the `modelbom/replace-...` branch and commit for a fix PR. |
| Issues | write | To create and update the register issue and post the "needs attention" comment. |
| Pull requests | write | To open draft fix PRs and to check whether one was opened or closed before. |

Events: `push` (re-scan when the default branch changes) and `installation_repositories` (scan repos you add). GitHub sends `installation` events to every app without asking.

About contents write: GitHub permissions belong to the app, not to each repo, so an installation gets write access to code even if you never turn on `fix_prs`. The app only uses it when `fix_prs: true` is in that repo's config. If you don't want to give any write access to code, self-host your own copy (below) with contents set to read. Everything except fix PRs still works, and the register will say that fix PRs are off because of the missing permission.

## What it reads, and what is kept where

While scanning, the app reads the repo's file list and the code and config files the scanner looks at (the same file types as the free scanner, files up to 1 MB, at most 600 files per repo). File contents are held in memory only for that run and are not written anywhere except, for fix PRs, back into your own repo.

There is no database. What the app keeps between runs lives in your repo, in the register issue: the table, the change list, and a hidden comment with the last scan's results (model IDs, statuses, dates, file paths and line numbers, and the commit tree it scanned, so an unchanged repo doesn't have to be read again).

Outside your repos, these things exist:

- **On GitHub's side**, the installation itself (which account installed it and which repos it can see). GitHub keeps this for every app.
- **On Vercel**, where the app runs, request and function logs. Each scan logs one line with the repo's full name, the installation ID, how many model IDs were found, what happened to the register (created, updated, unchanged), and for fix PRs the model ID and PR number or the reason it was skipped. Errors log the GitHub API path that failed and GitHub's message. The installation ID and repo name also appear in the URLs of the app's internal requests, which Vercel logs. Logs never contain tokens or file contents. Vercel deletes logs after a period set by the hosting plan.
- **Later, for billing**: once paid plans start, the payment provider (Paddle) will hold billing details, and the app will need to know which installations have paid. During the beta nothing about billing is stored, and public repos will stay free.

## The config file

Put `.github/modelbom.yml` in the repo's default branch. All keys are optional.

```yaml
fix_prs: false      # true to open draft fix PRs. Default false.
days: 180           # alert window in days, 1 to 730. Default 180.
ignore:             # path globs to skip
  - tests/**
  - docs/
  - "*.ipynb"
```

The file is read with a small parser that only understands what you see above:

- `key: value` lines, `#` comments and blank lines.
- `ignore` as a list of `- item` lines, or on one line as `ignore: [a/**, "b/*.py"]`.
- Values may be quoted with `"` or `'`.

In globs, `*` matches anything except `/`, `**` matches any number of folders, `?` matches one character. A pattern ending in `/` means that folder and everything in it. A pattern with no `/` matches the file name in any folder. Paths are relative to the repo root.

Anything the parser doesn't understand is ignored, bad values fall back to the default, and the problem is listed under "Notes" in the register issue. Files over 10 KB are ignored.

## Without installing the app

If you'd rather not give a third-party app access to your code, the GitHub Action can keep the same register issue from inside your own workflow. Set `register: true` and add `permissions: issues: write` to the workflow. The full example is in the README under "Scan a repo".

- It writes the same issue as the app, with the same marker, change list and comments, so you can switch between the two without getting a second issue.
- Files are read on the runner. The only requests are to your own repo's GitHub API, with the workflow's `GITHUB_TOKEN`, and a download of the public calendar. No file contents or register data are sent anywhere else, and nothing reaches the ModelBOM servers except that calendar download.
- `.github/modelbom.yml` works the same (`ignore`, `days`). `fix_prs` does not: only the app opens pull requests.
- The issue is only updated on runs for the default branch. Add a daily `schedule` trigger so calendar changes reach you without a push.
- Free on public repos. Private repos are free during the beta (through January 31, 2027) and then need a `license-key` input, checked offline. Without one the scan still runs and prints its warnings, but the issue is not updated. It never fails the build.

## Self-hosting

You need a Vercel project (or anything that runs Vercel-style Node 22 functions) and a GitHub account or org to own the app.

1. Deploy this repo to Vercel. `vercel.json` sets up the static site, the two functions (`api/webhook.js`, `api/cron.js`) and one daily cron job.
2. Register the app from `app/manifest.json`. Change `url`, `hook_attributes.url` (your deployment's `/api/webhook`) and `public` first. You can paste the manifest into GitHub's manifest flow, or create the app by hand under Settings > Developer settings > GitHub Apps with the same permissions and events.
3. Generate a private key and a webhook secret for the app.
4. Set these environment variables on Vercel:

   | Name | Value |
   |---|---|
   | `GITHUB_APP_ID` | the app's ID |
   | `GITHUB_PRIVATE_KEY` | the full PEM private key. Literal `\n` in place of newlines is fine. |
   | `GITHUB_WEBHOOK_SECRET` | the webhook secret |
   | `CRON_SECRET` | a long random string. Vercel sends it to the cron route, and the app uses it to call its own scan route. |
   | `APP_URL` | optional. The app's base URL, if it isn't the Vercel production URL. |
   | `MODELBOM_CALENDAR_URL` | optional. Where to read the calendar. Defaults to the public one, falling back to the copy deployed with the app. |

5. Redeploy so the variables take effect, then install the app on a repo and push to its default branch.

How a run works: the daily cron calls `/api/cron`, which lists installations and calls `/api/cron?installation=ID` for each one. That call lists the repos and calls `/api/cron?installation=ID&repo=owner/name` for each repo, and that call does the scan. Each of these is its own function run, so a large org doesn't have to fit in one function's time limit. Every call needs the `CRON_SECRET` bearer token. Webhooks with a missing or wrong signature get a 401.

The functions are set to a 300 second limit, which needs Vercel's fluid compute (on by default for new projects). Without it Hobby projects are capped at 60 seconds; lower `maxDuration` in `vercel.json` if deploys complain.

Rate limits: the app waits when GitHub says to (`retry-after`, `x-ratelimit-reset`, secondary limits) for up to a minute, then gives up on that repo until the next run. A repo whose files haven't changed since the last full read is not read again, for up to 7 days.

Known limits: if a push and the daily run scan the same repo at the same moment, both could create a register issue or a PR. It's unlikely; close the duplicate. A branch under `modelbom/` with no PR on it is treated as the app's own and may be overwritten.

## Tests

```
node --test tests/app/
```

## What changes with the replacement

For models with a known replacement, the register issue and draft fix PRs include a short list of what changes when you switch, such as parameters the new model rejects or features it drops. Every note links the provider page it came from. The notes live in `app/changes.js` and carry the date they were last checked.
