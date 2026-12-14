# ModelBOM

Shutdown dates for the AI models in your code, with a source for every date.

OpenAI, Anthropic, Google, AWS and Microsoft each publish retirement schedules on their own docs pages, in their own formats. When a model shuts down, calls to it fail, or in some cases quietly go to a different model. ModelBOM collects those schedules into one list you can search.

Site: https://modelbom.vercel.app

## What's in it

545 entries from five provider pages, read on December 14, 2026:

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

Nothing is typed in by hand. If a provider page changes, it gets captured again.

## Not covered yet

- Google Vertex AI
- Bedrock models launched after September 7, 2026 (their dates are on individual model cards)
- Fine-tuning schedules
- Feature and endpoint shutdowns that aren't tied to a model ID

## Use it

```
pip install -e ".[dev]"
python -m modelbom.build
python -m pytest -q
python -m http.server -d site
```

## Found a wrong date?

Open an issue with the model ID and a link to the provider page. Corrections come from re-capturing the page, not from editing the data by hand.

## License

See LICENSE.
