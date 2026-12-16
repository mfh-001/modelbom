// A small in-memory stand-in for the parts of the GitHub API the app uses.
import { createHash } from "node:crypto";

export const TODAY = "2026-12-15";

const entry = (model_id, platform, status, shutdown_date, kind, replacement, provider = "OpenAI") => ({
  id: `${platform}/${model_id}`, provider, platform, model_id, model_version: null, status, shutdown_date,
  shutdown_date_kind: kind, notice_date: null, replacement, after_shutdown: null, scope: null, notes: [],
  source: { url: `https://example.com/${platform.replace(/ /g, "-")}`, row: "" },
});

export const CALENDAR = {
  generated_at: "2026-12-15T09:00:00Z",
  entries: [
    entry("old-model-1", "OpenAI API", "retired", "2026-01-10", "exact", "new-model-2"),
    entry("new-model-2", "OpenAI API", "active", null, "none", null),
    entry("soon-model-1", "Claude API", "deprecated", "2027-03-01", "exact", "soon-model-2", "Anthropic"),
    entry("soon-model-2", "Claude API", "active", null, "none", null, "Anthropic"),
    entry("multi-model-1", "OpenAI API", "retired", "2026-02-01", "exact", "new-model-2"),
    entry("multi-model-1", "Microsoft Foundry", "retired", "2026-02-01", "exact", "other-model-3", "Microsoft"),
    entry("split-model-1", "OpenAI API", "retired", "2026-02-01", "exact", "new-model-2"),
    entry("split-model-1", "Amazon Bedrock", "retired", "2026-02-01", "exact", "other-model-3", "Amazon"),
    entry("chain-model-1", "OpenAI API", "retired", "2025-01-01", "exact", "old-model-1"),
    entry("later-model-1", "OpenAI API", "deprecated", "2028-06-01", "exact", "new-model-2"),
    entry("vague-model-1", "OpenAI API", "retired", "2026-01-01", "exact", "see the migration guide"),
  ],
};

const sha = (s) => createHash("sha1").update(s).digest("hex");

export class FakeGitHub {
  constructor({ files = {}, isPrivate = false, permissions = { contents: "write", issues: "write" } } = {}) {
    this.owner = "acme";
    this.name = "app";
    this.full = "acme/app";
    this.defaultBranch = "main";
    this.isPrivate = isPrivate;
    this.permissions = permissions;
    this.hasIssues = true;
    this.issueAuthor = "modelbom-watch[bot]"; // github-actions[bot] when the Action opens it
    this.blobs = new Map();
    this.commits = new Map();
    this.refs = new Map();
    this.issues = [];
    this.comments = [];
    this.pulls = [];
    this.calls = [];
    this.setFiles(files);
  }

  putBlob(text) {
    const s = sha("blob " + text);
    this.blobs.set(s, text);
    return s;
  }

  setFiles(files) {
    const entries = Object.entries(files).map(([path, text]) => ({ path, mode: "100644", type: "blob", sha: this.putBlob(text), size: Buffer.byteLength(text) }));
    const treeSha = sha(JSON.stringify(entries));
    const commitSha = sha("commit " + treeSha + Math.random());
    this.commits.set(commitSha, { tree: treeSha, entries });
    this.refs.set(this.defaultBranch, commitSha);
  }

  filesAt(branch) {
    const c = this.commits.get(this.refs.get(branch));
    return Object.fromEntries(c.entries.map((e) => [e.path, this.blobs.get(e.sha)]));
  }

  fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push(`${method} ${u.pathname}${u.search}`);
    const p = u.pathname;
    const repo = `/repos/${this.full}`;
    const ok = (data, status = 200) => Response.json(data, { status });
    const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });

    if (u.hostname === "modelbom.vercel.app") return ok(CALENDAR);
    if (method === "GET" && p === "/app") return ok({ slug: "modelbom-watch" });
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) return ok({ token: "ghs_test" }, 201);
    if (method === "GET" && /^\/app\/installations\/\d+$/.test(p)) return ok({ id: 1, permissions: this.permissions, suspended_at: null });
    if (method === "GET" && p === "/app/installations") return ok([{ id: 1 }, { id: 2, suspended_at: "2026-01-01" }]);
    if (method === "GET" && p === "/installation/repositories") return ok({ repositories: [{ full_name: this.full }, { full_name: "acme/old", archived: true }] });
    if (method === "GET" && p === repo) return ok({ default_branch: this.defaultBranch, private: this.isPrivate, archived: false, has_issues: this.hasIssues });

    let m;
    if ((m = p.match(new RegExp(`^${repo}/git/ref/heads/(.+)$`))) && method === "GET") {
      const s = this.refs.get(decodeURIComponent(m[1]));
      return s ? ok({ object: { sha: s } }) : notFound();
    }
    if ((m = p.match(new RegExp(`^${repo}/git/refs/heads/(.+)$`)))) {
      const b = decodeURIComponent(m[1]);
      if (method === "PATCH") { this.refs.set(b, body.sha); return ok({}); }
      if (method === "DELETE") { this.refs.delete(b); return new Response(null, { status: 204 }); }
    }
    if (p === `${repo}/git/refs` && method === "POST") {
      const b = body.ref.replace("refs/heads/", "");
      if (this.refs.has(b)) return ok({ message: "exists" }, 422);
      this.refs.set(b, body.sha);
      return ok({}, 201);
    }
    if ((m = p.match(new RegExp(`^${repo}/git/trees/([0-9a-f]+)$`))) && method === "GET") {
      const c = this.commits.get(m[1]);
      return c ? ok({ sha: c.tree, truncated: false, tree: c.entries }) : notFound();
    }
    if ((m = p.match(new RegExp(`^${repo}/git/blobs/([0-9a-f]+)$`))) && method === "GET") {
      const t = this.blobs.get(m[1]);
      return t === undefined ? notFound() : new Response(t);
    }
    if (p === `${repo}/git/blobs` && method === "POST") return ok({ sha: this.putBlob(Buffer.from(body.content, "base64").toString("utf8")) }, 201);
    if (p === `${repo}/git/trees` && method === "POST") {
      const base = [...this.commits.values()].find((c) => c.tree === body.base_tree);
      const entries = base.entries.map((e) => {
        const n = body.tree.find((x) => x.path === e.path);
        return n ? { ...e, sha: n.sha, size: Buffer.byteLength(this.blobs.get(n.sha)) } : e;
      });
      const treeSha = sha(JSON.stringify(entries));
      this.pendingTree = { tree: treeSha, entries };
      return ok({ sha: treeSha }, 201);
    }
    if (p === `${repo}/git/commits` && method === "POST") {
      const s = sha("commit " + body.tree + body.parents.join());
      this.commits.set(s, this.pendingTree);
      return ok({ sha: s }, 201);
    }
    if (p === `${repo}/issues` && method === "GET") {
      return ok(this.issues.filter((i) => u.searchParams.get("creator") === i.user.login));
    }
    if (p === `${repo}/issues` && method === "POST") {
      const issue = { number: this.issues.length + 1, title: body.title, body: body.body, state: "open", user: { login: this.issueAuthor } };
      this.issues.push(issue);
      return ok(issue, 201);
    }
    if ((m = p.match(new RegExp(`^${repo}/issues/(\\d+)$`))) && method === "PATCH") {
      const issue = this.issues.find((i) => i.number === Number(m[1]));
      Object.assign(issue, body);
      issue.edits = (issue.edits || 0) + 1;
      return ok(issue);
    }
    if ((m = p.match(new RegExp(`^${repo}/issues/(\\d+)/comments$`))) && method === "POST") {
      this.comments.push({ issue: Number(m[1]), body: body.body });
      return ok({}, 201);
    }
    if (p === `${repo}/pulls` && method === "GET") {
      const head = u.searchParams.get("head");
      return ok(this.pulls.filter((pr) => `${this.owner}:${pr.head}` === head));
    }
    if (p === `${repo}/pulls` && method === "POST") {
      if (this.rejectDraft) return ok({ message: "Draft pull requests are not supported in this repository." }, 422);
      const pr = { number: 100 + this.pulls.length, state: "open", ...body };
      this.pulls.push(pr);
      return ok(pr, 201);
    }
    return ok({ message: `fake has no route for ${method} ${p}` }, 418);
  };
}
