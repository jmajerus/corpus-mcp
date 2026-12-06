import * as mupdf from "mupdf";
import { type DocumentFormat, openDocument } from "./extract.js";

/** A PNG, base64-encoded. */
export interface RenderedPage { png: string; width: number; height: number }
/** A JPEG, base64-encoded. */
export interface Thumbnail { jpeg: string; width: number; height: number }

/** One page (1-based) as a PNG at `scale` (1 = 72 dpi). */
export function renderPage(data: Uint8Array, format: DocumentFormat, page: number, scale: number): RenderedPage {
  const doc = openDocument(data, format);
  try {
    const p = doc.loadPage(page - 1);
    try {
      const pixmap = p.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
      try {
        return { png: Buffer.from(pixmap.asPNG()).toString("base64"), width: pixmap.getWidth(), height: pixmap.getHeight() };
      } finally {
        pixmap.destroy();
      }
    } finally {
      p.destroy();
    }
  } finally {
    doc.destroy();
  }
}

/**
 * A cover `width` pixels wide, as a JPEG: from an image (a JPEG, opened as a one-page document), or
 * from a document's first page.
 */
export function thumbnail(data: Uint8Array, format: DocumentFormat | "image", width: number): Thumbnail {
  const doc = format === "image" ? mupdf.Document.openDocument(data, "image/jpeg") : openDocument(data, format);
  try {
    const page = doc.loadPage(0);
    try {
      const [x0, , x1] = page.getBounds();
      if (!(x1 > x0)) throw new Error("the cover has no width");
      const scale = width / (x1 - x0);
      const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
      try {
        return { jpeg: Buffer.from(pixmap.asJPEG(80)).toString("base64"), width: pixmap.getWidth(), height: pixmap.getHeight() };
      } finally {
        pixmap.destroy();
      }
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}
