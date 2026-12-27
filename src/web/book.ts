import { page } from "./layout.js";
import { WAITING_CSS, WAITING_JS } from "./waiting.js";

/** /admin/books/<id>: one book's current state, with editors for its categories and citekey. */
export const BOOK_HTML = page({
  title: "Book",
  nav: "books",
  css: `
.head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: flex-start; }
.head .links { font-size: 0.9rem; }
.head .title { display: flex; gap: 14px; align-items: flex-start; min-width: 0; }
.head .thumb img { display: block; width: 72px; max-height: 110px; object-fit: contain; border: 1px solid var(--border); border-radius: 3px; }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 12px; margin-top: 14px; }
.metadata-review { display:grid; grid-template-columns:minmax(0,1fr) 120px; gap:12px; align-items:start; }
.metadata-review .cover { grid-column:2; grid-row:1 / span 3; }
.metadata-review label { grid-column:1; }
.card h2 { margin: 0 0 8px; font-size: 1rem; }
.kv { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; font-size: 0.88rem; }
.kv dt { color: var(--muted); } .kv dd { margin: 0; overflow-wrap: anywhere; }
.editor { margin-top: 10px; padding-top: 10px; border-top: 1px dashed var(--border); }
.editor .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; align-items: center; }
.editor .row input { flex: 1; min-width: 200px; }
.editor input { flex: 1; min-width: 180px; }
.diff .add { background: var(--ok-bg); } .diff .del { background: var(--danger-bg); text-decoration: line-through; }
.outline { max-height: 360px; overflow: auto; font-size: 0.86rem; margin: 0; padding-left: 0; list-style: none; }
.outline li { padding: 1px 0; } .outline .pg { color: var(--muted); font-variant-numeric: tabular-nums; margin-left: 6px; }
.desc { font-size: 0.9rem; margin: 8px 0 0; }` + WAITING_CSS,
  body: `
<p><a href="/admin/books">← Books</a></p>
<div id="waiting" hidden></div>
<div id="book"><p class="note">Loading…</p></div>`,
  script: `
const id = decodeURIComponent(location.pathname.split("/").pop());
let book, canWrite = false, desired = [], citekeyTimer, citekeyRequest = 0;

function kv(pairs) { return '<dl class="kv">' + pairs.filter((p) => p[1] !== null && p[1] !== undefined && p[1] !== "").map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") + "</dl>"; }

function categoriesCard() {
  const c = book.categories;
  const calibre = c.calibre.length ? c.calibre.map((t) => tagChip(t.tag)).join("") : '<span class="note">None</span>';
  const pending = c.pending_in_calibre && (c.pending_in_calibre.add.length || c.pending_in_calibre.remove.length)
    ? '<p class="note">Approved but not yet in Calibre:</p><div class="diff">' + c.pending_in_calibre.add.map((t) => '<span class="chip add" title="' + esc(t) + '">+ ' + esc(LABELS.get(t) || t) + "</span>").join("") +
      c.pending_in_calibre.remove.map((t) => '<span class="chip del" title="' + esc(t) + '">− ' + esc(LABELS.get(t) || t) + "</span>").join("") +
      '</div><div class="row"><button type="button" class="primary" id="applybook"' + (canWrite ? "" : " disabled") + ">Preview and apply this book</button></div>"
    : "";
  const p = c.proposal;
  const proposal = p ? '<p class="note">' + (p.status === "pending" ? 'Proposal pending review (<a href="/admin/proposals">review it</a>)' : "Proposal " + esc(p.status)) +
    (p.proposed_by ? " · by " + esc(p.proposed_by) : "") + " · " + esc(ago(p.proposed_at)) + "<br>" + esc(p.rationale) + "</p>" : "";
  const editor = '<div class="editor"><strong>Set categories</strong><div class="note">The book’s complete set. Saving records it as approved; apply it to Calibre with a preview.</div>' +
    '<div id="desired" style="margin-top:6px"></div><div class="row"><input type="text" id="addcat" list="vocab" placeholder="Add a category (title or slug)" aria-label="Add a category"' + (canWrite ? "" : " disabled") + ">" +
    '<button type="button" id="addbtn"' + (canWrite ? "" : " disabled") + '>Add</button><button type="button" class="primary" id="savecats"' + (canWrite ? "" : " disabled") + ">Save</button></div>" +
    (canWrite ? "" : '<p class="note">Sign in through Cloudflare Access to edit.</p>') + "</div>";
  return '<div class="card"><h2>Categories ' + badge("category", c.state) + "</h2><div>In Calibre: " + calibre + "</div>" + pending + proposal + editor + "</div>";
}

// Where the book is in the Zotero mirror; candidates (by title, or a printed ISBN) get confirm and reject buttons.
function zoteroRow() {
  const z = book.zotero;
  if (!z) return '<span class="note">not synced</span>';
  const how = { calibre_uuid: "by its Calibre UUID", isbn: "by ISBN", confirmed: "confirmed by a person" };
  if (z.match) return '<a href="' + esc(z.link) + '">' + esc(z.match.key) + "</a>" + (z.match.citekey ? " · " + esc(z.match.citekey) : ' · <span class="note">no citekey</span>') +
    ' <span class="note">' + esc(how[z.match.matched_by] || z.match.matched_by) + "</span>" +
    (z.duplicates.length ? '<div><span class="badge warn"><span class="sign" aria-hidden="true">!</span>Also in Zotero</span> ' +
      z.duplicates.map((x) => esc(x.key) + (x.citekey ? " (" + esc(x.citekey) + ")" : "")).join(", ") + ' <a href="/admin/zotero">review</a></div>' : "");
  if (!z.candidates.length) return '<span class="note">not found</span>';
  const dis = canWrite ? "" : " disabled";
  return z.candidates.map((x) => '<div>Maybe <a href="' + esc(x.link) + '">' + esc(x.key) + "</a> " + esc(x.title || "") + (x.year ? " (" + x.year + ")" : "") + (x.citekey ? " · " + esc(x.citekey) : "") +
    (x.reason === "printed_isbn" ? ' <span class="note">its ISBN ' + esc(x.printed_isbn) + " is printed in this book; check the edition</span>" : "") +
    ' <button type="button" data-zkey="' + esc(x.key) + '" data-zaction="confirm"' + dis + ">This book</button>" +
    ' <button type="button" data-zkey="' + esc(x.key) + '" data-zaction="reject"' + dis + ">Not this book</button></div>").join("");
}

function citekeyCard() {
  const k = book.citekey;
  const blockers = { unknown_author: "Calibre has no author", merged_authors: "an author record names several people", no_year: "Calibre has no year", malformed: "the proposed key is malformed" };
  const rows = [["State", badge("citekey", k.state)], ["Calibre identifier", k.calibre_identifier ? esc(k.calibre_identifier) : null],
    ["Pinned", k.pinned ? esc(k.pinned.citekey) + ' <span class="note">' + (k.pinned.pinned_by ? "by " + esc(k.pinned.pinned_by) + " · " : "") + esc(ago(k.pinned.pinned_at)) + "</span>" : null],
    ["Generated", k.proposed ? esc(k.proposed) : null], ["Blocked by", k.blockers.length ? k.blockers.map((b) => esc(blockers[b] || b)).join("; ") : null],
    ["Zotero", zoteroRow()]];
  const editor = '<details class="editor"' + (k.pinned ? ' open' : '') + '><summary>Pin an established key (optional)</summary><div class="note">Pin the key assigned by your reference manager, or one already used in citations. A pin stays fixed even when it matches today’s generated key.</div><div class="row">' +
    '<input type="text" id="citekey" value="' + esc(k.pinned ? k.pinned.citekey : k.proposed || "") + '" aria-label="Citekey"' + (canWrite ? "" : " disabled") + ">" +
    '<button type="button" class="primary" id="pin"' + (canWrite ? "" : " disabled") + ">" + (k.pinned ? "Replace" : "Pin") + "</button>" +
    (k.pinned ? '<button type="button" class="danger" id="unpin"' + (canWrite ? "" : " disabled") + ">Unpin</button>" : "") + "</div></details>";
  const guidance = !k.blockers.length && k.proposed ? '<p class="note">The generated key is ready for citations and filing without pinning. It follows metadata changes unless a Calibre identifier or pinned key takes precedence.</p>' : '';
  return '<div class="card"><h2>Citekey</h2>' + kv(rows) + guidance + editor + "</div>";
}

function render() {
  const b = book, f = b.file;
  const badges = [badge("category", b.categories.state), badge("citekey", b.citekey.state), badge("isbn", b.isbn.state)].concat(b.problems.map((p) => badge("problem", p)));
  document.title = b.title + " · Corpus Admin";
  const printed = b.isbn.printed.length ? '<table style="margin-top:8px"><thead><tr><th>Printed ISBN</th><th>Binding</th><th>Where</th></tr></thead><tbody>' +
    b.isbn.printed.map((p) => "<tr><td>" + esc(p.isbn) + "</td><td>" + esc(p.format || "–") + "</td><td>" + (p.position === "back" ? "back page " : "page ") + p.page + "</td></tr>").join("") + "</tbody></table>" : "";
  const y = b.publication_year;
  const yearKinds = { copyright: "copyright", edition: "this edition", first_published: "first published", published: "published", reprint: "reprint (not used)" };
  const yearCard = '<div class="card"><h2>Publication year</h2>' + kv([
    ["In Calibre", y.calibre ? String(y.calibre) : '<span class="note">None</span>'],
    ["Cited as", y.year ? y.year + (y.year_source === "printed" ? ' <span class="note">from the book</span>' : "") : null]]) +
    (y.candidates.length ? '<table style="margin-top:8px"><thead><tr><th>Printed</th><th>As</th><th>Where</th><th>Line</th></tr></thead><tbody>' +
      y.candidates.map((p) => "<tr><td>" + p.year + "</td><td>" + esc(yearKinds[p.kind] || p.kind) + "</td><td>" + (p.position === "back" ? "back page " : "page ") + p.page +
        '</td><td class="note">' + esc(p.context) + "</td></tr>").join("") + "</tbody></table>" : "") + "</div>";
  const tp = b.title_page;
  const fromLabels = { asserted: "the authors' rights notice", about: "About the author", by: "a by-line", copyright: "the copyright line", credits: "the credits", title_page: "the title page" };
  const authorNote = { calibre: "", printed: "Review the correction below and apply it to Calibre.",
    none: "Enter the author from the cover or title page below.", merged: "Calibre has several people in one author record; these are printed separately in the book." };
  const corroborated = tp.authors.filter(a => a.sources.includes("title_page"));
  const asserted = tp.authors.filter(a => a.sources.includes("asserted"));
  const candidates = asserted.length ? asserted : corroborated.length ? corroborated : tp.authors.filter(a => a.sources.includes("about") || a.sources.includes("by") || a.sources.includes("credits"));
  const needsAuthor = tp.author_state !== "calibre";
  const authorValues = needsAuthor && candidates.length ? candidates.map(a => a.name) : tp.author_state === "none" ? [] : b.authors.map(a => a.replaceAll("|", ","));
  const needsYear = y.calibre === null;
  const canCorrect = canWrite && b.metadata_writable;
  const repair = (needsAuthor || tp.title_is_file_name || needsYear) ? '<div class="editor"><h2>Correct title, authors, and year</h2>' +
    '<div class="note">Review these values against the book. Apply saves them in Calibre and regenerates the proposed citekey. Complete metadata makes the generated key available for citations and filing without pinning. Existing assigned keys are kept.</div>' +
    '<div class="metadata-review"><a class="cover" href="/api/books/' + seg(id) + '/cover" target="_blank" rel="noopener"><img src="/api/books/' + encodeURIComponent(id) + '/cover" alt="Book cover" loading="lazy" style="max-width:120px;max-height:220px" onerror="this.parentElement.remove()"></a>' +
    '<label>Title<input id="metadata-title" style="display:block;width:100%;box-sizing:border-box" value="' + esc(tp.title_is_file_name && tp.title ? tp.title.title : b.title) + '"' + (canCorrect ? "" : " disabled") + '></label>' +
    '<label>Authors — one per line<textarea id="metadata-authors" rows="4" style="display:block;width:100%;box-sizing:border-box"' + (canCorrect ? "" : " disabled") + '>' + esc(authorValues.join("\\n")) + '</textarea></label>' +
    '<label>Publication year<input id="metadata-year" type="number" min="1001" max="9999" step="1" placeholder="Unknown" style="display:block;width:100%;box-sizing:border-box" value="' + esc(y.calibre ?? y.printed ?? "") + '"' + (canCorrect ? "" : " disabled") + '></label></div>' +
    (needsYear && y.printed ? '<p class="note">Year suggested from the book’s publication/copyright evidence above.</p>' : "") +
    '<p><a href="/admin/books/' + seg(id) + '/read?page=1">Read the opening pages</a></p>' +
    (!b.metadata_writable ? '<p class="note">This library is read-only.</p>' : "") +
    '<p id="metadata-key-preview" role="status" aria-live="polite">Generated citekey preview…</p>' +
    '<button type="button" class="primary" id="apply-metadata"' + (canCorrect ? "" : " disabled") + '>Apply to Calibre</button></div>' : "";
  const titlePageCard = (tp.authors.length || tp.title || tp.title_is_file_name || needsYear || tp.author_state !== "calibre") ? '<div class="card"><h2>Title page</h2>' +
    (tp.title_is_file_name ? kv([["Printed title", tp.title ? esc(tp.title.title) + ' <span class="note">page ' + tp.title.page + ", for Calibre's file name of a title</span>" : '<span class="note">Not found</span>']]) : "") +
    (tp.authors.length ? '<table style="margin-top:8px"><thead><tr><th>Author</th><th>From</th><th>Where</th><th>Line</th></tr></thead><tbody>' +
      tp.authors.map((a) => "<tr><td>" + esc(a.name) + "</td><td>" + esc(a.sources.map((x) => fromLabels[x] || x).join(", ")) + "</td><td>page " + a.page +
        '</td><td class="note">' + esc(a.context) + "</td></tr>").join("") + "</tbody></table>" : "") +
    (authorNote[tp.author_state] ? '<p class="note">' + esc(authorNote[tp.author_state]) + "</p>" : "") + repair + "</div>" : "";
  const changes = b.changes.length ? '<div class="scroll"><table><thead><tr><th>When</th><th>Change</th><th>Detail</th><th>Source</th><th>By</th></tr></thead><tbody>' +
    b.changes.map((ch) => "<tr><td>" + esc(when(ch.at)) + "</td><td>" + esc(String(ch.kind).replace("_", " ")) + "</td><td>" +
      (["tag_added", "tag_removed", "tag_proposed", "proposal_approved"].includes(ch.kind) ? tagChip(ch.detail) : esc(ch.detail || "")) + "</td><td>" +
      (ch.job_id ? '<a href="/admin/jobs/' + ch.job_id + '">' + esc(ch.source) + " #" + ch.job_id + "</a>" : esc(ch.source)) + "</td><td>" + esc(ch.actor || "") + "</td></tr>").join("") +
    '</tbody></table></div><p class="note"><a href="/admin/changes?q=' + qv(b.book_id) + '&range=all">All changes to this book</a></p>' : '<p class="note">No recorded changes.</p>';
  const coverUrl = "/api/books/" + encodeURIComponent(b.book_id) + "/cover";
  const eds = b.editors || [];
  const creators = b.authors.map((a) => esc(a) + (eds.includes(a) ? " (ed.)" : "")).join(", ");
  // Calibre has one author list; which of its names are editors is kept here, for citations and filing.
  const editorsCard = b.authors.length && b.uuid ? '<div class="card"><h2>Authors and editors</h2>' +
    '<p class="note">Calibre lists an edited volume’s editors as its authors. Tick the ones who edited it: citations then name them as editors (CSL and BibTeX <code>editor</code>), and Zotero files them so.</p>' +
    b.authors.map((a) => '<label style="display:block"><input type="checkbox" data-editor="' + esc(a) + '"' + (eds.includes(a) ? " checked" : "") + (canWrite ? "" : " disabled") + "> " + esc(a) + "</label>").join("") +
    "</div>" : "";
  document.getElementById("book").innerHTML =
    '<div class="head"><div class="title"><a class="thumb" href="' + coverUrl + '" target="_blank" rel="noopener"><img src="' + coverUrl + '" alt="Book cover" onerror="this.parentElement.remove()"></a>' +
      '<div><h1>' + esc(b.title) + '</h1><p class="sub">' + creators + (b.year ? " · " + b.year : "") + (b.publisher ? " · " + esc(b.publisher) : "") + " · " + esc(b.book_id) + "</p>" + badges.join("") + "</div></div>" +
    '<div class="links">' + (b.status === "indexed" ? '<a href="/admin/books/' + seg(b.book_id) + '/read">Read</a>' : "") +
      (b.calibre_web_url ? ' · <a href="' + esc(b.calibre_web_url) + '" target="_blank" rel="noopener">Open in Calibre-Web</a>' : "") + "</div></div>" +
    (b.description ? '<p class="desc">' + esc(String(b.description).replace(/<[^>]+>/g, " ").slice(0, 600)) + "</p>" : "") +
    '<div class="cols">' + categoriesCard() + citekeyCard() + editorsCard +
    '<div class="card"><h2>Shelves and other tags</h2>' + kv([["Shelves", b.shelves.length ? b.shelves.map((s) => '<a class="chip muted" href="/admin/books?shelf=' + qv(s) + '">' + esc(s) + "</a>").join("") : '<span class="note">None</span>'],
      ["Other tags", b.other_tags.length ? b.other_tags.map((t) => '<span class="chip muted" title="' + esc(t.suspect || "") + '">' + esc(t.tag) + (t.suspect ? " ⚠" : "") + "</span>").join("") : '<span class="note">None</span>']]) + "</div>" +
    '<div class="card"><h2>ISBN</h2>' + kv([["State", badge("isbn", b.isbn.state)], ["In Calibre", b.isbn.calibre ? esc(b.isbn.calibre) + (b.isbn.valid ? "" : ' <span class="note">(fails its check digit)</span>') : null]]) + printed + "</div>" + yearCard + titlePageCard +
    '<div class="card"><h2>File</h2>' + kv([["Status", esc(b.status) + (b.error ? ' <span class="note">' + esc(b.error) + "</span>" : "")], ["Format", esc((f.format || "–").toUpperCase())],
      ["Length", f.pages ? num(f.pages) + (f.page_kind === "location" ? " locations" : " pages") : null], ["Text", f.text_chars !== null ? num(f.text_chars) + " characters" : null],
      ["Size", f.size ? bytes(f.size) : null], ["Path", f.path ? esc(f.path) : null], ["Same file as", b.same_file_as.length ? b.same_file_as.map((x) => bookLink(x)).join(", ") : null],
      ["Calibre", "id " + b.calibre_id + ' · <span class="note">' + esc(b.uuid || "") + "</span>"]]) + "</div>" +
    '<div class="card"><h2>Outline</h2>' + (b.outline.length ? '<ul class="outline">' + b.outline.map((o) => '<li style="padding-left:' + o.level * 14 + 'px">' + esc(o.title) +
      '<span class="pg">' + (o.page_label ? "p. " + esc(o.page_label) : o.page ? (f.page_kind === "location" ? "loc. " : "p. ") + o.page : "") + "</span></li>").join("") + "</ul>" : '<p class="note">No outline.</p>') + "</div>" +
    "</div><h2>Quotes</h2>" + quotesSection() + "<h2>Recent changes</h2>" + changes;
  renderDesired();
}

// Quotes are kept in quote-mcp: link to this book's there, by its Zotero item if it has one, else its title.
function quotesSection() {
  const work = book.zotero && book.zotero.match ? book.zotero.match.key : book.title;
  return '<p><a href="/admin/quotes?work=' + esc(qv(work)) + '">Quotes from this book</a> <span class="note">in quote-mcp</span></p>';
}

function renderDesired() {
  const el = document.getElementById("desired");
  el.innerHTML = desired.length ? desired.map((t) => tagChip(t, canWrite ? '<button type="button" data-remove="' + esc(t) + '" aria-label="Remove ' + esc(LABELS.get(t) || t) + '">×</button>' : "")).join("")
    : '<span class="note">No categories.</span>';
}

let loaded = false;
async function load() {
  try { book = await api("/api/books/" + encodeURIComponent(id)); } catch (e) { document.getElementById("book").innerHTML = '<p class="empty">' + esc(e.message) + "</p>"; return; }
  desired = (book.categories.approved || book.categories.calibre).map((t) => t.tag);
  render();
  previewMetadataKey();
  if (loaded) showWaiting("waiting", id, true);
  loaded = true;
}

async function previewMetadataKey() {
 const target = document.getElementById('metadata-key-preview');
 if (!target || !canWrite || !book.metadata_writable) { if(target) target.textContent=canWrite?'This library is read-only.':'Sign in to preview corrections.'; return; }
 const request=++citekeyRequest;
 target.textContent='Generating citekey preview…';
 try {
  const draft={title:document.getElementById('metadata-title').value.trim(),authors:document.getElementById('metadata-authors').value.split(String.fromCharCode(10)).map(s=>s.trim()).filter(Boolean),year:document.getElementById('metadata-year').value.trim()?Number(document.getElementById('metadata-year').value):null,before:{title:book.title,authors:book.authors,year:book.publication_year.calibre}};
  const result=await post('/api/books/'+encodeURIComponent(id)+'/metadata-preview',draft);
  if(request!==citekeyRequest)return;
  target.innerHTML='<strong>Generated citekey'+(result.provisional?' (provisional)':'')+':</strong> <code>'+esc(result.generated)+'</code>'+ (result.blockers.length?'<span class="note"> · Needs review: '+esc(result.blockers.map(b=>({unknown_author:'enter an author',merged_authors:'separate combined authors',no_year:'enter a year',malformed:'check the title and author spelling'}[b]||b)).join(', '))+'</span>':'') + (result.provisional?'<br><span class="note">New author names use estimated sorting. Apply confirms the final key using Calibre’s author sorting.</span>':'') + (result.assigned?'<br><span class="note">Existing assigned key remains '+esc(result.assigned)+'.</span>':'');
 }catch(error){if(request===citekeyRequest)target.textContent=error.message;}
}
document.getElementById('book').addEventListener('input',e=>{
 if(!['metadata-title','metadata-authors','metadata-year'].includes(e.target.id))return;
 ++citekeyRequest;clearTimeout(citekeyTimer);const target=document.getElementById('metadata-key-preview');if(target)target.textContent='Updating preview…';
 citekeyTimer=setTimeout(previewMetadataKey,250);
});

document.getElementById("book").addEventListener("change", async (e) => {
  if (e.target.dataset.editor === undefined) return;
  const editors = [...document.querySelectorAll("#book input[data-editor]:checked")].map((x) => x.dataset.editor);
  try {
    await post("/api/books/" + encodeURIComponent(id) + "/editors", { editors });
    await load();
  } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
});

document.getElementById("book").addEventListener("click", async (e) => {
  const t = e.target;
  if (t.dataset.remove) { desired = desired.filter((x) => x !== t.dataset.remove); renderDesired(); return; }
  try {
    if (t.id === "apply-metadata") {
      const yearInput = document.getElementById("metadata-year");
      if (!yearInput.checkValidity()) { yearInput.reportValidity(); return; }
      t.disabled = true;
      try {
        const out = await post("/api/books/" + encodeURIComponent(id) + "/metadata", {
          title: document.getElementById("metadata-title").value,
          year: yearInput.value.trim() ? Number(yearInput.value) : null,
          before: { title: book.title, authors: book.authors, year: book.publication_year.calibre },
          authors: document.getElementById("metadata-authors").value.split("\\n").map(a => a.trim()).filter(Boolean)
        });
        location.href = "/admin/jobs/" + out.id;
      } catch (err) { t.disabled = false; throw err; }
    } else if (t.dataset.zkey) {
      const out = await post("/api/zotero/link", { book_id: id, key: t.dataset.zkey, action: t.dataset.zaction });
      toast(t.dataset.zaction === "confirm" ? "Linked" + (out.pinned.length ? " and pinned " + out.pinned.join(", ") : "") + "." : "Marked as not this book."); await load();
    } else if (t.id === "addbtn") {
      const value = document.getElementById("addcat").value.trim().toLowerCase();
      const match = [...LABELS].find(([tag, label]) => tag === value || label.toLowerCase() === value);
      if (!match) { toast("Not in the vocabulary."); return; }
      if (!desired.includes(match[0])) desired.push(match[0]);
      document.getElementById("addcat").value = ""; renderDesired();
    } else if (t.id === "savecats") {
      await post("/api/books/" + encodeURIComponent(id) + "/categories", { tags: desired });
      toast("Saved. Preview and apply to write it to Calibre."); await load();
    } else if (t.id === "applybook") {
      const job = await post("/api/admin/jobs", { kind: "tags", mode: "preview", books: [id] });
      location.href = "/admin/jobs/" + job.id;
    } else if (t.id === "pin") {
      const key = document.getElementById("citekey").value.trim();
      await post("/api/books/" + encodeURIComponent(id) + "/citekey", { citekey: key, replace: Boolean(book.citekey.pinned) });
      toast("Pinned " + key + "."); await load();
    } else if (t.id === "unpin") {
      if (!confirm("Unpin " + book.citekey.pinned.citekey + "?")) return;
      await post("/api/books/" + encodeURIComponent(id) + "/citekey", { citekey: null });
      toast("Unpinned."); await load();
    }
  } catch (err) { toast(err.message); }
});

Promise.all([ME, VOCAB]).then(([me, labels]) => {
  canWrite = me.can_write;
  const list = document.createElement("datalist"); list.id = "vocab";
  list.innerHTML = [...labels].map(([tag, label]) => '<option value="' + esc(label) + '">' + esc(tag.split(".").pop()) + "</option>").join("");
  document.body.appendChild(list);
  load();
});
showWaiting("waiting", id);` + WAITING_JS,
});
