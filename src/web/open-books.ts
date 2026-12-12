import { page } from "./layout.js";

/** /admin/open-books: search the Open Textbook Library and follow its downloads. Adding a book stays on /admin/upload. */
export const OPEN_BOOKS_HTML = page({
  title: "Open textbooks",
  nav: "open-books",
  css: `
.search { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.search input { flex: 1; max-width: 480px; }
.book { margin: 12px 0; }
.book h3 { text-transform: none; letter-spacing: 0; font-size: 1rem; color: var(--text); margin: 0 0 2px; }
.book p { margin: 4px 0; }
.book .actions, td .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }
td a { overflow-wrap: anywhere; }
`,
  body: `
<h1>Open textbooks</h1>
<p class="sub">Find free, openly licensed textbooks in the <a href="https://open.umn.edu/opentextbooks" target="_blank" rel="noopener">Open Textbook Library</a> for a subject this library is thin on. A download goes to the <a href="/admin/upload">Upload</a> page; nothing is added until you preview and apply it there.</p>
<p id="off" class="note" hidden>Open textbooks are off (<code>CORPUS_OPEN_BOOKS=off</code>).</p>
<form class="search" id="search">
  <input type="search" id="q" placeholder="Subject" aria-label="Subject" maxlength="300">
  <button type="submit" class="primary">Search</button>
</form>
<section id="requested" hidden>
<h2>Requested</h2>
<p class="note">Many publishers refuse automated downloads. For those, open the link, save the PDF, and hand it over here with <b>Choose the PDF</b>.</p>
<input type="file" id="file" accept=".pdf,application/pdf" hidden>
<div class="scroll"><table><thead><tr><th>Book</th><th>Status</th><th>Asked for</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
</section>
<p id="found" class="note" role="status" aria-live="polite"></p>
<div id="results"></div>`,
  script: `
let canWrite = false, requests = [], results = [], chosen = null, timer = null, query = "";
const LOOK = {
  queued: ["Waiting to download", "○", ""], downloading: ["Downloading", "↻", ""], staged: ["On the Upload page", "→", "good"],
  manual: ["Needs a manual download", "!", "warn"], failed: ["Failed", "!", "bad"], dismissed: ["Dismissed", "–", ""],
  added: ["In the library", "✓", "good"], removed: ["Removed from Upload", "○", ""]
};
const look = (state) => { const [name, sign, tone] = LOOK[state] || [state, "", ""]; return '<span class="badge ' + tone + '"><span class="sign" aria-hidden="true">' + esc(sign) + "</span>" + esc(name) + "</span>"; };
// Links come from a public catalogue: only web addresses become links.
const link = (url, label) => (url.startsWith("https://") || url.startsWith("http://") ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(label || url) + "</a>" : esc(label || url));
const off = () => (canWrite ? "" : " disabled");
const askable = { manual: "Try again", failed: "Try again", removed: "Download again", dismissed: "Download again" };

function renderResults() {
  document.getElementById("results").innerHTML = results.map((b) => {
    const asked = requests.find((r) => r.otl_id === b.otl_id);
    const state = asked ? asked.state : null;
    const held = b.library_book || (asked && asked.library_book);
    return '<section class="card book"><h3>' + link(b.page_url, b.title) + (b.edition ? ' <span class="note">' + esc(b.edition) + "</span>" : "") + "</h3>" +
      '<p class="note">' + [b.authors.join(", "), b.year, b.publisher, b.license].filter(Boolean).map(esc).join(" · ") + "</p>" +
      "<p>" + b.subjects.map((s) => '<span class="chip muted">' + esc(s) + "</span>").join("") + (b.match === "most_words" ? '<span class="note">has most of your words</span>' : "") + "</p>" +
      "<p>" + esc(b.description) + "</p>" +
      '<div class="actions">' + (held ? look("added") + " " + bookLink(held, held)
        : state && !askable[state] ? look(state)
        : (state ? look(state) : "") + '<button type="button" data-get="' + b.otl_id + '"' + off() + ">" + (state ? askable[state] : b.has_pdf ? "Download" : "Request (no PDF listed)") + "</button>") +
      "</div></section>";
  }).join("");
}

function renderRequests() {
  // What still needs doing: a book that was added or dismissed is done with.
  const open = requests.filter((r) => r.state !== "dismissed" && r.state !== "added");
  document.getElementById("requested").hidden = !open.length;
  document.getElementById("rows").innerHTML = open.map((r) =>
    "<tr><td>" + link(r.page_url, r.title) + '<br><span class="note">' + esc(r.authors.join(", ")) + "</span></td>" +
    "<td>" + look(r.state) + (r.detail ? '<br><span class="note">' + esc(r.detail) + "</span>" : "") +
      (r.state === "staged" ? '<br><a href="/admin/upload">Review it</a>' : "") +
      (r.state === "manual" || r.state === "failed" ? r.links.map((u) => "<br>" + link(u)).join("") : "") + "</td>" +
    "<td>" + esc(ago(r.requested_at)) + (r.requested_by ? '<br><span class="note">' + esc(r.requested_by) + "</span>" : "") + "</td>" +
    '<td><div class="actions">' +
      (r.state === "manual" || r.state === "failed" ? '<button type="button" data-file="' + r.otl_id + '"' + off() + ">Choose the PDF…</button>" : "") +
      (askable[r.state] ? '<button type="button" data-get="' + r.otl_id + '"' + off() + ">" + askable[r.state] + "</button>" : "") +
      '<button type="button" data-dismiss="' + r.otl_id + '"' + off() + ">Dismiss</button></div></td></tr>").join("");
}

async function load(search) {
  let data;
  try { data = await api("/api/open-books" + (search ? "?q=" + qv(query) : "")); } catch (e) { toast(e.message); if (search) document.getElementById("found").textContent = ""; return; }
  document.getElementById("off").hidden = data.enabled;
  requests = data.requests;
  if (data.found) {
    results = data.found.results;
    const exact = results.filter((b) => b.match === "all_words").length;
    document.getElementById("found").textContent = !results.length ? "No books found for “" + query + "”. Try a broader subject: these are mostly college textbooks."
      : (exact ? num(exact) + (exact === results.length ? "" : " of these") + " with all your words" : "None with all your words; these have most") + ", from " + num(data.found.catalogue.books) + " books (catalogue from " + ago(data.found.catalogue.fetched_at) + ").";
  }
  renderResults();
  renderRequests();
  clearTimeout(timer);
  if (requests.some((r) => r.state === "queued" || r.state === "downloading")) timer = setTimeout(() => load(false), 3000);
}

document.getElementById("search").addEventListener("submit", (e) => {
  e.preventDefault();
  query = document.getElementById("q").value.trim();
  if (!query) return;
  history.replaceState(null, "", "?q=" + qv(query));
  document.getElementById("found").textContent = "Searching…";
  load(true);
});

document.querySelector("main").addEventListener("click", async (e) => {
  const button = e.target.closest("button[data-get], button[data-dismiss], button[data-file]");
  if (!button) return;
  if (button.dataset.file) { chosen = Number(button.dataset.file); document.getElementById("file").click(); return; }
  button.disabled = true;
  try {
    if (button.dataset.get) await post("/api/open-books/request", { otl_id: Number(button.dataset.get) });
    else await post("/api/open-books/dismiss", { otl_id: Number(button.dataset.dismiss) });
  } catch (err) { toast(err.message); button.disabled = false; }
  load(false);
});

document.getElementById("file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !chosen) return;
  toast("Sending " + file.name + "…");
  try {
    const res = await fetch("/api/open-books/" + chosen + "/file", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || "Request failed (" + res.status + ")");
    toast("On the Upload page, ready to review.");
  } catch (err) { toast(err.message); }
  load(false);
});

query = (new URLSearchParams(location.search).get("q") || "").trim();
document.getElementById("q").value = query;
ME.then((me) => { canWrite = me.can_write; return load(!!query); });`,
});
