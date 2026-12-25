/**
 * The Reader's browser code. It is sent to the page as this function's source (readerClient.toString()),
 * so it must stand alone: no imports, nothing from outside the function, and only what browsers run as
 * written (TypeScript's types are all the compiler removes at this target). It runs inside its own
 * function scope, so it can't clash with the host page's scripts.
 */
import type { publicLabel as PublicLabel } from "./public.js";
import type { ClientConfig, ReaderAdjustRequest, ReaderPagesResponse, ReaderQuote, ReaderSaveResponse } from "./types.js";

/** publicLabel comes in as an argument (its own source on the page), since this function can't import. */
export function readerClient(cfg: ClientConfig, publicLabel: typeof PublicLabel): void {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById("rd-" + id) as T;
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  // Ids written readably in links (main:649, @key), as corpus-mcp writes them.
  const seg = (v: string) => encodeURIComponent(v).replace(/%(3A|40)/gi, (m) => decodeURIComponent(m));
  const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => seg(values[k] ?? ""));
  const L = cfg.labels;
  const say = (template: string, values: Record<string, string | number> = {}) => template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ""));

  async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body as { error?: string }).error || "Request failed (" + res.status + ")");
    return body as T;
  }
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function toast(message: string) {
    const t = $("toast");
    t.textContent = message;
    t.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = "none"; }, 4000);
  }

  const match = new RegExp(cfg.path).exec(location.pathname);
  const id = match ? decodeURIComponent(match[1]) : "";
  let data: ReaderPagesResponse;
  let start = Number(new URLSearchParams(location.search).get("page")) || 1;
  let canWrite = false;
  let selection: { text: string; page: number; where: string; request_id: string } | null = null;
  let tags: string[] = [];

  const hint = () => (!cfg.saveUrl ? "" : canWrite ? L.selectToSave : L.readOnly);
  // Where the host moves a quote's ends, clicking a highlight offers that to someone who may save.
  const canAdjust = () => Boolean(cfg.adjustUrl) && canWrite;
  const quoteHref = (q: ReaderQuote) => q.href ?? (cfg.quoteUrl ? fill(cfg.quoteUrl, { id, quote: String(q.id) }) : null);

  function highlighted(p: ReaderPagesResponse["pages"][number]) {
    // Saved quotes on this page, cut from the stored text by their offsets.
    // Whether each quote is public, once the host reports it for any quote or the site.
    const reportsPublic = data.public_site !== undefined || data.quotes.some((q) => q.public !== undefined);
    const ranges = data.quotes.map((q) => ({
      q, pub: reportsPublic ? publicLabel(q.public, data.public_site) : null,
    })).map(({ q, pub }) => ({
      q, pub, title: [say(L.quote, { id: q.id }), pub?.text, q.comment, q.tags.join(", ")].filter(Boolean).join(" · "),
      s: q.start_page === p.page ? q.start_offset : q.start_page < p.page ? 0 : null,
      e: q.end_page === p.page ? q.end_offset : q.end_page > p.page ? p.text.length : null,
    })).filter((r): r is typeof r & { s: number; e: number } => r.s !== null && r.e !== null && r.e > r.s).sort((a, b) => a.s - b.s);
    let out = "", at = 0;
    for (const r of ranges) {
      if (r.s < at) continue;
      const href = quoteHref(r.q);
      out += esc(p.text.slice(at, r.s)) + '<mark id="rd-quote-' + esc(r.q.id) + '" data-quote="' + esc(r.q.id) + '"' + (canAdjust() ? ' tabindex="0"' : "") + (r.pub?.isPublic ? ' class="rd-public"' : "") + (href ? ' data-href="' + esc(href) + '"' : "") + ' title="' + esc(r.title) + '">' + esc(p.text.slice(r.s, r.e)) + "</mark>";
      at = r.e;
    }
    return out + esc(p.text.slice(at));
  }

  async function load(count = cfg.pageSize) {
    try {
      data = await request<ReaderPagesResponse>(fill(cfg.pagesUrl, { id }) + "?start=" + start + "&count=" + count);
    } catch (e) {
      $("pages").innerHTML = '<p class="rd-empty">' + esc((e as Error).message) + "</p>";
      return;
    }
    start = data.start;
    history.replaceState(null, "", location.pathname + "?page=" + start + location.hash);
    const unit = data.page_kind === "location" ? L.location : L.page;
    document.title = data.title + " · " + L.reader;
    if (cfg.backUrl) $("back").innerHTML = '<a href="' + esc(fill(cfg.backUrl, { id })) + '">← ' + esc(data.title) + "</a>";
    $("title").textContent = data.title;
    const range = say(data.page_kind === "location" ? L.locationRange : L.pageRange, { start: data.start, end: data.end, count: data.page_count });
    $("sub").textContent = [data.authors.join(", "), range, data.page_kind === "location" ? L.locationNote : ""].filter(Boolean).join(" · ");
    $<HTMLInputElement>("goto").value = String(start);
    $<HTMLButtonElement>("prev").disabled = start <= 1;
    $<HTMLButtonElement>("next").disabled = data.end >= data.page_count;
    const sections = $<HTMLSelectElement>("chapter");
    if (sections.options.length <= 1) {
      sections.insertAdjacentHTML("beforeend", data.outline.map((o) => '<option value="' + o.page + '">' + (o.level ? "  " : "") + esc(o.title) + "</option>").join(""));
      sections.hidden = !data.outline.length;
    }
    suggestTags(data.quote_tags ?? []);
    $("hint").textContent = data.quotes_error ? L.quotesNotShown + " " + data.quotes_error : hint();
    $("pages").innerHTML = data.pages.map((p) => '<section class="rd-pg" data-page="' + p.page + '"><h2>' + esc(unit) + " " + p.page +
      (p.label ? " · " + esc(L.printed) + " " + esc(p.label) : "") + (p.section ? " · " + esc(p.section) : "") +
      '</h2><div class="rd-text">' + highlighted(p) + "</div></section>").join("");
    const target = location.hash && document.querySelector(location.hash);
    if (target) target.scrollIntoView({ block: "center" }); else window.scrollTo(0, 0);
  }
  function go(page: number) { closeQuote(); start = Math.max(1, page); location.hash = ""; void load(); }
  $<HTMLButtonElement>("prev").addEventListener("click", () => go(start - cfg.pageSize));
  $<HTMLButtonElement>("next").addEventListener("click", () => go(start + cfg.pageSize));
  $<HTMLInputElement>("goto").addEventListener("change", (e) => go(Number((e.target as HTMLInputElement).value) || 1));
  $<HTMLSelectElement>("chapter").addEventListener("change", (e) => { const v = (e.target as HTMLSelectElement).value; if (v) go(Number(v)); });
  $("pages").addEventListener("click", (e) => {
    const m = (e.target as HTMLElement).closest("mark[data-quote]") as HTMLElement | null;
    if (m && !String(window.getSelection())) choose(m);
  });
  $("pages").addEventListener("keydown", (e) => {
    const m = (e.target as HTMLElement).closest("mark[data-quote]") as HTMLElement | null;
    if (m && e.key === "Enter") choose(m);
  });
  /** A highlight clicked: its bar, for someone who may move its ends; else the quote's own page. */
  function choose(m: HTMLElement) {
    const q = data.quotes.find((x) => String(x.id) === m.dataset.quote);
    if (q && canAdjust()) showQuote(q);
    else if (m.dataset.href) location.href = m.dataset.href;
  }

  // --- Select to save: only where the host gives a save URL ------------------------------------------

  function drawTags() {
    $("tagchips").innerHTML = tags.map((t) => '<span class="rd-chip">' + esc(t) +
      (canWrite ? '<button type="button" data-untag="' + esc(t) + '" aria-label="' + esc(say(L.removeTag, { tag: t })) + '">×</button>' : "") + "</span>").join("");
  }
  function addTags() {
    const input = $<HTMLInputElement>("tagin");
    for (const raw of input.value.split(",")) {
      const t = raw.trim();
      if (t && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    }
    input.value = "";
    drawTags();
  }
  function suggestTags(list: string[]) {
    const known = new Set(Array.from($<HTMLDataListElement>("usedtags").options, (o) => o.value));
    for (const t of list) if (!known.has(t)) { known.add(t); $("usedtags").insertAdjacentHTML("beforeend", '<option value="' + esc(t) + '">'); }
  }
  function closeBar() {
    $("savebar").style.display = "none";
    selection = null;
    window.getSelection()?.removeAllRanges();
  }

  // --- A highlight's bar: open the quote, or move its ends -------------------------------------------

  type Pos = { page: number; at: number };
  type End = "start" | "end";
  const ENDS: End[] = ["start", "end"];
  let adjusting: { q: ReaderQuote; start: Pos; end: Pos; was: string; stops: Record<End, Pos[]>; sent?: { where: string; request_id: string } } | null = null;
  let drag: { which: End; x: number; y: number; dx: number; dy: number } | null = null;
  const order = (a: Pos, b: Pos) => a.page - b.page || a.at - b.at;
  const handle = (which: End) => $("h" + which);
  const pageEl = (page: number) => document.querySelector('.rd-pg[data-page="' + page + '"] .rd-text') as HTMLElement | null;
  const quoteStart = (q: ReaderQuote): Pos => ({ page: q.start_page, at: q.start_offset });
  const quoteEnd = (q: ReaderQuote): Pos => ({ page: q.end_page, at: q.end_offset });

  /** The text between two places, joined across pages as the stored text is. */
  function passage(a: Pos, b: Pos) {
    let out = "";
    for (const p of data.pages) {
      if (p.page < a.page || p.page > b.page) continue;
      out += (p.page > a.page ? p.separator_before ?? "\n" : "") + p.text.slice(p.page === a.page ? a.at : 0, p.page === b.page ? b.at : undefined);
    }
    return out;
  }

  /** A selection's words and the page they start on: the pages' text only, joined as passage() joins it, without the headings between. */
  function selected(range: Range): { text: string; page: number } | null {
    let text = "", page = 0;
    for (const p of data.pages) {
      const el = pageEl(p.page);
      if (!el || !range.intersectsNode(el)) continue;
      const part = document.createRange();
      part.selectNodeContents(el);
      if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
      if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
      const words = part.toString();
      if (!page && !words.trim()) continue;
      text += (page ? p.separator_before ?? "\n" : "") + words;
      page ||= p.page;
    }
    return page ? { text: text.trim(), page } : null;
  }

  /** Where a quote may start or end: at a word, with or without the punctuation around it. */
  function wordStops(): Record<End, Pos[]> {
    const out: Record<End, Pos[]> = { start: [], end: [] };
    // A word's letters, with an apostrophe or hyphen inside it, or a hyphen that breaks it across lines.
    const word = /[\p{L}\p{M}\p{N}]+(?:(?:['’‐-]|[-‐\u00ad]\s*\n\s*)[\p{L}\p{M}\p{N}]+)*/gu;
    const mark = /[^\s\p{L}\p{M}\p{N}]/u;
    for (const p of data.pages) {
      const starts = new Set<number>(), ends = new Set<number>();
      for (const m of p.text.matchAll(word)) {
        let s = m.index, e = s + m[0].length;
        starts.add(s);
        ends.add(e);
        while (s > 0 && mark.test(p.text[s - 1])) s--;
        while (e < p.text.length && mark.test(p.text[e])) e++;
        starts.add(s);
        ends.add(e);
      }
      const sorted = (set: Set<number>) => Array.from(set).sort((a, b) => a - b).map((at) => ({ page: p.page, at }));
      out.start.push(...sorted(starts));
      out.end.push(...sorted(ends));
    }
    return out;
  }

  function showQuote(q: ReaderQuote) {
    closeBar();
    const pub = data.public_site !== undefined || q.public !== undefined ? publicLabel(q.public, data.public_site) : null;
    $("qbname").textContent = say(L.quote, { id: q.id });
    $("qbinfo").textContent = [pub?.text, q.comment, q.tags.join(", ")].filter(Boolean).join(" · ");
    const href = quoteHref(q);
    $("qbopen").hidden = !href;
    if (href) $<HTMLAnchorElement>("qbopen").href = href;
    $("qbadjust").hidden = Boolean(q.not_adjustable);
    $("qbadjust").dataset.quote = String(q.id);
    $("qbsave").hidden = $("qbtext").hidden = true;
    $("qbclose").textContent = L.close;
    $("qbmsg").textContent = q.not_adjustable ? say(L.notAdjustable, { reason: q.not_adjustable }) : "";
    $("quotebar").style.display = "block";
  }
  function closeQuote() {
    if (!cfg.adjustUrl) return;
    $("quotebar").style.display = "none";
    if (!adjusting) return;
    adjusting = drag = null;
    for (const which of ENDS) handle(which).hidden = true;
    for (const p of data.pages) { const el = pageEl(p.page); if (el) el.innerHTML = highlighted(p); }
  }

  async function startAdjust(id: string) {
    const find = () => data.quotes.find((x) => String(x.id) === id);
    let q = find();
    if (!q) return;
    // A page on either side of it, so an end can be moved onto one: more pages than usual, for a quote that fills them.
    if ((q.start_page <= data.start && data.start > 1) || (q.end_page >= data.end && data.end < data.page_count)) {
      start = Math.max(1, q.start_page - 1);
      history.replaceState(null, "", location.pathname + location.search + "#rd-quote-" + id);
      await load(Math.max(cfg.pageSize, q.end_page + 1 - start + 1));
      q = find();
    }
    if (!q || q.start_page < data.start || q.end_page > data.end || $("quotebar").style.display !== "block") return;
    const [from, to] = [quoteStart(q), quoteEnd(q)];
    adjusting = { q, start: from, end: to, was: passage(from, to), stops: wordStops() };
    $("qbadjust").hidden = $("qbopen").hidden = true;
    $("qbsave").hidden = $("qbtext").hidden = false;
    $("qbclose").textContent = L.cancel;
    $("qbinfo").textContent = L.adjustHint;
    for (const which of ENDS) handle(which).hidden = false;
    drawAdjusting();
    handle("end").focus({ preventScroll: true });
  }

  /** Redraws the passage between the ends, puts the handles on it, and says what saving it would do. */
  function drawAdjusting() {
    if (!adjusting) return;
    const { q, start: a, end: b } = adjusting;
    for (const p of data.pages) {
      const el = pageEl(p.page);
      if (!el) continue;
      const s = p.page < a.page ? p.text.length : p.page === a.page ? a.at : 0;
      const e = p.page > b.page ? 0 : p.page === b.page ? b.at : p.text.length;
      // Text nodes, not HTML, so a place in the page's text is the same place in the element's.
      if (s >= e) { el.replaceChildren(p.text); continue; }
      const m = document.createElement("mark");
      m.className = "rd-adjusting";
      m.textContent = p.text.slice(s, e);
      el.replaceChildren(p.text.slice(0, s), m, p.text.slice(e));
    }
    const text = passage(a, b).trim();
    const moved = order(a, quoteStart(q)) !== 0 || order(b, quoteEnd(q)) !== 0;
    const tooLong = text.length > cfg.maxQuote;
    $("qbtext").textContent = text.length > 600 ? text.slice(0, 300) + " … " + text.slice(-300) : text;
    $("qbmsg").textContent = tooLong ? say(L.tooLong, { max: cfg.maxQuote.toLocaleString() })
      : order(a, quoteStart(q)) > 0 || order(b, quoteEnd(q)) < 0 ? L.dropsWords : "";
    $<HTMLButtonElement>("qbsave").disabled = !moved || tooLong;
    for (const which of ENDS) {
      const list = adjusting.stops[which];
      const i = list.findIndex((x) => order(x, adjusting![which]) >= 0);
      handle(which).setAttribute("aria-valuemin", "0");
      handle(which).setAttribute("aria-valuemax", String(Math.max(0, list.length - 1)));
      handle(which).setAttribute("aria-valuenow", String(i < 0 ? list.length - 1 : i));
      handle(which).setAttribute("aria-valuetext", (which === "start" ? text.split(/\s+/).slice(0, 4) : text.split(/\s+/).slice(-4)).join(" "));
    }
    placeHandles();
  }

  /** Where an end is on the screen: the edge of its first or last letter. */
  function endBox(which: End): { x: number; top: number; height: number } | null {
    if (!adjusting) return null;
    const pos = adjusting[which];
    const el = pageEl(pos.page);
    if (!el) return null;
    const letter = which === "start" ? pos.at : pos.at - 1;
    const walk = document.createTreeWalker(el, 4 /* text */);
    let before = 0;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const length = n.nodeValue!.length;
      if (letter < before + length) {
        const r = document.createRange();
        r.setStart(n, letter - before);
        r.setEnd(n, letter - before + 1);
        const rects = r.getClientRects ? Array.from(r.getClientRects()) : [];
        const box = which === "start" ? rects[0] : rects[rects.length - 1];
        return box ? { x: which === "start" ? box.left : box.right, top: box.top, height: box.height } : null;
      }
      before += length;
    }
    return null;
  }
  function placeHandles() {
    const KNOB = 14;
    const origin = $("pages").parentElement!.getBoundingClientRect();
    for (const which of ENDS) {
      const box = endBox(which);
      if (!box) continue;
      const h = handle(which);
      h.style.left = box.x - origin.left + "px";
      h.style.top = box.top - origin.top - (which === "start" ? KNOB : 0) + "px";
      h.style.height = box.height + KNOB + "px";
    }
  }

  /** Moves an end to a place, or the nearest the other end allows. */
  function setEnd(which: End, pos: Pos) {
    if (!adjusting) return;
    const { start: a, end: b, stops } = adjusting;
    const allowed = stops[which].filter((x) => (which === "start" ? order(x, b) < 0 : order(x, a) > 0));
    if (!allowed.length) return;
    const here = allowed.filter((x) => x.page === pos.page);
    let to: Pos;
    if (here.length) to = here.reduce((x, y) => (Math.abs(y.at - pos.at) < Math.abs(x.at - pos.at) ? y : x));
    else to = order(pos, allowed[0]) < 0 ? allowed[0] : allowed.filter((x) => order(x, pos) < 0).pop()!;
    if (order(to, adjusting[which]) === 0) return;
    adjusting[which] = to;
    drawAdjusting();
  }
  function stepEnd(which: End, forward: boolean) {
    if (!adjusting) return;
    const now = adjusting[which];
    const next = forward ? adjusting.stops[which].find((x) => order(x, now) > 0) : adjusting.stops[which].filter((x) => order(x, now) < 0).pop();
    if (next) setEnd(which, next);
  }

  /** The place in the pages' text at a point on the screen, or null where there's no page text. */
  function placeAt(x: number, y: number): Pos | null {
    const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null };
    // The handles are drawn over the text, so they're out of the way while it's asked.
    for (const which of ENDS) handle(which).style.pointerEvents = "none";
    const caret = d.caretPositionFromPoint?.(x, y);
    const range = caret ? null : d.caretRangeFromPoint?.(x, y);
    for (const which of ENDS) handle(which).style.pointerEvents = "";
    const node = caret ? caret.offsetNode : range?.startContainer;
    const el = (node && (node.nodeType === 1 ? node as Element : node.parentElement))?.closest(".rd-text");
    if (!node || !el) return null;
    const upTo = document.createRange();
    upTo.setStart(el, 0);
    upTo.setEnd(node, caret ? caret.offset : range!.startOffset);
    return { page: Number((el.closest(".rd-pg") as HTMLElement).dataset.page), at: upTo.toString().length };
  }
  function follow() {
    if (!drag || !adjusting) return;
    // Beside the text counts as its edge.
    const box = pageEl(adjusting[drag.which].page)?.getBoundingClientRect();
    const x = drag.x - drag.dx;
    const pos = placeAt(box ? Math.min(Math.max(x, box.left + 1), box.right - 1) : x, drag.y - drag.dy);
    if (pos) setEnd(drag.which, pos);
  }
  /** Scrolls while a handle is held near the top of the window, or near the bar. */
  function scrollAtEdge() {
    if (!drag) return;
    const by = drag.y < 60 ? -8 : drag.y > $("quotebar").getBoundingClientRect().top - 24 ? 8 : 0;
    if (by) { window.scrollBy(0, by); follow(); }
    requestAnimationFrame(scrollAtEdge);
  }

  async function saveEnds() {
    if (!adjusting || !cfg.adjustUrl || $<HTMLButtonElement>("qbsave").disabled) return;
    const { q, start: a, end: b, was } = adjusting;
    const where = [a.page, a.at, b.page, b.at].join(":");
    // One request id per place, so a retry saves once.
    if (adjusting.sent?.where !== where) adjusting.sent = { where, request_id: "adjust-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) };
    const body: ReaderAdjustRequest = {
      text: passage(a, b).trim(), was, at: { start_page: a.page, start_offset: a.at, end_page: b.page, end_offset: b.at }, request_id: adjusting.sent.request_id,
    };
    $<HTMLButtonElement>("qbsave").disabled = true;
    try {
      const out = await request<ReaderSaveResponse>(fill(cfg.adjustUrl, { id, quote: String(q.id) }), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!out.saved && !out.already) throw new Error((out.reason ?? "") + (out.closest?.length ? " " + say(L.closest, { pages: out.closest.map((c) => c.page).join(", ") }) : ""));
      closeQuote();
      // "already": the quote had these words, or a retry's first try saved them.
      toast(say(out.saved ? L.adjusted : L.alreadyAdjusted, { id: q.id }) + (out.warnings?.length ? " " + out.warnings.join(" ") : ""));
      history.replaceState(null, "", location.pathname + location.search + "#rd-quote-" + q.id);
      void load();
    } catch (e) {
      $("qbmsg").textContent = (e as Error).message;
      $<HTMLButtonElement>("qbsave").disabled = false;
    }
  }

  if (cfg.adjustUrl) {
    $("qbadjust").addEventListener("click", () => void startAdjust($("qbadjust").dataset.quote!));
    $("qbsave").addEventListener("click", () => void saveEnds());
    $("qbclose").addEventListener("click", closeQuote);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("quotebar").style.display === "block") closeQuote(); });
    window.addEventListener("resize", placeHandles);
    for (const which of ENDS) {
      const h = handle(which);
      h.addEventListener("mousedown", (e) => e.preventDefault());
      h.addEventListener("pointerdown", (e) => {
        const box = endBox(which);
        if (!adjusting || e.button || !box) return;
        e.preventDefault();
        h.focus({ preventScroll: true });
        h.setPointerCapture(e.pointerId);
        // The end stays where it is under the pointer, which holds its knob, above or below the line.
        drag = { which, x: e.clientX, y: e.clientY, dx: e.clientX - box.x, dy: e.clientY - (box.top + box.height / 2) };
        requestAnimationFrame(scrollAtEdge);
      });
      h.addEventListener("pointermove", (e) => {
        if (drag?.which !== which) return;
        drag.x = e.clientX;
        drag.y = e.clientY;
        follow();
      });
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) h.addEventListener(type, () => { drag = null; });
      h.addEventListener("keydown", (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowUp") stepEnd(which, false);
        else if (e.key === "ArrowRight" || e.key === "ArrowDown") stepEnd(which, true);
        else if (e.key === "Enter") void saveEnds();
        else return;
        e.preventDefault();
      });
    }
  }

  if (cfg.saveUrl) {
    const saveUrl = cfg.saveUrl;
    $("tags").addEventListener("click", (e) => {
      const el = e.target as HTMLElement;
      if (el.dataset.untag) { tags = tags.filter((x) => x !== el.dataset.untag); drawTags(); }
      else if (el.closest("#rd-tagadd button")) addTags();
    });
    $<HTMLInputElement>("tagin").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addTags(); } });
    // Select text in the pages, then save it: the server checks it against the document, as it does for agents.
    document.addEventListener("selectionchange", () => {
      if (adjusting) return;
      const sel = window.getSelection();
      const el = (n: Node | null | undefined) => (n ? (n.nodeType === 1 ? n as Element : n.parentElement) : null);
      const a = el(sel?.anchorNode)?.closest(".rd-pg") as HTMLElement | null, b = el(sel?.focusNode)?.closest(".rd-pg") as HTMLElement | null;
      if (!sel || !sel.rangeCount || !a || !b) return;
      const chosen = selected(sel.getRangeAt(0));
      if (!chosen) return;
      const { text, page } = chosen;
      // One request id per selection, so saving it twice (a retry, a double press) saves one quote; the same words
      // selected somewhere else, or again once the bar has closed, are a new selection with a new id.
      const where = page + ":" + Math.min(sel.anchorOffset, sel.focusOffset) + ":" + text;
      // The same selection again (browsers repeat the event) leaves the bar as it is, with any message from a save.
      if (selection && selection.where === where) return;
      selection = { text, page, where, request_id: "reader-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) };
      $("selected").textContent = text.length > 600 ? text.slice(0, 600) + "…" : text;
      const tooLong = text.length > cfg.maxQuote;
      $("qmsg").textContent = tooLong ? say(L.tooLong, { max: cfg.maxQuote.toLocaleString() }) : canWrite ? "" : L.signIn;
      $<HTMLButtonElement>("qsave").disabled = !canWrite || tooLong;
      closeQuote();
      $("savebar").style.display = "block";
    });
    $("qcancel").addEventListener("click", closeBar);
    $<HTMLButtonElement>("qsave").addEventListener("click", async () => {
      if (!selection) return;
      addTags();
      try {
        const out = await request<ReaderSaveResponse>(fill(saveUrl, { id }), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: selection.text, page: selection.page, comment: $<HTMLInputElement>("qnote").value, tags, request_id: selection.request_id }),
        });
        if (!out.saved && !out.already) {
          $("qmsg").textContent = (out.reason ?? "") + (out.closest?.length ? " " + say(L.closest, { pages: out.closest.map((c) => c.page).join(", ") }) : "");
          return;
        }
        toast(out.already ? say(L.alreadySaved, { id: out.quote!.id }) : say(L.saved, { id: out.quote!.id }) + (out.warnings?.length ? " " + out.warnings.join(" ") : ""));
        $<HTMLInputElement>("qnote").value = "";
        tags = [];
        drawTags();
        closeBar();
        void load();
      } catch (e) {
        $("qmsg").textContent = (e as Error).message;
      }
    });
  }

  const who: Promise<{ can_write?: boolean }> = cfg.saveUrl && cfg.whoamiUrl
    ? fetch(cfg.whoamiUrl).then((r) => r.json()).catch(() => ({ can_write: false }))
    : Promise.resolve({ can_write: Boolean(cfg.saveUrl) });
  void who.then((me) => {
    canWrite = Boolean(me.can_write);
    $("hint").textContent = hint();
    $<HTMLInputElement>("tagin").disabled = !canWrite;
    void load();
  });
}
