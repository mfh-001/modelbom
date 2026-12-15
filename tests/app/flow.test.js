import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { FakeGitHub, CALENDAR, TODAY } from "./fake-github.js";
import { runRepoJob } from "../../app/run.js";
import { handleWebhook } from "../../api/webhook.js";
import { handleCron } from "../../api/cron.js";
import { jobsForEvent, cronAuthorized, parseJob } from "../../app/dispatch.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "1", GITHUB_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
  GITHUB_WEBHOOK_SECRET: "hook", CRON_SECRET: "cron", APP_URL: "https://watch.example",
};
const quiet = () => {};

async function run(gh, today = TODAY) {
  return runRepoJob(env, 1, gh.full, { fetch: gh.fetch, calendar: CALENDAR, today, log: quiet, sleep: async () => {} });
}

const FILES = {
  "src/chat.py": 'import x\nresp = client.create(model="old-model-1")  # keep this comment\n',
  "config.yml": "model: old-model-1\n",
  "src/ok.ts": 'const m = "new-model-2";\n',
};

test("first run creates the register, second run edits nothing", async () => {
  const gh = new FakeGitHub({ files: FILES });
  const out = await run(gh);
  assert.equal(out.register, "created");
  assert.equal(gh.issues.length, 1);
  assert.equal(gh.issues[0].title, "ModelBOM: AI model register");
  assert.equal(gh.comments.length, 0);
  assert.equal(gh.pulls.length, 0, "fix PRs are off by default");

  gh.calls.length = 0;
  const again = await run(gh, "2026-12-16");
  assert.equal(again.register, "unchanged");
  assert.equal(gh.issues[0].edits, undefined);
  // nothing changed in the repo, so the files weren't read again
  assert.ok(!gh.calls.some((c) => c.includes("/git/blobs/")), gh.calls.join("\n"));
});

test("the register is found by its marker even after someone renames it", async () => {
  const gh = new FakeGitHub({ files: FILES });
  await run(gh);
  gh.issues[0].title = "Model inventory";
  await run(gh);
  assert.equal(gh.issues.length, 1);
});

test("a push that adds a retired model edits the body and comments once", async () => {
  const gh = new FakeGitHub({ files: FILES });
  await run(gh);
  gh.setFiles({ ...FILES, "src/new.py": 'M = "chain-model-1"\n' });
  const out = await run(gh, "2026-12-16");
  assert.equal(out.register, "updated");
  assert.equal(gh.comments.length, 1);
  assert.match(gh.comments[0].body, /chain-model-1/);
  assert.match(gh.issues[0].body, /2026-12-16: `chain-model-1` found \(retired\)/);

  await run(gh, "2026-12-17");
  assert.equal(gh.comments.length, 1);
});

test("closed register still updates but stays quiet", async () => {
  const gh = new FakeGitHub({ files: FILES });
  await run(gh);
  gh.issues[0].state = "closed";
  gh.setFiles({ ...FILES, "src/new.py": 'M = "chain-model-1"\n' });
  await run(gh);
  assert.equal(gh.comments.length, 0);
  assert.equal(gh.issues[0].state, "closed");
  assert.match(gh.issues[0].body, /chain-model-1/);
});

test("no issue for a repo without model IDs", async () => {
  const gh = new FakeGitHub({ files: { "a.py": "print(1)\n" } });
  const out = await run(gh);
  assert.equal(out.register, "none");
  assert.equal(gh.issues.length, 0);
});

test("ignore and days from .github/modelbom.yml are used", async () => {
  const gh = new FakeGitHub({ files: { ...FILES, ".github/modelbom.yml": "days: 30\nignore:\n  - src/\n  - config.yml\n" } });
  const out = await run(gh);
  assert.equal(out.models, 0);
});

test("fix_prs opens one draft PR on its own branch and leaves main alone", async () => {
  const gh = new FakeGitHub({ files: { ...FILES, ".github/modelbom.yml": "fix_prs: true\n" } });
  const mainBefore = gh.refs.get("main");
  const out = await run(gh);
  assert.deepEqual(out.fixes, [{ model: "old-model-1", pr: 100 }]);
  assert.equal(gh.refs.get("main"), mainBefore);
  const pr = gh.pulls[0];
  assert.equal(pr.draft, true);
  assert.equal(pr.head, "modelbom/replace-old-model-1");
  assert.equal(pr.base, "main");
  assert.match(pr.body, /config\.yml:1/, "the unquoted YAML value is listed as untouched");

  const changed = gh.filesAt("modelbom/replace-old-model-1");
  assert.equal(changed["src/chat.py"], 'import x\nresp = client.create(model="new-model-2")  # keep this comment\n');
  assert.equal(changed["config.yml"], "model: old-model-1\n");
  assert.equal(changed["src/ok.ts"], FILES["src/ok.ts"]);

  // open PR: skip
  const again = await run(gh);
  assert.match(again.fixes[0].skipped, /already open/);
  assert.equal(gh.pulls.length, 1);

  // a person closed it: never again, even after more pushes
  gh.pulls[0].state = "closed";
  gh.setFiles({ ...FILES, ".github/modelbom.yml": "fix_prs: true\n", "src/more.py": 'm = "old-model-1"\n' });
  const third = await run(gh);
  assert.match(third.fixes[0].skipped, /closed/);
  assert.equal(gh.pulls.length, 1);
  assert.ok(!gh.calls.some((c) => c.startsWith("PATCH") && c.includes("/pulls")));
});

test("fix_prs does nothing without contents write permission", async () => {
  const gh = new FakeGitHub({ files: { ...FILES, ".github/modelbom.yml": "fix_prs: true\n" }, permissions: { contents: "read" } });
  const out = await run(gh);
  assert.deepEqual(out.fixes, []);
  assert.match(gh.issues[0].body, /fix\\_prs is on, but the app has not been given write access/);
});

test("if GitHub refuses a draft PR, the branch we just made is removed", async () => {
  const gh = new FakeGitHub({ files: { ...FILES, ".github/modelbom.yml": "fix_prs: true\n" } });
  gh.rejectDraft = true;
  const out = await run(gh);
  assert.match(out.fixes[0].error, /422/);
  assert.equal(gh.refs.has("modelbom/replace-old-model-1"), false);
  assert.equal(gh.pulls.length, 0);
});

const sign = (body) => "sha256=" + createHmac("sha256", env.GITHUB_WEBHOOK_SECRET).update(body).digest("hex");
const hook = (body, headers) => new Request("https://watch.example/api/webhook", { method: "POST", body, headers });

test("webhook rejects missing and bad signatures with 401", async () => {
  const body = JSON.stringify({ action: "created", installation: { id: 1 } });
  const calls = [];
  const fetch = async (u) => { calls.push(u); return new Response("{}"); };
  assert.equal((await handleWebhook(hook(body, { "x-github-event": "installation" }), { env, fetch })).status, 401);
  assert.equal((await handleWebhook(hook(body, { "x-github-event": "installation", "x-hub-signature-256": sign(body + " ") }), { env, fetch })).status, 401);
  assert.equal(calls.length, 0);
});

test("signed push to the default branch starts one repo scan", async () => {
  const body = JSON.stringify({ ref: "refs/heads/main", installation: { id: 7 }, repository: { full_name: "acme/app", default_branch: "main" } });
  const calls = [];
  const fetch = async (u, init) => { calls.push([u, init.headers.Authorization]); return new Response("{}"); };
  const res = await handleWebhook(hook(body, { "x-github-event": "push", "x-hub-signature-256": sign(body) }), { env, fetch });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [["https://watch.example/api/cron?installation=7&repo=acme%2Fapp", "Bearer cron"]]);
});

test("events that need no scan", () => {
  const repository = { full_name: "acme/app", default_branch: "main" };
  assert.deepEqual(jobsForEvent("push", { ref: "refs/heads/feature", installation: { id: 1 }, repository }), []);
  assert.deepEqual(jobsForEvent("push", { ref: "refs/heads/main", deleted: true, installation: { id: 1 }, repository }), []);
  assert.deepEqual(jobsForEvent("installation", { action: "deleted", installation: { id: 1 } }), []);
  assert.deepEqual(jobsForEvent("installation_repositories", { action: "added", installation: { id: 1 }, repositories_added: [{ full_name: "a/b" }] }),
    [{ installation: 1, repo: "a/b" }]);
  assert.deepEqual(jobsForEvent("installation", { action: "created", installation: { id: 1 } }), [{ installation: 1 }]);
});

test("cron needs the bearer secret and fans out per installation", async () => {
  const gh = new FakeGitHub({ files: FILES });
  const req = (q = "", auth = "Bearer cron") => new Request("https://watch.example/api/cron" + q, { headers: auth ? { authorization: auth } : {} });
  assert.equal((await handleCron(req("", null), { env })).status, 401);
  assert.equal((await handleCron(req("", "Bearer nope"), { env })).status, 401);
  assert.equal(cronAuthorized("Bearer cron", ""), false);
  assert.equal((await handleCron(req("?installation=abc"), { env })).status, 400);
  assert.equal(parseJob(new URLSearchParams("installation=1&repo=../x")), null);

  const selfCalls = [];
  const fetch = async (u, init) => {
    if (u.startsWith("https://watch.example/")) { selfCalls.push(u); return new Response("{}"); }
    return gh.fetch(u, init);
  };
  const root = await handleCron(req(), { env, fetch });
  assert.equal(root.status, 200);
  assert.deepEqual(selfCalls, ["https://watch.example/api/cron?installation=1"], "suspended installation 2 is skipped");

  selfCalls.length = 0;
  await handleCron(req("?installation=1"), { env, fetch });
  assert.deepEqual(selfCalls, ["https://watch.example/api/cron?installation=1&repo=acme%2Fapp"], "archived repo is skipped");

  const one = await handleCron(req("?installation=1&repo=acme/app"), { env, fetch, calendar: CALENDAR, today: TODAY, log: quiet });
  assert.equal(one.status, 200);
  assert.equal((await one.json()).register, "created");
});
