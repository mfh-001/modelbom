// Paste into the browser console on a provider's deprecation page (or run it
// through a browser automation tool). It prints every table as tab-separated
// rows plus a sha256 of that text.
//
// Layout of the output:
//   #<table number><TAB><nearest heading above the table>
//   <table number><TAB><cell><TAB><cell>...
// A cell that spans k rows starts with ^k^. Footnote superscripts become [^n].
//
// Save the "rows" text as data/sources/<provider>.tsv with no edits, and put
// the sha256 in data/sources/sources.json. `python -m modelbom.build` refuses
// to run if the file and the recorded hash don't match.

(async () => {
  const root = document.querySelector("main") || document.body;
  root.querySelectorAll("table sup").forEach((s) => {
    s.textContent = "[^" + s.textContent.trim() + "]";
  });
  const headings = [...root.querySelectorAll("h1, h2, h3, h4")];
  const tables = [...root.querySelectorAll("table")];
  const headingFor = (t) => {
    let h = "";
    for (const x of headings) {
      if (x.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) h = x.innerText.trim();
    }
    return h;
  };
  const cellText = (c) =>
    (c.rowSpan > 1 ? "^" + c.rowSpan + "^" : "") + c.innerText.trim().replace(/\s+/g, " ");
  const rows = tables
    .map((t, i) =>
      "#" + i + "\t" + headingFor(t) + "\n" +
      [...t.querySelectorAll("tr")]
        .map((r) => i + "\t" + [...r.children].map(cellText).join("\t"))
        .join("\n")
    )
    .join("\n");
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rows));
  const sha256 = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  console.log(sha256);
  console.log(rows);
  return { url: location.href, sha256, rows };
})();
