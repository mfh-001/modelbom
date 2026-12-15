import { test } from "node:test";
import assert from "node:assert/strict";
import { report, buildIndex } from "../../site/scan.mjs";
import { updateRegister, parseState, diffSnapshots, snapshot, render, riskComment, providerLookup, escapeMd, MARKER } from "../../app/register.js";
import { CALENDAR, TODAY } from "./fake-github.js";

const repo = { owner: "acme", name: "app", branch: "main" };
const providers = providerLookup(buildIndex(CALENDAR));
const scan = (files, days = 180, today = TODAY, cal = CALENDAR) =>
  report(Object.entries(files).map(([path, text]) => ({ path, text })), cal, days, today);

const files = {
  "src/a.py": 'client.create(model="old-model-1")\n',
  "src/b.ts": 'const m = "later-model-1";\nconst n = "soon-model-1";\n',
};

test("same input gives the same body, so nothing gets edited", () => {
  const r = scan(files);
  const first = updateRegister({ prevBody: null, result: r, repo, providers, today: TODAY });
  assert.ok(first.body.startsWith(MARKER));
  assert.equal(first.changed, true);
  assert.deepEqual(first.newlyAtRisk, []);

  const again = updateRegister({ prevBody: first.body, result: scan(files), repo, providers, today: "2026-12-16" });
  assert.equal(again.changed, false);
  assert.equal(again.body, first.body);

  // GitHub sometimes hands bodies back with \r\n
  const crlf = updateRegister({ prevBody: first.body.replace(/\n/g, "\r\n"), result: scan(files), repo, providers, today: "2026-12-16" });
  assert.equal(crlf.changed, false);
});

test("only the hidden cache changing doesn't count as a change", () => {
  const r = scan(files);
  const first = updateRegister({ prevBody: null, result: r, repo, providers, today: TODAY, cache: { tree: "a" } });
  const second = updateRegister({ prevBody: first.body, result: r, repo, providers, today: TODAY, cache: { tree: "b" } });
  assert.equal(second.changed, false);
  assert.deepEqual(parseState(first.body).cache, { tree: "a" });
});

test("body shows the table, a source link and the change log", () => {
  const { body } = updateRegister({ prevBody: null, result: scan(files), repo, providers, today: TODAY });
  assert.match(body, /\| `old-model-1` \| OpenAI \| OpenAI API \| Retired \| 2026-01-10 \| `new-model-2` \| \[src\/a\.py:1\]\(https:\/\/github\.com\/acme\/app\/blob\/main\/src\/a\.py#L1\) \| \[provider page\]\(<https:\/\/example\.com\/OpenAI-API>\) \|/);
  assert.match(body, /Shuts down within 180 days \(deprecated\)/);
  assert.match(body, /### Changes\n\n- 2026-12-15: first scan, 3 model IDs found, 2 need attention/);
  assert.doesNotMatch(body, /\u2014|\u2013/);
});

test("change detection: new risk, dropped model, date and replacement changes", () => {
  const r1 = scan(files);
  const first = updateRegister({ prevBody: null, result: r1, repo, providers, today: TODAY });

  // later-model-1 moves into the window, chain-model-1 shows up, soon-model-1 is removed
  const cal = structuredClone(CALENDAR);
  const later = cal.entries.find((e) => e.model_id === "later-model-1");
  later.shutdown_date = "2027-02-01";
  later.replacement = "soon-model-2";
  const files2 = { ...files, "src/b.ts": 'const m = "later-model-1";\n', "src/c.py": 'M = "chain-model-1"\n' };
  const r2 = scan(files2, 180, "2026-12-16", cal);
  const second = updateRegister({ prevBody: first.body, result: r2, repo, providers, today: "2026-12-16" });
  assert.equal(second.changed, true);
  assert.deepEqual(second.newlyAtRisk.sort(), ["chain-model-1", "later-model-1"]);
  const log = parseState(second.body).log.map(([d, t]) => `${d} ${t}`);
  assert.ok(log.includes("2026-12-16 `chain-model-1` found (retired)"));
  assert.ok(log.includes("2026-12-16 `later-model-1`: now shuts down within 180 days, was has a shutdown date"));
  assert.ok(log.includes("2026-12-16 `later-model-1` on OpenAI API: shutdown date changed from 2028-06-01 to 2027-02-01"));
  assert.ok(log.includes("2026-12-16 `later-model-1` on OpenAI API: suggested replacement changed from new-model-2 to soon-model-2"));
  assert.ok(log.includes("2026-12-16 `soon-model-1` no longer found"));
  assert.ok(log.at(-1).startsWith("2026-12-15 first scan"));

  const comment = riskComment(r2, second.newlyAtRisk);
  assert.match(comment, /`chain-model-1`: retired on OpenAI API \(2025-01-01\), suggested replacement: old-model-1\. Used in 1 place\./);
});

test("a model that was already at risk doesn't trigger another comment", () => {
  const prev = snapshot(scan(files));
  const next = structuredClone(prev);
  next["soon-model-1"].w = "retired";
  const d = diffSnapshots(prev, next, 180);
  assert.deepEqual(d.newlyAtRisk, []);
  assert.equal(d.log.length, 1);
});

test("moving a line changes the table but adds nothing to the log", () => {
  const first = updateRegister({ prevBody: null, result: scan(files), repo, providers, today: TODAY });
  const moved = { ...files, "src/a.py": '\n\nclient.create(model="old-model-1")\n' };
  const second = updateRegister({ prevBody: first.body, result: scan(moved), repo, providers, today: "2026-12-16" });
  assert.equal(second.changed, true);
  assert.equal(parseState(second.body).log.length, 1);
  assert.match(second.body, /src\/a\.py:3/);
});

test("a body someone edited by hand, without state, is rebuilt without comments", () => {
  const u = updateRegister({ prevBody: MARKER + "\nsomeone edited this", result: scan(files), repo, providers, today: TODAY });
  assert.deepEqual(u.newlyAtRisk, []);
  assert.equal(parseState(u.body).log.length, 1);
  assert.equal(parseState("<!-- modelbom:state bm90IGpzb24= -->"), null);
});

test("cells are escaped so file names can't break the table", () => {
  assert.equal(escapeMd("a|b`c<d>&[e]"), "a\\|b\\`c\\<d\\>&amp;\\[e\\]");
  const r = scan({ "we|ird [x].py": 'm = "old-model-1"\n' });
  const body = render({ result: r, repo, providers, log: [] });
  assert.match(body, /\[we\\\|ird \\\[x\\\]\.py:1\]\(https:\/\/github\.com\/acme\/app\/blob\/main\/we%7Cird%20%5Bx%5D\.py#L1\)/);
});

test("huge registers stay under GitHub's size limit", () => {
  const big = {};
  for (let i = 0; i < 400; i++) big[`dir${i}/file-with-a-long-name-${i}.py`] = 'a = "old-model-1"\nb = "multi-model-1"\nc = "later-model-1"\n';
  const u = updateRegister({ prevBody: null, result: scan(big), repo, providers, today: TODAY });
  assert.ok(u.body.length < 65_536, String(u.body.length));
  assert.match(u.body, /and 395 more/);
});

test("one model reads as one ID, and the provider's own row comes before Foundry", () => {
  const { body } = updateRegister({ prevBody: null, result: scan({ "a.py": 'x = "multi-model-1"\n' }), repo, providers, today: TODAY });
  assert.match(body, /1 model ID found\./);
  assert.match(body, /first scan, 1 model ID found,/);
  const rows = body.split("\n").filter((l) => l.startsWith("| `multi-model-1`"));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /OpenAI API/);
  assert.match(rows[0], /a\.py:1/);
  assert.match(rows[1], /Microsoft Foundry/);
});
