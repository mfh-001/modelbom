import { test } from "node:test";
import assert from "node:assert/strict";
import { report, buildIndex } from "../../site/scan.mjs";
import { editFile, fixCandidates, branchName, prDecision, prBody, isConcreteId } from "../../app/fixpr.js";
import { CALENDAR, TODAY } from "./fake-github.js";

const index = buildIndex(CALENDAR);
const scan = (files, days = 180) => report(Object.entries(files).map(([path, text]) => ({ path, text })), CALENDAR, days, TODAY);

test("only exact quoted hits change, the rest of the line stays", () => {
  const text = [
    'resp = client.create(model="old-model-1", temperature=0)  # was "old-model-1-beta"',
    "# we used old-model-1 before",
    'label = "old-model-1 is retired"',
    "fallback = 'old-model-1' if a else `old-model-1`",
    'other = "old-model-10"',
    'route = "openai/old-model-1"',
  ].join("\r\n") + "\r\n";
  const { text: out, changes } = editFile(text, "code", index, "old-model-1", "new-model-2");
  assert.deepEqual(changes.map((c) => c.line), [1, 4]);
  const lines = out.split("\r\n");
  assert.equal(lines[0], 'resp = client.create(model="new-model-2", temperature=0)  # was "old-model-1-beta"');
  assert.equal(lines[1], "# we used old-model-1 before");
  assert.equal(lines[2], 'label = "old-model-1 is retired"');
  assert.equal(lines[3], "fallback = 'new-model-2' if a else `new-model-2`");
  assert.equal(lines[4], 'other = "old-model-10"');
  assert.equal(lines[5], 'route = "openai/old-model-1"');
  assert.equal(out.split("\r\n").length, text.split("\r\n").length);
  assert.equal(changes[0].before, text.split("\r\n")[0]);
});

test("unquoted config values are left for a person", () => {
  const { changes } = editFile("model: old-model-1\nother: 'old-model-1'\n", "config", index, "old-model-1", "new-model-2");
  assert.deepEqual(changes.map((c) => c.line), [2]);
});

test("a byte order mark and mixed line endings survive", () => {
  const text = '﻿a = "old-model-1"\nb = 1\r\nc = "old-model-1"';
  const { text: out } = editFile(text, "code", index, "old-model-1", "new-model-2");
  assert.equal(out, '﻿a = "new-model-2"\nb = 1\r\nc = "new-model-2"');
});

test("fix candidates need a clear, safe replacement", () => {
  const r = scan({
    "a.py": [
      'a = "old-model-1"', // retired, names new-model-2: yes
      'b = "soon-model-1"', // inside 180 days, names soon-model-2: yes
      'c = "multi-model-1"', // Foundry disagrees, but the provider's own row wins: yes
      'h = "split-model-1"', // two non-Foundry platforms disagree: no
      'd = "chain-model-1"', // replacement is retired itself: no
      'e = "later-model-1"', // outside the window: no
      'f = "vague-model-1"', // replacement isn't a model ID: no
      'g = "new-model-2"', // fine: no
    ].join("\n"),
  });
  assert.deepEqual(fixCandidates(r, index).map((c) => [c.model_id, c.replacement]),
    [["multi-model-1", "new-model-2"], ["old-model-1", "new-model-2"], ["soon-model-1", "soon-model-2"]]);
  // with a 30 day window soon-model-1 isn't due yet
  assert.deepEqual(fixCandidates(scan({ "a.py": 'b = "soon-model-1"' }, 30), index), []);
});

test("concrete model IDs", () => {
  for (const ok of ["gpt-5.6-sol", "claude-haiku-4-5-20251001", "anthropic.claude-3-haiku-20240307-v1:0", "o3"]) assert.ok(isConcreteId(ok), ok);
  for (const bad of ["see the migration guide", "gpt-5, or gpt-4.1", "[guide](https://x)", "No one-to-one replacement", "", null, "a`b1"]) assert.ok(!isConcreteId(bad), String(bad));
});

test("branch names are valid git refs", () => {
  assert.equal(branchName("gpt-4o"), "modelbom/replace-gpt-4o");
  assert.equal(branchName("anthropic.claude-3-haiku-20240307-v1:0"), "modelbom/replace-anthropic.claude-3-haiku-20240307-v1-0");
  assert.equal(branchName("models/x..y.lock"), "modelbom/replace-models-x.y-lock");
});

test("never reopen a PR a person closed, never duplicate an open one", () => {
  assert.deepEqual(prDecision([]), { action: "create" });
  assert.equal(prDecision([{ state: "open" }]).action, "skip");
  assert.equal(prDecision([{ state: "closed", merged_at: null }]).action, "skip");
  assert.equal(prDecision([{ state: "closed", merged_at: "2026-12-01" }]).action, "skip");
  assert.match(prDecision([{ state: "closed" }]).reason, /closed/);
});

test("PR body lists every changed line, the source, the date and the warning", () => {
  const r = scan({ "src/a.py": 'x = 1\nm = "soon-model-1"\n' });
  const [c] = fixCandidates(r, index);
  const body = prBody(c, [{ path: "src/a.py", changes: [{ line: 2, before: 'm = "soon-model-1"', after: 'm = "soon-model-2"' }] }],
    { owner: "acme", name: "app", branch: "main" }, [{ file: "conf.yml", line: 4 }]);
  assert.match(body, /shuts down on 2027-03-01/);
  assert.match(body, /\[provider page\]\(<https:\/\/example\.com\/Claude-API>\)/);
  assert.match(body, /-m = "soon-model-1"\n\+m = "soon-model-2"/);
  assert.match(body, /behave differently, cost a different amount, and give different output/);
  assert.match(body, /Test this before you merge it/);
  assert.match(body, /conf\.yml:4/);
  assert.doesNotMatch(body, /\u2014|\u2013/);
});
