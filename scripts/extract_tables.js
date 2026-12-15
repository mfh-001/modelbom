// Run in the browser console on a provider's deprecation page.
// Prints all tables as TSV plus a sha256 of that text.
// Format: "#<n>\t<heading>" then "<n>\t<cell>\t<cell>...". ^k^ = rowspan k, [^n] = footnote.
// Save the output as data/sources/<provider>.tsv as-is and put the hash in sources.json.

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
      if (x.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) h = x.innerText.replace(/\s+/g, " ").trim();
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
