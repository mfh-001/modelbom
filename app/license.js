// License keys for the GitHub Action's register on private repos.
// A key is "<payload>.<signature>", both base64url. The payload is JSON:
// {"org": "acme", "plan": "yearly", "expires": "2028-01-31"}. The signature is Ed25519
// over the payload text as written in the key. Checked offline, nothing is sent anywhere.
import { createPublicKey, verify } from "node:crypto";

// Public half of the signing key, as the base64url "x" printed by
// `node scripts/make-license.mjs keygen <file>`. Placeholder until the real key is set:
// while it's empty no key verifies.
export const LICENSE_PUBLIC_KEY = "";

export const BETA_ENDS = "2027-01-31"; // last day of the free beta, inclusive
export const PRICING_URL = "https://modelbom.vercel.app/pricing";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function inBeta(today) {
  return today <= BETA_ENDS;
}

export function publicKeyFromX(x) {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
}

// Returns { ok: true, payload } or { ok: false, reason }.
export function verifyLicense(key, { org, today, publicKey = LICENSE_PUBLIC_KEY }) {
  if (!publicKey) return { ok: false, reason: "this copy of the action has no license public key" };
  const parts = String(key || "").trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "the key is not in the right format" };
  let good = false;
  try {
    const pub = typeof publicKey === "string" ? publicKeyFromX(publicKey) : publicKey;
    good = verify(null, Buffer.from(parts[0]), pub, Buffer.from(parts[1], "base64url"));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "the signature does not match" };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "the key is not in the right format" };
  }
  if (typeof payload?.org !== "string" || typeof payload.expires !== "string" || !DATE_RE.test(payload.expires)) {
    return { ok: false, reason: "the key is not in the right format" };
  }
  if (payload.org.toLowerCase() !== String(org).toLowerCase()) return { ok: false, reason: `the key is for ${payload.org}, not ${org}` };
  if (payload.expires < today) return { ok: false, reason: `the key expired on ${payload.expires}` };
  return { ok: true, payload };
}

// Decides whether the Action may update the register issue.
// Public repos are always free. Private repos are free until BETA_ENDS, then need a key.
export function registerAllowed({ isPrivate, org, key, today, publicKey = LICENSE_PUBLIC_KEY }) {
  if (!isPrivate) return { ok: true, why: "public repo" };
  const check = key ? verifyLicense(key, { org, today, publicKey }) : null;
  if (check?.ok) return { ok: true, why: "license key" };
  if (inBeta(today)) {
    const note = check ? `ModelBOM: the license key is not valid (${check.reason}). It is not needed until the free beta ends on ${BETA_ENDS}.` : null;
    return { ok: true, why: "free beta", note };
  }
  const why = check ? `the license key is not valid (${check.reason})` : "no license key was given";
  return {
    ok: false,
    why,
    message: `ModelBOM: register issue not updated because this is a private repo and ${why}. The free beta ended on ${BETA_ENDS}. Get a key at ${PRICING_URL} and pass it as license-key.`,
  };
}
