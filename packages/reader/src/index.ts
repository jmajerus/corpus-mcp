import { readerClient } from "./client.js";
import { publicLabel } from "./public.js";
import { type ClientConfig, DEFAULT_LABELS, type ReaderOptions } from "./types.js";

export * from "./types.js";
export * from "./public.js";

/**
 * The Reader as parts for a host page's own frame: its CSS, body, and script. The page is the same for
 * every document; the script reads the document's id from the URL (options.path) and loads its pages from
 * the host's pages URL. Colours come from the host's CSS variables (--surface, --border, --bar, --muted,
 * --text, --bg) when it has them.
 */
export function readerParts(options: ReaderOptions): { title: string; css: string; body: string; script: string } {
  const labels = { ...DEFAULT_LABELS, ...options.labels };
  const config: ClientConfig = {
    path: options.path, pagesUrl: options.pagesUrl, pageSize: options.pageSize ?? 4, maxQuote: options.maxQuote ?? 2000, labels,
    ...(options.backUrl ? { backUrl: options.backUrl } : {}),
    ...(options.saveUrl ? { saveUrl: options.saveUrl } : {}),
    ...(options.saveUrl && options.adjustUrl ? { adjustUrl: options.adjustUrl } : {}),
    ...(options.quoteUrl ? { quoteUrl: options.quoteUrl } : {}),
    ...(options.whoamiUrl ? { whoamiUrl: options.whoamiUrl } : {}),
  };
  const e = escapeHtml;
  const saveBar = options.saveUrl ? `
<div class="rd-savebar" id="rd-savebar" role="dialog" aria-label="${e(labels.saveQuote)}"><div class="rd-inner">
  <div class="rd-sel" id="rd-selected"></div>
  <div class="rd-row"><input type="text" id="rd-qnote" placeholder="${e(labels.note)}" aria-label="${e(labels.note)}"></div>
  <div class="rd-row"><span class="rd-note">${e(labels.tags)}</span><div id="rd-tags"><span id="rd-tagchips"></span><span class="rd-tagadd" id="rd-tagadd"><input type="text" id="rd-tagin" list="rd-usedtags" placeholder="${e(labels.addTag)}" aria-label="${e(labels.addTag)}"><button type="button">${e(labels.add)}</button></span></div></div>
  <div class="rd-row"><button type="button" class="primary" id="rd-qsave">${e(labels.saveQuote)}</button><button type="button" id="rd-qcancel">${e(labels.cancel)}</button><span class="rd-note" id="rd-qmsg"></span></div>
</div></div>
<datalist id="rd-usedtags"></datalist>` : `
<input type="hidden" id="rd-tagin"><datalist id="rd-usedtags"></datalist>`;
  const quoteBar = options.saveUrl && options.adjustUrl ? `
<div class="rd-handle rd-from" id="rd-hstart" role="slider" tabindex="0" aria-label="${e(labels.startHandle)}" hidden></div>
<div class="rd-handle rd-to" id="rd-hend" role="slider" tabindex="0" aria-label="${e(labels.endHandle)}" hidden></div>
<div class="rd-savebar" id="rd-quotebar" role="dialog" aria-labelledby="rd-qbname"><div class="rd-inner">
  <div class="rd-row"><strong id="rd-qbname"></strong><span class="rd-note" id="rd-qbinfo"></span></div>
  <div class="rd-sel" id="rd-qbtext" hidden></div>
  <div class="rd-row"><a id="rd-qbopen">${e(labels.openQuote)}</a><button type="button" id="rd-qbadjust">${e(labels.adjust)}</button><button type="button" class="primary" id="rd-qbsave" hidden>${e(labels.saveEnds)}</button><button type="button" id="rd-qbclose">${e(labels.close)}</button><span class="rd-note" id="rd-qbmsg" role="status"></span></div>
</div></div>` : "";
  return {
    title: labels.reader,
    css: CSS,
    body: `
<div class="rd">
<p id="rd-back"></p>
<h1 id="rd-title">${e(labels.reader)}</h1>
<p class="rd-sub" id="rd-sub"></p>
<div class="rd-bar">
  <button type="button" id="rd-prev">${e(labels.previous)}</button>
  <label class="rd-note">${e(labels.goTo)} <input type="text" id="rd-goto" inputmode="numeric" aria-label="${e(labels.goTo)}"></label>
  <select id="rd-chapter" aria-label="${e(labels.sections)}"><option value="">${e(labels.sections)}</option></select>
  <button type="button" id="rd-next">${e(labels.next)}</button>
  <span class="rd-note" id="rd-hint"></span>
</div>
<div id="rd-pages"></div>${saveBar}${quoteBar}
<div id="rd-toast" class="rd-toast" role="status" aria-live="polite"></div>
</div>`,
    // The options go in as JSON, with "<" escaped so no value can close the script element.
    script: `(${readerClient.toString()})(${JSON.stringify(config).replace(/</g, "\\u003c")}, ${publicLabel.toString()});`,
  };
}

/** The Reader as a whole page, for a host without a frame of its own. */
export function readerHtml(options: ReaderOptions & { head?: string }): string {
  const parts = readerParts(options);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(parts.title)}</title>
${options.head ?? ""}
<style>${STANDALONE_CSS}${parts.css}</style>
</head>
<body>
<main>${parts.body}</main>
<script>${parts.script}</script>
</body>
</html>
`;
}

/**
 * The range a pages request asks for, clamped: `start` from 1 to the page count, `count` from 1 to `max`.
 * For the host's pages handler, from its ?start= and ?count= parameters.
 */
export function readerRange(pageCount: number, start: unknown, count: unknown, max = 12): { start: number; end: number } {
  const s = Math.min(Math.max(Math.trunc(Number(start)) || 1, 1), Math.max(pageCount, 1));
  const n = Math.min(Math.max(Math.trunc(Number(count)) || 4, 1), max);
  return { start: s, end: Math.min(s + n - 1, pageCount) };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const CSS = `
.rd { position: relative; }
.rd [hidden] { display: none !important; }
.rd-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 10px 0 14px; }
.rd-bar input { width: 80px; }
.rd-bar select { max-width: 340px; }
.rd-sub, .rd-note { color: var(--muted, #666); }
.rd-note { font-size: 0.88rem; }
.rd-pg { background: var(--surface, #fff); border: 1px solid var(--border, #ddd); border-radius: 10px; padding: 14px 18px; margin-bottom: 12px; }
.rd-pg h2 { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted, #666); margin: 0 0 8px; font-weight: 600; }
.rd-text { white-space: pre-wrap; font-size: 1rem; line-height: 1.65; max-width: 72ch; }
.rd mark { background: color-mix(in srgb, var(--bar, #2f6fdf) 22%, transparent); color: inherit; border-radius: 2px; }
.rd mark[data-href], .rd mark[tabindex] { cursor: pointer; }
/* The quote whose ends are being moved, and their handles: a bar at each end of it, with a knob to take hold of. */
.rd mark.rd-adjusting { background: color-mix(in srgb, var(--bar, #2f6fdf) 34%, transparent); }
.rd-handle { position: absolute; width: 30px; margin-left: -15px; z-index: 4; cursor: ew-resize; touch-action: none; user-select: none; -webkit-user-select: none; }
.rd-handle::before { content: ""; position: absolute; left: 14px; width: 2px; top: 0; bottom: 0; background: var(--bar, #2f6fdf); }
.rd-handle::after { content: ""; position: absolute; left: 8px; width: 14px; height: 14px; border-radius: 50%; background: var(--bar, #2f6fdf); }
.rd-from::after { top: 0; } .rd-to::after { bottom: 0; }
/* On a phone the bar leaves room for the text, where the same words are highlighted. */
@media (max-width: 640px) { .rd #rd-qbtext { display: none; } #rd-quotebar .rd-inner { gap: 4px; } }
.rd-handle:focus-visible { outline: 2px solid var(--bar, #2f6fdf); border-radius: 6px; }
/* A quote on the public site: an outline beside the highlight, and the words in its title. */
.rd mark.rd-public { outline: 1.5px solid color-mix(in srgb, var(--bar, #2f6fdf) 70%, transparent); outline-offset: 1px; }
.rd-empty { text-align: center; color: var(--muted, #666); padding: 28px 0; }
.rd-savebar { position: fixed; left: 0; right: 0; bottom: 0; background: var(--surface, #fff); border-top: 1px solid var(--border, #ddd); box-shadow: 0 -4px 16px rgba(0,0,0,0.12); padding: 12px 16px; display: none; z-index: 5; }
.rd-inner { max-width: 1200px; margin: 0 auto; display: grid; gap: 8px; }
.rd-sel { max-height: 90px; overflow: auto; font-size: 0.9rem; border-left: 3px solid var(--bar, #2f6fdf); padding-left: 10px; white-space: pre-wrap; }
.rd-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.rd-row > input { flex: 1; min-width: 160px; }
.rd-chip { display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--border, #ddd); border-radius: 999px; padding: 1px 8px; margin-right: 4px; font-size: 0.85rem; color: var(--muted, #666); }
.rd-chip button { border: 0; background: none; padding: 0; cursor: pointer; color: inherit; }
.rd-tagadd { display: inline-flex; gap: 6px; margin-left: 4px; } .rd-tagadd input { width: 230px; }
.rd-toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); background: var(--text, #222); color: var(--bg, #fff); padding: 8px 14px; border-radius: 8px; font-size: 0.9rem; display: none; z-index: 10; max-width: 90vw; }
`;

const STANDALONE_CSS = `
:root { color-scheme: light dark; --bg: #f6f7f9; --surface: #fff; --text: #1d2330; --muted: #5d6677; --border: #d9dde5; --bar: #2f6fdf; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171c; --surface: #1d2129; --text: #e6e9ef; --muted: #9aa3b2; --border: #323844; --bar: #6b9cff; } }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 1200px; margin: 0 auto; padding: 16px 20px 120px; }
h1 { font-size: 1.4rem; margin: 4px 0; }
a { color: var(--bar); }
button, input, select { font: inherit; }
`;
