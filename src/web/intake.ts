import { page } from "./layout.js";

/** /admin/intake: scan a read-only ebook directory and stage a review batch. Apply stays on /admin/upload. */
export const INTAKE_HTML = page({
  title: "Intake",
  nav: "intake",
  css: `
.filters { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.filters button[aria-pressed="true"] { background: var(--chip); color: var(--chip-text); border-color: transparent; }
.path { overflow-wrap: anywhere; }
`,
  body: `
<h1>Intake from the master directory</h1>
<p class="sub">Scan a read-only directory of ebook files and stage a batch for the <a href="/admin/upload">Upload</a> page. Check files, if you like, reads them and looks up their ISBNs first, so you can choose which to stage. Exact copies already in Calibre are skipped. Nothing is added until you preview and apply there, and nothing on the NAS is moved or deleted.</p>
<p id="off" class="note" hidden>Intake is off until <code>CORPUS_INTAKE_ROOT</code> is a read-only mount of the master ebook directory. Mount it on this host (a read-only NFS or CIFS share, or a read-only bind into the container). Do not point it at the Calibre library.</p>
<p id="root-error" class="warning" hidden></p>
<p id="root" class="note"></p>
<div class="actions">
  <button type="button" id="scan" class="primary" disabled>Scan directory</button>
  <button type="button" id="check" disabled>Check files</button>
  <button type="button" id="stage" disabled>Stage next batch</button>
  <a href="/admin/upload">Review staged files</a>
  <span id="room" class="note"></span>
</div>
<div id="progress" hidden></div>
<div id="check-progress" hidden></div>
<p id="notice" role="status" aria-live="polite"></p>
<div class="filters" id="filters"></div>
<div class="filters" id="check-filters" hidden></div>
<div class="actions">
  <input type="search" id="q" placeholder="Path or title" aria-label="Filter the list">
  <button type="button" id="skip" disabled>Leave selected on the NAS</button>
  <button type="button" id="unskip" disabled hidden>Offer selected again</button>
</div>
<div class="scroll"><table><thead><tr><th><input type="checkbox" id="all" aria-label="Select all files shown"></th><th>File</th><th>Title</th><th class="num">Size</th><th>Status</th></tr></thead><tbody id="rows"></tbody></table></div>
<button type="button" class="more" id="more" hidden>Load more</button>`,
  script: `
let statusFilter = "candidate", checkFilter = "", checks = {}, check = null, drawn = [], items = [], total = 0, canWrite = false, enabled = false, counts = {}, picked = new Set(), listState = "loading", request = 0, refresh = 0, busy = false, staging = false, progressTimer = null;
const STATUS_LABELS = {
  candidate: "Ready to review", present: "Already in the library", staged: "Staged for upload",
  applied: "Added", skipped: "Left on the NAS", problem: "Damaged or DRM", too_large: "Too large",
  absent: "No longer on the NAS"
};
const CHECK_LABELS = { "": "All ready", unchecked: "Not checked", attention: "Needs attention", ok: "Checked" };
const ORDER = ["candidate", "present", "staged", "applied", "skipped", "problem", "too_large", "absent"];
const dismissible = (row) => row.status === "candidate" || row.status === "problem" || row.status === "too_large";
const selectable = (row) => dismissible(row) || row.status === "skipped";

function query(offset, limit) {
  const params = new URLSearchParams();
  params.set("status", statusFilter);
  if (statusFilter === "candidate" && checkFilter) params.set("check", checkFilter);
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  const q = document.getElementById("q").value.trim();
  if (q) params.set("q", q);
  return params.toString();
}

function renderFilters() {
  document.getElementById("filters").innerHTML = ORDER.map((key) =>
    '<button type="button" data-status="' + key + '" aria-pressed="' + (statusFilter === key) + '">' + esc(STATUS_LABELS[key]) + " " + num(counts[key] || 0) + "</button>").join("");
  const box = document.getElementById("check-filters");
  box.hidden = statusFilter !== "candidate";
  box.innerHTML = Object.keys(CHECK_LABELS).map((key) =>
    '<button type="button" data-check="' + key + '" aria-pressed="' + (checkFilter === key) + '">' + esc(CHECK_LABELS[key]) + " " + num((key ? checks[key] : counts.candidate) || 0) + "</button>").join("");
}

const checkingNow = () => !!(check && check.progress);

/** What Check files says about a ready file, under its status. */
function checkHtml(row) {
  if (row.status !== "candidate") return "";
  if (checkingNow() && check.progress.file === row.path) return '<br><span class="badge"><span class="sign" aria-hidden="true">…</span>Checking</span>';
  if (!row.check) return '<br><span class="note">Not checked</span>';
  const facts = [row.check.isbn ? "ISBN " + row.check.isbn + (row.check.isbn_from ? " (from " + row.check.isbn_from + ")" : "") : "", row.check.year || ""].filter(Boolean).join(" · ");
  return "<br>" + (row.check.reasons.length
    ? '<span class="badge warn"><span class="sign" aria-hidden="true">!</span>Needs attention</span>' + row.check.reasons.map((r) => '<br><span class="warning">' + esc(r) + "</span>").join("")
    : '<span class="badge good"><span class="sign" aria-hidden="true">✓</span>Checked</span>') +
    (facts ? '<br><span class="note">' + esc(facts) + "</span>" : "") +
    (row.looks_like || []).map((b) => '<br><span class="note">Looks like <a href="/admin/books/' + seg(b.id) + '">' + esc(b.id) + "</a> " + esc(b.title) + "</span>").join("");
}

function renderRows() {
  const body = document.getElementById("rows");
  if (!items.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">' + (listState === "loading" ? "Loading…" : listState === "failed" ? "The list could not be loaded. Choose a filter to try again." : enabled ? "Nothing in this list." : "Intake is off.") + "</td></tr>";
  } else {
    drawn = items.map(rowHtml);
    body.innerHTML = drawn.join("");
  }
  document.getElementById("more").hidden = listState !== "ready" || items.length >= total;
  const skippedView = statusFilter === "skipped";
  document.getElementById("skip").hidden = skippedView;
  document.getElementById("skip").disabled = !canWrite;
  document.getElementById("unskip").hidden = !skippedView;
  document.getElementById("unskip").disabled = !canWrite;
  renderStart();
}
function rowHtml(row) {
  return "<tr><td>" +
      (selectable(row) ? '<input type="checkbox" data-path="' + esc(row.path) + '" aria-label="Select ' + esc(row.path) + '"' + (picked.has(row.path) ? " checked" : "") + ">" : "") +
      '</td><td class="path">' + esc(row.path) + "</td><td>" + esc(row.title || "") +
      (row.authors && row.authors.length ? '<br><span class="note">' + esc(row.authors.join(", ")) + "</span>" : "") +
      (row.problem ? '<br><span class="warning">' + esc(row.problem) + "</span>" : "") +
      '</td><td class="num">' + bytes(row.size) + "</td><td>" +
      (row.book_id ? '<a href="/admin/books/' + seg(row.book_id) + '">' + esc(STATUS_LABELS[row.status] || row.status) + "</a>" : esc(STATUS_LABELS[row.status] || row.status)) +
      (row.status === "staged" ? ' · <a href="/admin/upload">Upload</a>' : "") +
      checkHtml(row) + "</td></tr>";
}
function renderStart() {
  const chosen = items.filter((row) => picked.has(row.path)), stage = document.getElementById("stage");
  stage.textContent = chosen.length ? "Stage " + num(chosen.length) + " selected (" + bytes(chosen.reduce((sum, row) => sum + row.size, 0)) + ")" : "Stage next batch";
  // Ticked files that can't be staged don't fall back to the next batch.
  stage.disabled = !canWrite || !enabled || busy || listState !== "ready" || !(counts.candidate > 0) || chosen.some((row) => row.status !== "candidate");
  const all = document.getElementById("all"), choices = items.filter(selectable);
  all.disabled = !choices.length;
  all.checked = choices.length > 0 && chosen.length === choices.length;
  all.indeterminate = chosen.length > 0 && !all.checked;
  const button = document.getElementById("check"), checking = checkingNow();
  button.textContent = checking ? (check.stopping ? "Stopping…" : "Stop checking") : chosen.length ? "Check " + num(chosen.length) + " selected" : "Check files";
  button.disabled = !canWrite || !enabled || (checking ? check.stopping
    : busy || listState !== "ready" || !(counts.candidate > 0) || chosen.some((row) => row.status !== "candidate"));
  document.getElementById("scan").disabled = !canWrite || !enabled || busy;
}

/** Shows a check under way, and each shown file's findings as they come. Scans and batches may run beside it: it waits for them. */
function showCheck(next) {
  const before = check, box = document.getElementById("check-progress");
  check = next;
  const p = checkingNow() ? check.progress : null, was = before && before.progress;
  box.hidden = !p;
  box.innerHTML = p ? progressHtml(p) : "";
  if (was && !p) document.getElementById("notice").textContent = (check && check.summary) || "";
  if (JSON.stringify([was && was.done, was && was.file]) !== JSON.stringify([p && p.done, p && p.file])) refreshRows();
}
/** Asks again for the files shown: one just checked may have left this list, or joined it. */
async function refreshRows() {
  if (listState !== "ready") return;
  const mine = request, latest = ++refresh;
  let data;
  try { data = await api("/api/intake/files?" + query(0, Math.max(items.length, 50))); } catch { return; }
  if (mine !== request || latest !== refresh) return;
  checks = data.checks;
  counts = data.counts;
  total = data.total;
  const same = items.length === data.items.length && items.every((row, i) => row.path === data.items[i].path);
  items = data.items;
  // A tick goes with its row: a file no longer shown isn't staged unseen.
  const shown = new Set(items.map((row) => row.path));
  picked = new Set([...picked].filter((path) => shown.has(path)));
  renderFilters();
  if (!same || !items.length) { renderRows(); return; }
  // Only rows that differ are redrawn, so a tick box in use keeps its place.
  const rows = document.getElementById("rows").children;
  items.forEach((row, i) => {
    const html = rowHtml(row);
    if (drawn[i] === html) return;
    drawn[i] = html;
    rows[i].outerHTML = html;
  });
  renderStart();
}

/** Shows a scan or batch under way, whoever started it and in whichever tab, and the new list once it ends. */
function showProgress(p) {
  const box = document.getElementById("progress"), was = busy;
  // This tab's own request counts as busy until it answers: the server may not have started the batch yet.
  busy = !!p || staging;
  box.hidden = !p;
  box.innerHTML = p ? progressHtml(p) : "";
  clearTimeout(progressTimer);
  if (busy || checkingNow()) progressTimer = setTimeout(pollProgress, 1000);
  renderStart();
  return was && !busy;
}
async function pollProgress() {
  try {
    const now = await api("/api/intake/progress");
    showCheck(now.check);
    if (showProgress(now.progress)) await load(true);
  } catch { progressTimer = setTimeout(pollProgress, 3000); }
}

async function load(reset) {
  // The ticks belong to the list being replaced, so they go before the new one is asked for.
  if (reset) { items = []; picked.clear(); listState = "loading"; renderRows(); }
  const mine = ++request;
  let data;
  try { data = await api("/api/intake?" + query(items.length, 50)); } catch (e) {
    if (mine !== request) return;
    if (listState === "loading") { listState = "failed"; renderRows(); }
    toast(e.message);
    return;
  }
  // A later filter, search or refresh has asked again meanwhile; its answer is the one to show.
  if (mine !== request) return;
  listState = "ready";
  enabled = data.enabled && !data.error;
  counts = data.counts || {};
  checks = data.checks || {};
  total = data.total || 0;
  items = reset ? data.items : items.concat(data.items);
  document.getElementById("off").hidden = data.enabled;
  const err = document.getElementById("root-error");
  err.hidden = !data.error;
  err.textContent = data.error || "";
  document.getElementById("root").textContent = data.reset
    ? "The intake directory changed, so the previous list was cleared. Scan the directory to fill it again."
    : (data.root ? "Directory: " + data.root : "");
  const room = data.staging || {};
  document.getElementById("room").textContent = data.enabled
    ? num(room.files) + " of " + num(room.max_files) + " files staged, " + bytes(room.bytes) + " of " + bytes(room.max_bytes)
    : "";
  showCheck(data.check || null);
  showProgress(data.progress);
  renderFilters();
  renderRows();
}

document.getElementById("filters").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-status]");
  if (!button) return;
  statusFilter = button.dataset.status;
  load(true);
});
document.getElementById("check-filters").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-check]");
  if (!button) return;
  checkFilter = button.dataset.check;
  load(true);
});
document.getElementById("check").addEventListener("click", async () => {
  const stop = checkingNow(), paths = [...picked];
  try {
    const out = await post(stop ? "/api/intake/check/stop" : "/api/intake/check", !stop && paths.length ? { paths } : {});
    if (!stop) {
      document.getElementById("notice").textContent = "";
      // Under way as far as this page knows, so a check that ends before the first poll is still reported.
      check = { progress: { kind: "check", phase: "checking", done: 0, total: out.files } };
    }
  } catch (e) { toast(e.message); }
  pollProgress();
});
document.getElementById("rows").addEventListener("change", (e) => {
  const path = e.target.getAttribute("data-path");
  if (path === null) return;
  if (e.target.checked) picked.add(path); else picked.delete(path);
  renderStart();
});
document.getElementById("all").addEventListener("change", (e) => {
  picked = new Set(e.target.checked ? items.filter(selectable).map((row) => row.path) : []);
  renderRows();
});
document.getElementById("q").addEventListener("change", () => load(true));
document.getElementById("more").addEventListener("click", () => load(false));
document.getElementById("scan").addEventListener("click", async () => {
  try {
    const out = await post("/api/intake/scan", {});
    location.href = "/admin/jobs/" + out.id;
  } catch (e) { toast(e.message); }
});
document.getElementById("stage").addEventListener("click", async () => {
  const notice = document.getElementById("notice");
  const paths = [...picked];
  notice.textContent = "Staging…";
  staging = true;
  showProgress(null);
  try {
    const out = await post("/api/intake/stage", paths.length ? { paths } : {}).finally(() => { staging = false; });
    notice.textContent = out.staged
      ? "Staged " + num(out.staged) + " file" + (out.staged === 1 ? "" : "s") + ". Review them on the Upload page, then preview and apply."
      : "No new files were copied.";
    const files = (n) => num(n) + " file" + (n === 1 ? "" : "s"), chosen = out.chosen || {};
    if (out.linked) notice.textContent += " " + files(out.linked) + (out.linked === 1 ? " was" : " were") + " already staged under another name.";
    if (out.problems) notice.textContent += " " + files(out.problems) + " could not be staged; see Damaged or DRM.";
    if (chosen.waiting && !out.stopped) notice.textContent += " There was no room for " + files(chosen.waiting) + " you selected.";
    if (chosen.not_ready) notice.textContent += " " + files(chosen.not_ready) + " you selected " + (chosen.not_ready === 1 ? "was" : "were") + " no longer ready.";
    if (out.stopped) notice.textContent += " " + out.stopped;
    await load(true);
  } catch (e) { notice.textContent = ""; toast(e.message); pollProgress(); }
});
document.getElementById("skip").addEventListener("click", async () => {
  const paths = [...picked];
  if (!paths.length) { toast("Select files to leave on the NAS."); return; }
  try {
    const out = await post("/api/intake/skip", { paths });
    toast("Left " + num(out.skipped) + " on the NAS.");
    await load(true);
  } catch (e) { toast(e.message); }
});

document.getElementById("unskip").addEventListener("click", async () => {
  const paths = [...picked];
  if (!paths.length) { toast("Select files to offer again."); return; }
  try {
    const out = await post("/api/intake/unskip", { paths });
    toast("Offered " + num(out.restored) + " again.");
    await load(true);
  } catch (e) { toast(e.message); }
});

Promise.all([ME, load(true)]).then(([me]) => {
  canWrite = me.can_write;
  renderRows();
}).catch((e) => toast(e.message));`,
});
