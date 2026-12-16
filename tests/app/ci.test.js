import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { FakeGitHub, CALENDAR, TODAY } from "./fake-github.js";
import { runCi } from "../../app/ci.js";
import { runRepoJob } from "../../app/run.js";
import { parseState } from "../../app/register.js";
import { signLicense, publicX } from "../../scripts/make-license.mjs";

const FILES = {
  ".github/modelbom.yml": "days: 200\nignore:\n  - docs/\n",
  "src/chat.py": 'resp = client.create(model="old-model-1")\n',
  "config.yml": "model: soon-model-1\n",
  "src/ok.ts": 'const m = "new-model-2";\n',
  "docs/example.py": 'M = "chain-model-1"\n',
};

function workspace(files) {
  const dir = mkdtempSync(join(tmpdir(), "modelbom-ci-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

// Lets the fake answer, and remembers every host that was contacted.
function actionGitHub(opts) {
  const gh = new FakeGitHub(opts);
  gh.issueAuthor = "github-actions[bot]";
  gh.hosts = new Set();
  const inner = gh.fetch;
  gh.fetch = async (url, init) => { gh.hosts.add(new URL(url).host); return inner(url, init); };
  return gh;
}

const envFor = (dir, extra = {}) => ({
  GITHUB_REPOSITORY: "acme/app", GITHUB_WORKSPACE: dir, GITHUB_REF: "refs/heads/main",
  GITHUB_API_URL: "https://api.github.com", MB_TOKEN: "ghs_workflow", MB_PATH: ".", MB_DAYS: "90", ...extra,
});

async function ci(gh, dir, { today = TODAY, env = {}, publicKey } = {}) {
  const lines = [];
  const out = await runCi({ env: envFor(dir, env), fetch: gh.fetch, today, log: (l) => lines.push(l), publicKey });
  return { out, lines };
}

const visible = (body) => body.replace(/<!-- modelbom:state [^>]* -->/, "");

test("the Action writes the same issue the app writes for the same repo", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { GITHUB_APP_ID: "1", GITHUB_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }) };
  const appGh = new FakeGitHub({ files: FILES });
  await runRepoJob(env, 1, appGh.full, { fetch: appGh.fetch, calendar: CALENDAR, today: TODAY, log: () => {}, sleep: async () => {} });

  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES });
    const { out } = await ci(gh, dir);
    assert.equal(out.register, "created");
    assert.equal(gh.issues.length, 1);
    assert.equal(gh.issues[0].title, appGh.issues[0].title);
    assert.equal(visible(gh.issues[0].body), visible(appGh.issues[0].body));
    const a = parseState(appGh.issues[0].body);
    const b = parseState(gh.issues[0].body);
    assert.deepEqual(b.models, a.models);
    assert.deepEqual(b.log, a.log);
    // config file respected: days from the file, docs/ ignored
    assert.match(gh.issues[0].body, /within 200 days/);
    assert.ok(!gh.issues[0].body.includes("chain-model-1"));
    // nothing but the repo's own API and the public calendar
    assert.deepEqual([...gh.hosts].sort(), ["api.github.com", "modelbom.vercel.app"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("later runs edit only on change and comment only when something newly needs attention", async () => {
  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES });
    await ci(gh, dir);
    const again = await ci(gh, dir, { today: "2026-12-16" });
    assert.equal(again.out.register, "unchanged");
    assert.equal(gh.issues[0].edits, undefined);

    writeFileSync(join(dir, "src/new.py"), 'M = "chain-model-1"\n');
    const changed = await ci(gh, dir, { today: "2026-12-17" });
    assert.equal(changed.out.register, "updated");
    assert.equal(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /chain-model-1/);
    assert.match(gh.issues[0].body, /2026-12-17: `chain-model-1` found \(retired\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an issue opened earlier by the app is reused, a planted one is not", async () => {
  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES });
    gh.issues.push({ number: 1, title: "fake", body: "<!-- modelbom:register -->", state: "open", user: { login: "someone" } });
    gh.issues.push({ number: 2, title: "old", body: "<!-- modelbom:register -->", state: "open", user: { login: "modelbom-watch[bot]" } });
    const { out } = await ci(gh, dir);
    assert.equal(out.issue, 2);
    assert.equal(gh.issues[0].body, "<!-- modelbom:register -->");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the default branch updates the register", async () => {
  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES });
    const { out, lines } = await ci(gh, dir, { env: { GITHUB_REF: "refs/pull/3/merge" } });
    assert.equal(out.register, "skipped");
    assert.equal(gh.issues.length, 0);
    assert.match(lines[0], /only updated on the default branch \(main\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private repo after the beta: no key means no issue and one line saying why", async () => {
  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES, isPrivate: true });
    const { out, lines } = await ci(gh, dir, { today: "2027-02-01" });
    assert.equal(out.register, "skipped");
    assert.equal(gh.issues.length, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /private repo.*https:\/\/modelbom\.vercel\.app\/pricing/);
    assert.ok(!gh.calls.some((c) => c.startsWith("POST")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private repo after the beta with a valid key gets the issue", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = signLicense({ org: "acme", plan: "yearly", expires: "2028-01-31" }, privateKey);
  const dir = workspace(FILES);
  try {
    const gh = actionGitHub({ files: FILES, isPrivate: true });
    const { out } = await ci(gh, dir, { today: "2027-02-01", env: { MB_LICENSE_KEY: key }, publicKey: publicX(privateKey) });
    assert.equal(out.register, "created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private repo during the beta works without a key, public repo after it too", async () => {
  const dir = workspace(FILES);
  try {
    const priv = actionGitHub({ files: FILES, isPrivate: true });
    assert.equal((await ci(priv, dir)).out.register, "created");
    const pub = actionGitHub({ files: FILES });
    assert.equal((await ci(pub, dir, { today: "2027-06-01" })).out.register, "created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("visibility falls back to the event file when the API can't be read", async () => {
  const dir = workspace({ ...FILES, "event.json": JSON.stringify({ repository: { private: true, default_branch: "main", has_issues: true } }) });
  try {
    const gh = actionGitHub({ files: FILES });
    const inner = gh.fetch;
    gh.fetch = async (url, init) => (new URL(url).pathname === "/repos/acme/app" ? Response.json({ message: "nope" }, { status: 404 }) : inner(url, init));
    const { out } = await ci(gh, dir, { today: "2027-02-01", env: { GITHUB_EVENT_PATH: join(dir, "event.json") } });
    assert.equal(out.register, "skipped");
    assert.equal(out.license, "no license key was given");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
