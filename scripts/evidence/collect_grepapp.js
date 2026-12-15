// Collects raw lines for the "how many repos use a retiring model" check.
// Run in a browser tab on https://grep.app (its API only answers same-origin requests).
//
//   1. paste this file into the console
//   2. collect({ regexes: <the two lines printed by scripts/evidence/prefilter.py> })
//   3. when window.EV.done is true, save JSON.stringify(window.EV) to data/evidence/<date>/raw.json
//   4. python scripts/evidence/analyze.py data/evidence/<date>/raw.json
//
// This only gathers lines. Deciding what is a model id happens in modelbom.scan, same as the scanner.

const SDK_QUERIES = [
  { sdk: "openai", q: "from openai import", lang: "Python" },
  { sdk: "openai", q: "import openai", lang: "Python" },
  { sdk: "anthropic", q: "from anthropic import", lang: "Python" },
  { sdk: "anthropic", q: "import anthropic", lang: "Python" },
  { sdk: "google", q: "from google import genai", lang: "Python" },
  { sdk: "google", q: "import google.generativeai", lang: "Python" },
  { sdk: "openai", q: "from \"openai\"", lang: "TypeScript" },
  { sdk: "openai", q: "from 'openai'", lang: "TypeScript" },
  { sdk: "anthropic", q: "@anthropic-ai/sdk", lang: "TypeScript" },
  { sdk: "google", q: "@google/genai", lang: "TypeScript" },
  { sdk: "google", q: "@google/generative-ai", lang: "TypeScript" },
  { sdk: "openai", q: "from \"openai\"", lang: "JavaScript" },
  { sdk: "anthropic", q: "@anthropic-ai/sdk", lang: "JavaScript" },
];

// the providers' own repos are left out
const EXCLUDE_OWNERS = new Set(["openai", "anthropics", "google-gemini", "googleapis", "google",
  "GoogleCloudPlatform", "Azure", "Azure-Samples", "aws", "aws-samples", "awslabs"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(params) {
  const url = "/api/search?" + new URLSearchParams(params).toString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(url);
    if (r.ok) return r.json();
    if (r.status === 400) return null; // past the last page
    await sleep(3000 * (attempt + 1)); // 429 or 5xx
  }
  throw new Error("grep.app kept failing for " + url);
}

async function workers(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

function snippetLines(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...doc.querySelectorAll("tr[data-line]")].map((tr) => [Number(tr.dataset.line), tr.querySelector("pre")?.textContent ?? ""]);
}

async function collect({ regexes, sampleSize = 600, seed = "modelbom-2026-12", maxPagesSdk = 100, maxPagesRepo = 5, delay = 200, conc = 4 }) {
  const EV = (window.EV = { started: new Date().toISOString(), regexes, seed, sampleSize, maxPagesRepo, concurrency: conc,
    sdkQueries: SDK_QUERIES, excludeOwners: [...EXCLUDE_OWNERS], pool: {}, sample: [], repos: {}, progress: "", done: false, qdone: 0 });

  // 1. pool of repos that import an LLM SDK
  await workers(SDK_QUERIES, conc, async ({ sdk, q, lang }) => {
    for (let page = 1; page <= maxPagesSdk; page++) {
      const j = await api({ q, page, "f.lang": lang });
      const hits = j?.hits?.hits ?? [];
      for (const h of hits) {
        if (EXCLUDE_OWNERS.has(h.repo.split("/")[0])) continue;
        (EV.pool[h.repo] ||= new Set()).add(sdk);
      }
      EV.progress = `pool: ${EV.qdone}/${SDK_QUERIES.length} queries done, ${Object.keys(EV.pool).length} repos`;
      if (hits.length < 10) break;
      await sleep(delay);
    }
    EV.qdone++;
  });
  for (const k in EV.pool) EV.pool[k] = [...EV.pool[k]];

  // 2. fixed pseudo-random sample, so the run can be repeated
  EV.sample = Object.keys(EV.pool).sort((a, b) => fnv(seed + a) - fnv(seed + b) || (a < b ? -1 : 1)).slice(0, sampleSize);

  // 3. candidate lines per sampled repo
  let n = 0;
  await workers(EV.sample, conc, async (repo) => {
    const rec = (EV.repos[repo] = { sdks: EV.pool[repo], files: {}, totals: [], pages: [] });
    for (const [k, regex] of regexes.entries()) {
      rec.totals[k] = 0; rec.pages[k] = 0;
      for (let page = 1; page <= maxPagesRepo; page++) {
        const j = await api({ q: regex, regexp: "true", page, "f.repo": repo });
        if (!j) break;
        rec.totals[k] = j.hits.total;
        rec.pages[k] = page;
        for (const h of j.hits.hits) (rec.files[h.path] ||= []).push(...snippetLines(h.content?.snippet ?? ""));
        if (j.hits.hits.length < 10) break;
        await sleep(delay);
      }
    }
    EV.progress = `repos: ${++n}/${EV.sample.length}`;
  });
  EV.finished = new Date().toISOString();
  EV.done = true;
  EV.progress = "done";
}
