import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { verifyLicense, registerAllowed, inBeta, BETA_ENDS, PRICING_URL, LICENSE_PUBLIC_KEY } from "../../app/license.js";
import { signLicense, publicX } from "../../scripts/make-license.mjs";

// throwaway keys, made fresh for each run
const { privateKey } = generateKeyPairSync("ed25519");
const publicKey = publicX(privateKey);
const other = generateKeyPairSync("ed25519").privateKey;
const key = signLicense({ org: "acme", plan: "yearly", expires: "2028-01-31" }, privateKey);
const AFTER = "2027-02-01";

test("a good key verifies", () => {
  const r = verifyLicense(key, { org: "acme", today: AFTER, publicKey });
  assert.equal(r.ok, true);
  assert.deepEqual(r.payload, { org: "acme", plan: "yearly", expires: "2028-01-31" });
  // org names on GitHub aren't case sensitive
  assert.equal(verifyLicense(key, { org: "ACME", today: AFTER, publicKey }).ok, true);
});

test("a key signed with another private key is rejected", () => {
  const forged = signLicense({ org: "acme", plan: "yearly", expires: "2028-01-31" }, other);
  assert.match(verifyLicense(forged, { org: "acme", today: AFTER, publicKey }).reason, /signature/);
});

test("an edited payload is rejected", () => {
  const [, sig] = key.split(".");
  const body = Buffer.from(JSON.stringify({ org: "acme", plan: "yearly", expires: "2099-01-01" })).toString("base64url");
  assert.equal(verifyLicense(`${body}.${sig}`, { org: "acme", today: AFTER, publicKey }).ok, false);
  for (const bad of ["", "nonsense", "a.b.c", key + "x"]) {
    assert.equal(verifyLicense(bad, { org: "acme", today: AFTER, publicKey }).ok, false, bad);
  }
});

test("an expired key is rejected, and the last day still counts", () => {
  assert.equal(verifyLicense(key, { org: "acme", today: "2028-01-31", publicKey }).ok, true);
  assert.match(verifyLicense(key, { org: "acme", today: "2028-02-01", publicKey }).reason, /expired on 2028-01-31/);
});

test("a key for another org is rejected", () => {
  assert.match(verifyLicense(key, { org: "other", today: AFTER, publicKey }).reason, /for acme, not other/);
});

test("without a public key in the code no key verifies", () => {
  assert.equal(verifyLicense(key, { org: "acme", today: AFTER, publicKey: "" }).ok, false);
  assert.equal(typeof LICENSE_PUBLIC_KEY, "string");
});

test("the beta runs through its last day", () => {
  assert.equal(BETA_ENDS, "2027-01-31");
  assert.equal(inBeta("2026-12-15"), true);
  assert.equal(inBeta("2027-01-31"), true);
  assert.equal(inBeta("2027-02-01"), false);
});

test("public repos never need a key, private repos need one after the beta", () => {
  assert.equal(registerAllowed({ isPrivate: false, org: "acme", today: AFTER, publicKey }).ok, true);
  assert.equal(registerAllowed({ isPrivate: true, org: "acme", today: BETA_ENDS, publicKey }).ok, true);

  const none = registerAllowed({ isPrivate: true, org: "acme", today: AFTER, publicKey });
  assert.equal(none.ok, false);
  assert.ok(none.message.includes(PRICING_URL));
  assert.ok(!none.message.includes("\n"));

  assert.equal(registerAllowed({ isPrivate: true, org: "acme", key, today: AFTER, publicKey }).ok, true);
  const wrong = registerAllowed({ isPrivate: true, org: "other", key, today: AFTER, publicKey });
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /not valid/);
});

test("a bad key during the beta still works but says so", () => {
  const r = registerAllowed({ isPrivate: true, org: "other", key, today: "2026-12-15", publicKey });
  assert.equal(r.ok, true);
  assert.match(r.note, /not valid/);
});
