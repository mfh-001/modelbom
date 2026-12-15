import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig, makeIgnore, DEFAULTS } from "../../app/config.js";

test("no file or an empty file gives the defaults", () => {
  assert.deepEqual(parseConfig(null), { config: { fix_prs: false, ignore: [], days: 180 }, warnings: [] });
  assert.deepEqual(parseConfig("").config, { ...DEFAULTS, ignore: [] });
  assert.deepEqual(parseConfig("# only a comment\n\n").warnings, []);
});

test("reads all three keys, with comments and both list styles", () => {
  const text = [
    "# ModelBOM settings",
    "fix_prs: true   # open draft PRs",
    "days: 90",
    "ignore:",
    '  - "tests/**"',
    "  - docs/  # whole folder",
    "  - '*.ipynb'",
  ].join("\r\n");
  assert.deepEqual(parseConfig(text), { config: { fix_prs: true, days: 90, ignore: ["tests/**", "docs/", "*.ipynb"] }, warnings: [] });
  assert.deepEqual(parseConfig('ignore: [a/**, "b/*.py"]').config.ignore, ["a/**", "b/*.py"]);
  assert.deepEqual(parseConfig("ignore:\n- x/\n- y/").config.ignore, ["x/", "y/"]);
  assert.equal(parseConfig('fix_prs: "false"').config.fix_prs, false);
});

test("bad values fall back to defaults with a warning", () => {
  const { config, warnings } = parseConfig("fix_prs: yes\ndays: -5\ncolour: blue\nthis is not yaml\n  - stray item");
  assert.deepEqual(config, { fix_prs: false, ignore: [], days: 180 });
  assert.equal(warnings.length, 5);
  assert.match(warnings[0], /fix_prs/);
  assert.match(warnings[1], /days/);
  assert.match(warnings[2], /unknown key "colour"/);
  for (const bad of ["days: 0", "days: 731", "days: 1e3", "days: 12.5", "days: abc", "days:"]) {
    assert.equal(parseConfig(bad).config.days, 180, bad);
  }
  assert.equal(parseConfig("days: 730").config.days, 730);
});

test("oversized files and huge ignore lists are capped", () => {
  assert.deepEqual(parseConfig("fix_prs: true\n" + "#".repeat(20_000)).config.fix_prs, false);
  const many = "ignore:\n" + Array.from({ length: 150 }, (_, i) => `  - d${i}/`).join("\n");
  const r = parseConfig(many);
  assert.equal(r.config.ignore.length, 100);
  assert.ok(r.warnings.length > 0);
});

test("a # inside quotes is not a comment", () => {
  assert.deepEqual(parseConfig('ignore:\n  - "docs/#drafts/**"').config.ignore, ["docs/#drafts/**"]);
});

test("ignore globs", () => {
  const ig = makeIgnore(["tests/**", "docs/", "*.ipynb", "src/*/fixtures/*.json", "./scripts/x?.py"]);
  assert.ok(ig("tests/a.py") && ig("tests/deep/b.py"));
  assert.ok(ig("docs/x.yml") && ig("docs/a/b/c.md"));
  assert.ok(ig("notebooks/demo.ipynb") && ig("demo.ipynb"));
  assert.ok(ig("src/api/fixtures/x.json"));
  assert.ok(!ig("src/api/deep/fixtures/x.json"));
  assert.ok(ig("scripts/x1.py") && !ig("scripts/x10.py"));
  assert.ok(!ig("src/tests/a.py") && !ig("mydocs/x.yml") && !ig("src/app.py"));
  // regex characters in patterns are taken literally
  assert.ok(makeIgnore(["a+b/(c)/"])("a+b/(c)/d.py"));
  assert.ok(!makeIgnore(["a.b"])("axb"));
});
