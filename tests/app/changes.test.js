import { test } from "node:test";
import assert from "node:assert/strict";
import { BREAKING, changesFor, changesMarkdown } from "../../app/changes.js";
import { prBody } from "../../app/fixpr.js";

test("every change note links a provider page", () => {
  for (const c of BREAKING.changes) {
    assert.ok(c.notes.length > 0);
    for (const n of c.notes) {
      assert.match(n.source, /^https:\/\/(developers\.openai\.com|learn\.microsoft\.com)\//);
      assert.ok(!n.text.includes("—"));
    }
  }
});

test("notes only show for the platforms a model is listed on", () => {
  assert.equal(changesFor("gpt-4o", [{ platform: "OpenAI API" }]).length, 1);
  assert.equal(changesFor("gpt-4o", [{ platform: "OpenAI API" }, { platform: "Microsoft Foundry" }]).length, 2);
  assert.equal(changesFor("gpt-4o", [{ platform: "Amazon Bedrock" }]).length, 0);
  assert.equal(changesFor("gpt-5", [{ platform: "OpenAI API" }]).length, 0);
});

test("fix PR body carries the change notes", () => {
  const c = { model_id: "gpt-4o", replacement: "gpt-6-luna",
    platforms: [{ platform: "OpenAI API", state: "soon", shutdown_date: "2027-01-14", source: "https://developers.openai.com/api/docs/deprecations" }] };
  const body = prBody(c, [], { owner: "o", name: "r", branch: "main" });
  assert.match(body, /What changes with the replacement/);
  assert.match(body, /max\\?_completion\\?_tokens/);
  assert.ok(body.indexOf("What changes") < body.indexOf("### Changed lines"));
  assert.equal(changesMarkdown([]), "");
});
