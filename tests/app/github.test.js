import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, createVerify } from "node:crypto";
import { verifySignature, createAppJwt, GitHub, nextLink } from "../../app/github.js";

const secret = "webhook-secret";
const body = Buffer.from('{"action":"created"}');
const sign = (s, b) => "sha256=" + createHmac("sha256", s).update(b).digest("hex");

test("signature: good one passes", () => {
  assert.equal(verifySignature(secret, body, sign(secret, body)), true);
});

test("signature: wrong secret, changed body, missing or malformed header all fail", () => {
  assert.equal(verifySignature(secret, body, sign("other", body)), false);
  assert.equal(verifySignature(secret, Buffer.from('{"action":"deleted"}'), sign(secret, body)), false);
  assert.equal(verifySignature(secret, body, null), false);
  assert.equal(verifySignature(secret, body, ""), false);
  assert.equal(verifySignature(secret, body, "sha1=abc"), false);
  assert.equal(verifySignature(secret, body, "sha256=abc"), false);
  assert.equal(verifySignature(secret, body, "sha256=" + "zz".repeat(32)), false);
  assert.equal(verifySignature("", body, sign("", body)), false);
});

test("app JWT has the right shape and verifies with the public key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  const now = 1_800_000_000;
  const jwt = createAppJwt(12345, pem, now);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const dec = (s) => JSON.parse(Buffer.from(s, "base64url").toString());
  assert.deepEqual(dec(parts[0]), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(dec(parts[1]), { iat: now - 60, exp: now + 540, iss: "12345" });
  assert.ok(dec(parts[1]).exp - dec(parts[1]).iat <= 600);
  const v = createVerify("RSA-SHA256");
  v.update(`${parts[0]}.${parts[1]}`);
  assert.ok(v.verify(publicKey, Buffer.from(parts[2], "base64url")));

  // the same key pasted into an env var with literal \n still works
  const flat = pem.replace(/\n/g, "\\n");
  assert.equal(createAppJwt(12345, flat, now), jwt);
});

function scripted(responses) {
  const seen = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization });
      return responses.shift();
    },
  };
}

test("waits for retry-after on 429, then succeeds", async () => {
  const f = scripted([new Response("{}", { status: 429, headers: { "retry-after": "3" } }), Response.json({ ok: 1 })]);
  const waits = [];
  const gh = new GitHub({ auth: "token x", fetch: f.fetch, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(await gh.get("/x"), { ok: 1 });
  assert.deepEqual(waits, [3000]);
});

test("waits until x-ratelimit-reset when the hourly limit is used up", async () => {
  const now = 1_000_000_000_000;
  const reset = String(now / 1000 + 20);
  const f = scripted([new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }), Response.json([])]);
  const waits = [];
  const gh = new GitHub({ auth: "token x", fetch: f.fetch, sleep: async (ms) => waits.push(ms), now: () => now });
  await gh.get("/x");
  assert.deepEqual(waits, [21_000]);
});

test("gives up instead of waiting longer than allowed", async () => {
  const f = scripted([new Response("{}", { status: 429, headers: { "retry-after": "3600" } })]);
  const gh = new GitHub({ auth: "token x", fetch: f.fetch, sleep: async () => {} });
  await assert.rejects(gh.get("/x"), /rate limited/);
});

test("retries server errors with backoff, returns client errors as they are", async () => {
  const f = scripted([new Response("", { status: 502 }), new Response("", { status: 502 }), Response.json({ ok: 1 })]);
  const waits = [];
  const gh = new GitHub({ auth: "token x", fetch: f.fetch, sleep: async (ms) => waits.push(ms) });
  await gh.get("/x");
  assert.deepEqual(waits, [1000, 2000]);

  const g = new GitHub({ auth: "token x", fetch: scripted([Response.json({ message: "Not Found" }, { status: 404 })]).fetch });
  await assert.rejects(g.get("/x"), (e) => e.status === 404);
});

test("paginates through Link headers and never sends the token elsewhere", async () => {
  const f = scripted([
    Response.json([1, 2], { headers: { link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"' } }),
    Response.json([3]),
  ]);
  const gh = new GitHub({ auth: "token x", fetch: f.fetch });
  assert.deepEqual(await gh.paginate("/x"), [1, 2, 3]);
  assert.equal(f.seen[0].url, "https://api.github.com/x?per_page=100");

  const evil = scripted([Response.json([1], { headers: { link: '<https://evil.example/x>; rel="next"' } })]);
  const gh2 = new GitHub({ auth: "token x", fetch: evil.fetch });
  await assert.rejects(gh2.paginate("/x"), /outside api.github.com/);
  assert.equal(evil.seen.length, 1);
  assert.equal(nextLink(null), null);
});
