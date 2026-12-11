/**
 * Covers for books whose cover would be a plain title page. Calibre makes a PDF's cover from its first
 * page; many open textbooks (Pressbooks, LaTeX) start with a white page of text and keep their cover art
 * on the publisher's site instead. A cover is found, in order, from an image saved next to the book in the
 * intake folder, then from the Open Textbook Library (src/otl.ts).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import type { BookFormat } from "./extract.js";
import { type OtlBook, matchOtl, otlCatalogue, otlFetch, otlUrl, titleKey } from "./otl.js";
import { pdfWorkers } from "./pdf-runner.js";
import { type PdfTask, runPdfTask, type Thumbnail } from "./pdf-tasks.js";

export interface CoverLook {
  /** Spread and strength of colour; below GREYSCALE_COVER an image reads as black and white. */
  colour: number;
  /** Mean luminance, 0 (black) to 255 (white). */
  light: number;
}

/** Below this a cover reads as black and white. */
export const GREYSCALE_COVER = 5;
/** A greyscale cover at least this light is a page of text on white, not cover art. */
export const PLAIN_LIGHT = 190;

export const isPlainCover = (look: CoverLook) => look.colour < GREYSCALE_COVER && look.light >= PLAIN_LIGHT;

/** How colourful and how light an image is, sampled on a grid of about 40,000 points. */
export function pixmapLook(source: mupdf.Pixmap): CoverLook {
  let pix = source;
  const colours = () => pix.getNumberOfComponents() - (pix.getAlpha() ? 1 : 0);
  if (colours() !== 1 && colours() !== 3) pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB);
  const grey = colours() === 1;
  const w = pix.getWidth(), h = pix.getHeight(), n = pix.getNumberOfComponents(), stride = pix.getStride(), px = pix.getPixels();
  const step = Math.max(1, Math.round(Math.sqrt((w * h) / 40000)));
  let k = 0, light = 0, srg = 0, syb = 0, qrg = 0, qyb = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    const o = y * stride + x * n;
    if (grey) { light += px[o]; k++; continue; }
    const r = px[o], g = px[o + 1], b = px[o + 2];
    light += 0.299 * r + 0.587 * g + 0.114 * b;
    const rg = r - g, yb = (r + g) / 2 - b;
    srg += rg; syb += yb; qrg += rg * rg; qyb += yb * yb; k++;
  }
  if (!k) return { colour: 0, light: 255 };
  if (grey) return { colour: 0, light: light / k };
  const mrg = srg / k, myb = syb / k;
  const colour = Math.sqrt(Math.max(0, qrg / k - mrg * mrg) + Math.max(0, qyb / k - myb * myb)) + 0.3 * Math.hypot(mrg, myb);
  return { colour, light: light / k };
}

/** The look of an image file's bytes, or null if MuPDF can't read it. */
export function imageLook(bytes: Uint8Array): CoverLook | null {
  try {
    return pixmapLook(new mupdf.Image(bytes).toPixmap());
  } catch {
    return null;
  }
}

const looks = new Map<string, CoverLook | null>();

/**
 * The look of a book's first page, as Calibre would make its cover, or of an image file (Calibre's
 * cover.jpg). Decoded on the PDF worker when there is one; cached by file identity.
 */
export async function firstPageLook(file: string, format: BookFormat | "image"): Promise<CoverLook | null> {
  let stamp: string;
  try { const st = fs.statSync(file); stamp = `${format}|${file}|${st.size}|${st.mtimeMs}`; } catch { return null; }
  if (looks.has(stamp)) return looks.get(stamp)!;
  const look = await renderLook(file, format);
  looks.set(stamp, look);
  return look;
}

async function renderLook(file: string, format: BookFormat | "image"): Promise<CoverLook | null> {
  const task: PdfTask = { kind: "thumb", file, format, width: 200 };
  try {
    const workers = pdfWorkers();
    const thumb = workers ? await workers.render.run<Thumbnail>(task) : (runPdfTask(task) as Thumbnail);
    return imageLook(Buffer.from(thumb.jpeg, "base64"));
  } catch {
    return null;
  }
}

const MAX_COVER_BYTES = 10 * 1024 * 1024;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;

export interface FoundCover {
  source: "intake" | "otl";
  /** What the cover is: the image's file name, or the OTL entry's title. */
  label: string;
  /** The OTL book page it came from. */
  page_url: string | null;
  bytes: Buffer;
  ext: "jpg" | "png";
}

const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

/** JPEG and PNG pass through; anything else MuPDF reads becomes a JPEG. Null if it can't be read. */
function normalImage(bytes: Buffer): { bytes: Buffer; ext: "jpg" | "png" } | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return imageLook(bytes) ? { bytes, ext: "jpg" } : null;
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return imageLook(bytes) ? { bytes, ext: "png" } : null;
  try {
    let pix = new mupdf.Image(bytes).toPixmap();
    if (pix.getNumberOfComponents() - (pix.getAlpha() ? 1 : 0) !== 3 || pix.getAlpha()) pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
    return { bytes: Buffer.from(pix.asJPEG(92)), ext: "jpg" };
  } catch {
    return null;
  }
}

/**
 * An image saved next to the book in the intake folder whose name contains the book's title or its file
 * name, such as "OER-Textbook-Cover-General-Microbiology-350x453.png" beside "General Microbiology.pdf".
 */
export function intakeImage(dir: string, bookFile: string, title: string): FoundCover | null {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const keys = [titleKey(title), titleKey(path.parse(bookFile).name)].filter(k => k.length >= 6);
  if (!keys.length) return null;
  const hits = names.filter(n => IMAGE_EXT.test(n) && keys.some(k => titleKey(path.parse(n).name).includes(k))).sort();
  for (const name of hits) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_COVER_BYTES) continue;
      const image = normalImage(fs.readFileSync(file));
      if (image) return { source: "intake", label: name, page_url: null, ...image };
    } catch { continue; }
  }
  return null;
}

const decodeEntities = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/**
 * The original of the image a book page shows as its cover. The page's <img class="cover"> is a resized
 * WebP variant (Rails Active Storage, …/representations/redirect/<blob>/<variation>/<name>); the same
 * blob's original is at …/blobs/redirect/<blob>/<name>. Its og:image is no use: a 1200×630 social card
 * with the cover in the middle of a band.
 */
export function otlCoverUrl(html: string, pageUrl: string): URL | null {
  const tag = [...html.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]).find(t => /class=["'][^"']*\bcover\b/i.test(t));
  const src = tag?.match(/\ssrc=["']([^"']+)["']/i)?.[1];
  if (!src || /placeholder/i.test(src)) return null;
  const url = otlUrl(decodeEntities(src), pageUrl);
  if (!url) return null;
  const variant = url.pathname.match(/^\/rails\/active_storage\/representations\/(?:redirect|proxy)\/([^/]+)\/[^/]+\/([^/]+)$/);
  if (!variant) return null;
  return new URL(`/rails/active_storage/blobs/redirect/${variant[1]}/${variant[2]}`, url);
}

/** The cover an OTL book page shows, or null if it has only the placeholder. */
export async function otlCover(book: OtlBook): Promise<FoundCover | null> {
  const page = await otlFetch(book.url, { accept: "text/html", max: MAX_PAGE_BYTES, timeoutMs: 30_000 });
  if (!page.body) throw new Error(`Open Textbook Library page ${book.url}: HTTP ${page.status}${page.status < 300 ? ", page too large" : ""}`);
  const url = otlCoverUrl(page.body.toString("utf8"), book.url);
  if (!url) return null;
  const res = await otlFetch(url, { max: MAX_COVER_BYTES, timeoutMs: 60_000 });
  if (res.status >= 300) throw new Error(`Open Textbook Library cover for ${book.title}: HTTP ${res.status}`);
  if (!res.body) return null; // larger than 10 MB
  const image = normalImage(res.body);
  return image ? { source: "otl", label: book.title, page_url: book.url, ...image } : null;
}

export interface CoverQuery {
  title: string;
  authors: string[];
  isbns: string[];
  /** What the book's cover is now, or would be: an image (Calibre's cover.jpg, which may be missing) or the book's first page. */
  current: { image: string } | { book: string; format: BookFormat };
  /** The intake folder the book came from, searched for a cover image saved next to it. */
  intake?: { dir: string; file: string };
}

export interface CoverResult {
  /** Whether the current cover is a plain title page; null when it wasn't checked or couldn't be read. */
  plain: boolean | null;
  cover: FoundCover | null;
  /** The OTL entry matched, when one was. */
  matched: OtlBook | null;
}

/**
 * A better cover for one book. An image saved beside it in the intake folder is used whatever the current
 * cover looks like, since someone put it there. Otherwise only a plain title page is looked up, and only
 * when `online` (the Open Textbook Library).
 */
export async function findCover(q: CoverQuery, opts: { dataDir: string; online: boolean }): Promise<CoverResult> {
  if (q.intake) {
    const cover = intakeImage(q.intake.dir, q.intake.file, q.title);
    if (cover) return { plain: null, cover, matched: null };
  }
  if (!opts.online) return { plain: null, cover: null, matched: null };
  // A book with no cover at all is as bare as one with a plain title page.
  const look = "image" in q.current
    ? (fs.existsSync(q.current.image) ? await firstPageLook(q.current.image, "image") : { colour: 0, light: 255 })
    : await firstPageLook(q.current.book, q.current.format);
  if (!look) return { plain: null, cover: null, matched: null };
  if (!isPlainCover(look)) return { plain: false, cover: null, matched: null };
  const matched = matchOtl((await otlCatalogue(opts.dataDir)).books, q);
  if (!matched) return { plain: true, cover: null, matched: null };
  return { plain: true, cover: await otlCover(matched), matched };
}

export const coverSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
