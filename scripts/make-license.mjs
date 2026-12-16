// Makes license keys for the GitHub Action. Keep the private key out of this repo.
//
//   node scripts/make-license.mjs keygen ~/modelbom-license.pem
//     writes a new private key and prints the public key for LICENSE_PUBLIC_KEY in app/license.js
//
//   MODELBOM_LICENSE_KEY_FILE=~/modelbom-license.pem \
//     node scripts/make-license.mjs sign --org acme --plan yearly --expires 2028-01-31
//     prints a license key. MODELBOM_LICENSE_PRIVATE_KEY (the PEM text) works too.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function publicX(privateKey) {
  return createPublicKey(privateKey).export({ format: "jwk" }).x;
}

export function signLicense(payload, privateKey) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = sign(null, Buffer.from(body), privateKey).toString("base64url");
  return `${body}.${sig}`;
}

function readPrivateKey(env) {
  if (env.MODELBOM_LICENSE_PRIVATE_KEY) return createPrivateKey(env.MODELBOM_LICENSE_PRIVATE_KEY.replace(/\\n/g, "\n"));
  if (env.MODELBOM_LICENSE_KEY_FILE) return createPrivateKey(readFileSync(env.MODELBOM_LICENSE_KEY_FILE, "utf8"));
  throw new Error("set MODELBOM_LICENSE_KEY_FILE or MODELBOM_LICENSE_PRIVATE_KEY");
}

function args(list) {
  const out = {};
  for (let i = 0; i < list.length; i += 2) {
    if (!list[i].startsWith("--")) throw new Error(`unexpected argument ${list[i]}`);
    out[list[i].slice(2)] = list[i + 1];
  }
  return out;
}

function main(argv, env) {
  const [cmd, ...rest] = argv;
  if (cmd === "keygen") {
    const file = rest[0];
    if (!file) throw new Error("usage: keygen <private key file>");
    const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
    if (resolve(file).startsWith(repoRoot + "/")) throw new Error("put the private key outside the repo");
    if (existsSync(file)) throw new Error(`${file} already exists`);
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    console.log(`Private key written to ${file}. Back it up and never commit it.`);
    console.log(`Public key for LICENSE_PUBLIC_KEY in app/license.js: ${publicX(privateKey)}`);
    return;
  }
  if (cmd === "sign") {
    const a = args(rest);
    if (!a.org || !a.plan || !/^\d{4}-\d{2}-\d{2}$/.test(a.expires || "")) {
      throw new Error("usage: sign --org <github org or user> --plan <plan> --expires YYYY-MM-DD");
    }
    console.log(signLicense({ org: a.org, plan: a.plan, expires: a.expires }, readPrivateKey(env)));
    return;
  }
  throw new Error("usage: make-license.mjs keygen <file> | sign --org ... --plan ... --expires YYYY-MM-DD");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
