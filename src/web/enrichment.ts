import { page } from "./layout.js";

/**
 * /admin/enrichment: what the metadata collectors found (src/enrichment.ts), and the empty fields it can
 * fill, by kind. Each kind is previewed as a fill job for the books left ticked; editors go straight to
 * data.db, since Calibre has no role for them.
 */
export const ENRICHMENT_HTML = page({
  title: "Metadata", nav: "enrichment",
  css: `.kind{margin:18px 0}.kind h2{margin-bottom:4px}.rows{max-height:420px;overflow:auto;border:1px solid var(--border);border-radius:8px}.rows table{margin:0}.rows td,.rows th{vertical-align:top}.pick{width:28px}.src{white-space:nowrap}.ed{color:var(--muted)}`,
  body: `<h1>Metadata</h1>
<p class="sub">Evidence about each book in the writable library: the ISBNs its pages print, and what Crossref and Open Library say about them. Each check is stamped with its version, so a pass only looks again at books whose evidence is missing, out of date, or due again. Where a field is empty in Calibre, the evidence can fill it: preview a kind, untick any book you don't want, and apply. Fields that already have a value are never changed here.</p>
<section class="card"><h2>Evidence</h2>
<div id="collectors">Loading…</div>
<div class="actions"><button id="gather" disabled>Gather now</button><span id="gathered" class="note"></span></div>
</section>
<div id="fills"></div>`,
  script: `
let canWrite = false, data = null;
const unticked = {};
const SOURCES = { crossref: "Crossref", openlibrary: "Open Library", zotero: "Zotero", printed: "Printed in the book" };
const COLLECTORS = { printed_isbn: "ISBNs printed in the book", catalogue: "Catalogue lookups (Crossref, Open Library)" };
const KINDS = {
  isbn: ["ISBN", "Books with no ISBN in Calibre whose pages print one: the only one printed, or the one whose catalogue title is the book's."],
  year: ["Publication year", "Books with no year in Calibre: from the Zotero item they are filed as, else the year printed on the copyright page, else the catalogue's."],
  authors: ["Authors", "Books whose author in Calibre is Unknown, from the catalogue. Editors among them are recorded as editors once added."],
  publisher: ["Publisher", "Books with no publisher in Calibre, from the catalogue."],
  editors: ["Editors", "Names already among a book's authors in Calibre that the catalogue lists as its editors. Recorded in corpus-mcp only (citations say \\"ed.\\"); Calibre is unchanged."],
};
const plural = (n, one, many) => num(n) + " " + (n === 1 ? one : (many || one + "s"));
const value = (kind, f) => {
  if (!Array.isArray(f.value)) return esc(f.value);
  const eds = new Set((kind === "editors" ? f.value : f.editors || []).map((n) => n.toLowerCase()));
  return f.value.map((n) => esc(n) + (eds.has(n.toLowerCase()) ? ' <span class="ed">(ed.)</span>' : "")).join("; ");
};
const source = (f) => esc(SOURCES[f.source] || f.source) + (f.isbn && f.source !== "printed" ? '<br><span class="note">ISBN ' + esc(f.isbn) + "</span>" : "");

function renderCollectors() {
  const rows = data.collectors.map((s) => "<tr><td>" + esc(COLLECTORS[s.name] || s.name) + ' <span class="note">v' + s.version + "</span></td><td>" + num(s.applicable) + "</td><td>" + num(s.current) + "</td><td>" + num(s.stale) + "</td><td>" + num(s.found) + "</td><td>" + num(s.errors) + "</td><td>" + esc(s.last_run ? ago(s.last_run) : "never") + "</td></tr>");
  document.getElementById("collectors").innerHTML = '<div class="scroll"><table><thead><tr><th>Check</th><th>Books it applies to</th><th>Up to date</th><th>Due</th><th>Found</th><th>Failed</th><th>Last run</th></tr></thead><tbody>' + rows.join("") + "</tbody></table></div>"
    + (data.lookups ? "" : '<p class="note">Catalogue lookups are off (CORPUS_ISBN_LOOKUP=off), so only printed ISBNs are gathered.</p>')
    + '<p class="note">A pass looks books up at about one a second and stops after 20 minutes; run it again to carry on.</p>';
}

function renderFills() {
  const html = Object.entries(KINDS).map(([kind, [label, about]]) => {
    const books = data.fills.filter((b) => b.fills[kind]);
    if (!books.length) return '<section class="card kind"><h2>' + esc(label) + '</h2><p class="note">Nothing to fill.</p></section>';
    const off = unticked[kind] || (unticked[kind] = new Set());
    const ticked = books.length - books.filter((b) => off.has(b.book_id)).length;
    const rows = books.map((b) => { const f = b.fills[kind];
      return '<tr><td class="pick"><input type="checkbox" data-kind="' + kind + '" data-book="' + esc(b.book_id) + '"' + (off.has(b.book_id) ? "" : " checked") + ' aria-label="Fill ' + esc(b.title) + '"></td><td>' + bookLink(b.book_id, b.title) + '<br><span class="note">' + esc(b.book_id) + "</span></td><td>" + value(kind, f) + (f.note ? '<br><span class="note">' + esc(f.note) + "</span>" : "") + '</td><td class="src">' + source(f) + "</td></tr>"; });
    const verb = kind === "editors" ? "Record editors for " : "Preview filling ";
    return '<section class="card kind"><h2>' + esc(label) + ' <span class="note">' + plural(books.length, "book") + "</span></h2><p class=\\"note\\">" + esc(about) + '</p>'
      + '<div class="actions"><button class="go" data-kind="' + kind + '"' + (canWrite && ticked ? "" : " disabled") + ">" + verb + plural(ticked, "book") + '</button><button class="linkish all" data-kind="' + kind + '">Tick all</button><button class="linkish none" data-kind="' + kind + '">Untick all</button></div>'
      + '<div class="rows"><table><thead><tr><th></th><th>Book</th><th>Would set</th><th>From</th></tr></thead><tbody>' + rows.join("") + "</tbody></table></div></section>";
  }).join("");
  document.getElementById("fills").innerHTML = html;
}

async function load() {
  try { data = await api("/api/enrichment"); } catch (e) { document.getElementById("collectors").textContent = e.message; return; }
  renderCollectors();
  renderFills();
  document.getElementById("gather").disabled = !canWrite;
}

document.getElementById("fills").addEventListener("change", (e) => {
  const box = e.target.closest("input[data-kind]");
  if (!box) return;
  const kind = box.dataset.kind, off = unticked[kind];
  if (box.checked) off.delete(box.dataset.book); else off.add(box.dataset.book);
  // Only the count changes: redrawing the list would lose its scroll position.
  const ticked = data.fills.filter((b) => b.fills[kind] && !off.has(b.book_id)).length;
  const go = document.querySelector('button.go[data-kind="' + kind + '"]');
  go.textContent = (kind === "editors" ? "Record editors for " : "Preview filling ") + plural(ticked, "book");
  go.disabled = !canWrite || !ticked;
});
document.getElementById("fills").addEventListener("click", async (e) => {
  const button = e.target.closest("button[data-kind]");
  if (!button) return;
  const kind = button.dataset.kind, off = unticked[kind] || (unticked[kind] = new Set());
  const books = data.fills.filter((b) => b.fills[kind]).map((b) => b.book_id);
  if (button.classList.contains("all")) { off.clear(); renderFills(); return; }
  if (button.classList.contains("none")) { books.forEach((id) => off.add(id)); renderFills(); return; }
  const chosen = books.filter((id) => !off.has(id));
  button.disabled = true;
  try {
    if (kind === "editors") {
      const out = await post("/api/enrichment/editors", { books: chosen });
      toast("Recorded editors for " + plural(out.marked, "book") + ".");
      await load();
    } else {
      const out = await post("/api/enrichment/fill", { kind, books: chosen });
      location.href = "/admin/jobs/" + out.id;
    }
  } catch (err) { toast(err.message); button.disabled = false; }
});
document.getElementById("gather").addEventListener("click", async () => {
  const button = document.getElementById("gather");
  button.disabled = true;
  try {
    const out = await post("/api/admin/jobs", { kind: "enrich", mode: "apply" });
    document.getElementById("gathered").innerHTML = 'Started: <a href="/admin/jobs/' + out.id + '">job #' + out.id + "</a>. Reload this page when it finishes.";
  } catch (err) { toast(err.message); button.disabled = false; }
});

ME.then((me) => { canWrite = me.can_write; load(); });`,
});
