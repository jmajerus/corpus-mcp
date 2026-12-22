import { page } from "./layout.js";

/** /admin/search: the per-book cap search_corpus uses by default, and a trial search to choose it by. */
export const SEARCH_HTML = page({
  title: "Search", nav: "search",
  css: `.gap{margin-top:16px}input[type=number]{width:72px;border:1px solid var(--border);border-radius:6px;padding:6px 8px;background:var(--bg);color:var(--text);font:inherit}#q{flex:1;min-width:200px}`,
  body: `<h1>Search</h1>
<p class="sub">How the search_corpus tool shares a page of results between books. A book's best passages, up to the cap, rank as usual; its further matches come after every other book's. Nothing is dropped: they are on later pages, or on the first when few books match.</p>
<section class="card"><h2>Default cap</h2>
<p>Passages per book: <strong id="current">…</strong> <span id="changed" class="note"></span></p>
<p class="note">Used when an agent doesn't choose its own cap (per_book) for a query. Searches within one book are never capped.</p></section>
<section class="card gap"><h2>Try a query</h2>
<form id="try" class="filters">
<input id="q" type="search" required placeholder="Words or &quot;quoted phrases&quot;" aria-label="Query">
<label>Per book <input id="cap" type="number" min="0" max="50" required></label>
<label>Results <input id="limit" type="number" min="1" max="50" value="10" required></label>
<button class="primary">Search</button>
<button type="button" id="save" disabled>Save as default</button>
</form>
<p class="note">0 means no cap. Trial searches are not written to the search log.</p>
<div id="out" aria-live="polite"></div></section>`,
  script: `
const el = (id) => document.getElementById(id);
let canWrite = false, current = null, latest = 0;
const capText = (n) => n === 0 ? "no cap" : String(n);
const mark = (s) => esc(s).replaceAll("«", "<mark>").replaceAll("»", "</mark>");
const saveState = () => { el("save").disabled = !canWrite || current === null || !el("cap").value || !el("cap").checkValidity() || Number(el("cap").value) === current; };
function showSettings(s) {
  current = s.per_book;
  el("current").textContent = capText(s.per_book);
  el("changed").textContent = s.changed_at ? "set " + when(s.changed_at) + " by " + s.changed_by : "the initial value; not changed yet";
  saveState();
}
function showResult(out) {
  if (!out.results.length) { el("out").innerHTML = '<p class="empty">No matches.</p>'; return; }
  const books = out.books.map((b) => "<tr><td>" + bookLink(b.book_id, b.title) + '</td><td class="num">' + num(b.shown) + '</td><td class="num">' + num(b.uncapped) + '</td><td class="num">' + num(b.matches) + "</td></tr>");
  const rows = out.results.map((r) => "<tr><td>" + bookLink(r.book_id, r.title) + '<br><span class="note">' + esc(r.section || "") + "</span></td><td>" + mark(r.snippet) + "</td></tr>");
  el("out").innerHTML = '<h2>Books on the first page</h2><div class="scroll"><table><thead><tr><th>Book</th><th class="num">With this cap</th><th class="num">Without a cap</th><th class="num">All its matches</th></tr></thead><tbody>' + books.join("") + "</tbody></table></div>"
    + '<h2>Results</h2><div class="scroll"><table><thead><tr><th>Book</th><th>Passage</th></tr></thead><tbody>' + rows.join("") + "</tbody></table></div>";
}
el("cap").addEventListener("input", saveState);
el("try").addEventListener("submit", async (e) => {
  e.preventDefault();
  const run = ++latest;
  el("out").innerHTML = '<p class="note">Searching…</p>';
  try {
    const out = await api("/api/search?" + new URLSearchParams({ q: el("q").value, per_book: el("cap").value, limit: el("limit").value }));
    if (run === latest) showResult(out);
  } catch (err) { if (run === latest) el("out").textContent = err.message; }
});
el("save").addEventListener("click", async () => {
  el("save").disabled = true;
  try { showSettings(await post("/api/search/settings", { per_book: Number(el("cap").value) })); toast("Saved. The next search uses it."); }
  catch (err) { toast(err.message); saveState(); }
});
ME.then((me) => { canWrite = me.can_write; saveState(); });
api("/api/search/settings").then((s) => { el("cap").value = s.per_book; showSettings(s); }).catch((e) => { el("current").textContent = e.message; });`,
});
