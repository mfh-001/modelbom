import { createHmac, createSign, timingSafeEqual } from "node:crypto";

export const API = "https://api.github.com";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// GitHub wants iat a little in the past (clock drift) and exp at most 10 minutes ahead.
export function createAppJwt(appId, privateKey, now = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(normalizeKey(privateKey)))}`;
}

// Vercel env vars often end up with literal "\n" instead of newlines.
export function normalizeKey(key) {
  return String(key || "").includes("\\n") ? key.replace(/\\n/g, "\n") : key;
}

export function verifySignature(secret, rawBody, header) {
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const got = Buffer.from(header.slice(7), "hex");
  const want = createHmac("sha256", secret).update(rawBody).digest();
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

export class GitHubError extends Error {
  constructor(status, method, path, message) {
    super(`GitHub ${method} ${path} returned ${status}${message ? ": " + message : ""}`);
    this.status = status;
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

export class GitHub {
  // auth is "Bearer <jwt>" or "token <installation token>"
  // api is GITHUB_API_URL when running in Actions, which differs on GitHub Enterprise Server
  constructor({ auth, fetch = globalThis.fetch, sleep = sleepMs, maxWaitMs = 60_000, now = Date.now, api = API, userAgent = "modelbom-watch" }) {
    this.auth = auth;
    this.api = api.replace(/\/+$/, "");
    this.userAgent = userAgent;
    this.fetch = fetch;
    this.sleep = sleep;
    this.maxWaitMs = maxWaitMs;
    this.now = now;
  }

  async raw(method, path, { body, accept = "application/vnd.github+json" } = {}) {
    const url = path.startsWith("https://") ? path : this.api + path;
    if (!url.startsWith(this.api + "/")) throw new Error(`refusing to send credentials outside ${this.api.replace(/^https:\/\//, "")}`);
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(url, {
        method,
        headers: {
          Accept: accept,
          Authorization: this.auth,
          "User-Agent": this.userAgent,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const wait = await this.waitFor(res, attempt);
      if (wait === null) return res;
      await this.sleep(wait);
    }
  }

  // How long to wait before retrying, or null to return the response as is.
  async waitFor(res, attempt) {
    if (attempt >= 4) return null;
    const h = (k) => res.headers.get(k);
    let wait = null;
    if (res.status === 403 || res.status === 429) {
      if (h("retry-after")) wait = Number(h("retry-after")) * 1000;
      else if (h("x-ratelimit-remaining") === "0" && h("x-ratelimit-reset")) wait = Number(h("x-ratelimit-reset")) * 1000 - this.now() + 1000;
      else if (res.status === 429) wait = 60_000;
      else {
        // secondary rate limits come back as a plain 403 with this in the message
        const text = await res.clone().text().catch(() => "");
        if (/secondary rate limit/i.test(text)) wait = 60_000;
      }
    } else if (res.status >= 500) {
      wait = 1000 * 2 ** attempt;
    }
    if (wait === null) return null;
    wait = Math.max(wait, 0);
    if (wait > this.maxWaitMs) throw new GitHubError(res.status, "", "", `rate limited for ${Math.round(wait / 1000)}s, giving up`);
    return wait;
  }

  async request(method, path, body) {
    const res = await this.raw(method, path, { body });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new GitHubError(res.status, method, path.replace(this.api, ""), data?.message);
    return data;
  }

  get(path) { return this.request("GET", path); }
  post(path, body) { return this.request("POST", path, body); }
  patch(path, body) { return this.request("PATCH", path, body); }

  // Follows Link: rel="next". key picks the array out of wrapped responses like /installation/repositories.
  async paginate(path, key = null, limit = 5000) {
    const out = [];
    let next = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    while (next && out.length < limit) {
      const res = await this.raw("GET", next);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new GitHubError(res.status, "GET", path, data?.message);
      out.push(...(key ? data[key] : data));
      next = nextLink(res.headers.get("link"));
    }
    return out;
  }

  // Returns file bytes, or null if the file doesn't exist.
  async blob(owner, repo, sha) {
    const res = await this.raw("GET", `/repos/${owner}/${repo}/git/blobs/${sha}`, { accept: "application/vnd.github.raw" });
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(res.status, "GET", `/repos/${owner}/${repo}/git/blobs/${sha}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

export function nextLink(link) {
  if (!link) return null;
  const m = link.split(",").map((s) => s.match(/<([^>]+)>;\s*rel="next"/)).find(Boolean);
  return m ? m[1] : null;
}

export function appClient(env, opts = {}) {
  return new GitHub({ auth: "Bearer " + createAppJwt(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY), ...opts });
}

export async function installationClient(app, installationId, opts = {}) {
  const { token } = await app.post(`/app/installations/${installationId}/access_tokens`, {});
  return new GitHub({ auth: "token " + token, ...opts });
}
