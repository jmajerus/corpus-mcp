/**
 * The Reader's browser code. It is sent to the page as this function's source (readerClient.toString()),
 * so it must stand alone: no imports, nothing from outside the function, and only what browsers run as
 * written (TypeScript's types are all the compiler removes at this target). It runs inside its own
 * function scope, so it can't clash with the host page's scripts.
 */
import type { publicLabel as PublicLabel } from "./public.js";
import type { ClientConfig, ReaderPagesResponse, ReaderQuote, ReaderSaveResponse } from "./types.js";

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
      out += esc(p.text.slice(at, r.s)) + '<mark id="rd-quote-' + esc(r.q.id) + '"' + (r.pub?.isPublic ? ' class="rd-public"' : "") + (href ? ' data-href="' + esc(href) + '"' : "") + ' title="' + esc(r.title) + '">' + esc(p.text.slice(r.s, r.e)) + "</mark>";
      at = r.e;
    }
    return out + esc(p.text.slice(at));
  }

  async function load() {
    try {
      data = await request<ReaderPagesResponse>(fill(cfg.pagesUrl, { id }) + "?start=" + start + "&count=" + cfg.pageSize);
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
  function go(page: number) { start = Math.max(1, page); location.hash = ""; void load(); }
  $<HTMLButtonElement>("prev").addEventListener("click", () => go(start - cfg.pageSize));
  $<HTMLButtonElement>("next").addEventListener("click", () => go(start + cfg.pageSize));
  $<HTMLInputElement>("goto").addEventListener("change", (e) => go(Number((e.target as HTMLInputElement).value) || 1));
  $<HTMLSelectElement>("chapter").addEventListener("change", (e) => { const v = (e.target as HTMLSelectElement).value; if (v) go(Number(v)); });
  $("pages").addEventListener("click", (e) => {
    const m = (e.target as HTMLElement).closest("mark[data-href]") as HTMLElement | null;
    if (m && !String(window.getSelection())) location.href = m.dataset.href!;
  });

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
      const sel = window.getSelection();
      const text = String(sel || "").trim();
      const el = (n: Node | null | undefined) => (n ? (n.nodeType === 1 ? n as Element : n.parentElement) : null);
      const a = el(sel?.anchorNode)?.closest(".rd-pg") as HTMLElement | null, b = el(sel?.focusNode)?.closest(".rd-pg") as HTMLElement | null;
      if (!sel || !text || !a || !b) return;
      // One request id per selection, so saving it twice (a retry, a double press) saves one quote; the same words
      // selected somewhere else, or again once the bar has closed, are a new selection with a new id.
      const page = Math.min(Number(a.dataset.page), Number(b.dataset.page));
      const where = page + ":" + Math.min(sel.anchorOffset, sel.focusOffset) + ":" + text;
      // The same selection again (browsers repeat the event) leaves the bar as it is, with any message from a save.
      if (selection && selection.where === where) return;
      selection = { text, page, where, request_id: "reader-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) };
      $("selected").textContent = text.length > 600 ? text.slice(0, 600) + "…" : text;
      const tooLong = text.length > cfg.maxQuote;
      $("qmsg").textContent = tooLong ? say(L.tooLong, { max: cfg.maxQuote.toLocaleString() }) : canWrite ? "" : L.signIn;
      $<HTMLButtonElement>("qsave").disabled = !canWrite || tooLong;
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
