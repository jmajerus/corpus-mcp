/**
 * holdings-mcp's worklist items waiting for corpus-mcp (/api/admin/waiting), for the /admin home and a book's
 * page: what's wrong, the book, and what to do, with a link to holdings' worklist, where an item is dismissed.
 * Nothing shows when nothing waits; one line says so when holdings-mcp can't be read. The list is asked for
 * again when the page comes back into view, and a book's page asks again after each change it makes.
 */
export const WAITING_CSS = `
.waiting { border-left: 4px solid var(--warn); margin-bottom: 14px; }
.waiting h2 { margin-top: 0; }
.waiting ul { margin: 6px 0; padding-left: 18px; }
.waiting li { margin: 6px 0; }
.waiting .what { font-weight: 600; }
.waiting .do { display: block; }`;

export const WAITING_JS = `
// Asked again, skipping the server's cache, when the page comes back into view (say, from holdings' worklist).
let waitingArgs = null;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && waitingArgs) showWaiting(waitingArgs[0], waitingArgs[1], true);
});

async function showWaiting(elementId, bookId, fresh) {
  waitingArgs = [elementId, bookId];
  const el = document.getElementById(elementId);
  const query = new URLSearchParams();
  if (bookId) query.set("book", bookId);
  if (fresh) query.set("fresh", "1");
  let w;
  try { w = await api("/api/admin/waiting" + (query.size ? "?" + query : "")); }
  catch (e) { w = { items: [], error: e.message }; }
  if (w.off) { el.hidden = true; return; }
  if (w.error) { el.hidden = false; el.innerHTML = '<p class="note warn">' + esc(w.error) + "</p>"; return; }
  if (!w.items.length) { el.hidden = true; return; }
  const line = (i) => '<li><span class="what">' + esc(i.label || i.check) + "</span>" +
    (!bookId && i.book ? ' · <a href="/admin/books/' + seg(i.book.id) + '">' + esc(i.book.title) + "</a> (" + esc(i.book.id) + ")" : "") +
    " · " + esc(i.detail) + '<span class="do">' + esc(i.action) + "</span></li>";
  el.hidden = false;
  el.innerHTML = '<div class="card waiting"><h2>' + (bookId ? "Waiting on this book" : "Waiting for corpus-mcp (" + w.items.length + ")") + "</h2><ul>" +
    w.items.map(line).join("") + '</ul><p class="note">From holdings-mcp. <a href="/admin/holdings-worklist">Dismiss or review them on holdings\\' worklist</a>.</p></div>';
}`;
