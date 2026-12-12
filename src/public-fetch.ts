/**
 * Downloads for open books (src/open-books.ts, src/oapen.ts), from publishers' sites and OAPEN. The addresses
 * come from public catalogues and from web pages, and this server sits on a LAN whose services trust each
 * other, so a request goes only to a public IPv4 address over HTTPS: the address is checked as the connection
 * is made, on every redirect, so a name that resolves (or re-resolves) to the LAN is never connected to.
 */
import dns from "node:dns";
import https from "node:https";
import net from "node:net";

const NOT_PUBLIC = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC.addSubnet(address, bits, "ipv4");

export const isPublicAddress = (address: string) => net.isIPv4(address) && !NOT_PUBLIC.check(address, "ipv4");

/** The address as one this may fetch (http becomes https), or null: an IP address, a port, credentials, another scheme. */
export function publicUrl(raw: string | URL, base?: string | URL): URL | null {
  let url: URL;
  try { url = new URL(raw, base); } catch { return null; }
  if (url.protocol === "http:" && !url.port) url.protocol = "https:";
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (url.hostname.startsWith("[") || net.isIP(url.hostname) || !url.hostname.includes(".")) return null;
  url.hash = "";
  return url;
}

type LookupCallback = (error: Error | null, address: string | dns.LookupAddress[], family?: number) => void;

/** dns.lookup for a connection: IPv4 only, and an error when any address the name has is not public. */
export function publicLookup(hostname: string, options: { all?: boolean }, callback: LookupCallback, resolve: typeof dns.lookup = dns.lookup): void {
  resolve(hostname, { family: 4, all: true }, (error, addresses) => {
    if (error) callback(error, "");
    else if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) callback(new Error(`${hostname} is not a public address`), "");
    else if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, 4);
  });
}

export interface PublicResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}

/** The connection; tests replace it. */
export const publicNet: { open: (url: URL, signal: AbortSignal) => Promise<PublicResponse> } = {
  open: (url, signal) => new Promise((done, fail) => {
    const req = https.request(url, {
      headers: { "user-agent": "open-textbook-fetch/1.0", accept: "application/pdf, text/html;q=0.9, */*;q=0.5", "accept-encoding": "identity" },
      // Without a shared agent, so no connection made another way is reused; IPv4 only, as publicLookup is.
      agent: false, family: 4, lookup: publicLookup as unknown as net.LookupFunction, timeout: 60_000, signal,
    });
    req.on("timeout", () => req.destroy(new Error(`${url.hostname} stopped answering`)));
    req.on("error", fail);
    req.on("response", res => done({ status: res.statusCode ?? 0, headers: res.headers, body: res, close: () => res.destroy() }));
    req.end();
  }),
};

/** What an address held: a PDF, a web page, or neither, with why. */
export type PublicFile =
  | { kind: "pdf"; url: URL; data: Buffer }
  | { kind: "page"; url: URL; html: string }
  | { kind: "refused"; url: URL; status: number }
  | { kind: "missing"; url: URL; status: number }
  | { kind: "too_large"; url: URL }
  | { kind: "other"; url: URL };

const MAX_HTML_BYTES = 3 * 1024 * 1024;

/**
 * Opens an address, following at most eight redirects, each checked as the first was. The response is the
 * caller's to read or close.
 */
export async function openPublic(raw: string | URL, signal: AbortSignal): Promise<{ url: URL; res: PublicResponse }> {
  let url = publicUrl(raw);
  if (!url) throw new Error(`Not an address that can be downloaded from: ${String(raw)}`);
  for (let hops = 0; ; hops++) {
    const res = await publicNet.open(url, signal);
    const location = res.headers.location;
    if (res.status < 300 || res.status >= 400 || typeof location !== "string") return { url, res };
    res.close();
    const next = publicUrl(location, url);
    if (!next) throw new Error(`${url.hostname} redirected to an address that can't be downloaded from`);
    if (hops >= 8) throw new Error(`${url.hostname} redirected too many times`);
    url = next;
  }
}

/** Fetches an address, following at most eight redirects. A PDF is read up to `maxBytes`, and a web page's first 3 MB; with `text`, so is anything else. */
export async function fetchPublic(raw: string | URL, opts: { maxBytes: number; signal: AbortSignal; text?: boolean }): Promise<PublicFile> {
  const { url, res } = await openPublic(raw, opts.signal);
  if (res.status < 200 || res.status >= 300) {
    res.close();
    if ([401, 402, 403, 429, 451].includes(res.status)) return { kind: "refused", url, status: res.status };
    if (res.status === 404 || res.status === 410) return { kind: "missing", url, status: res.status };
    throw new Error(`${url.hostname} answered HTTP ${res.status}`);
  }
  return readFile(res, url, opts.maxBytes, opts.text);
}

async function readFile(res: PublicResponse, url: URL, maxBytes: number, text = false): Promise<PublicFile> {
  const chunks: Uint8Array[] = [];
  let size = 0, pdf: boolean | null = null;
  try {
    for await (const chunk of res.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (pdf === null && size >= 1024) pdf = isPdf(Buffer.concat(chunks));
      if (pdf && (size > maxBytes || Number(res.headers["content-length"] ?? 0) > maxBytes)) return { kind: "too_large", url };
      if (pdf === false && size > MAX_HTML_BYTES) break;
    }
  } finally {
    res.close();
  }
  const data = Buffer.concat(chunks);
  if (pdf ?? isPdf(data)) {
    const expected = Number(res.headers["content-length"] ?? 0);
    if (expected && size < expected) throw new Error(`${url.hostname} closed the connection before the whole file arrived`);
    return { kind: "pdf", url, data };
  }
  return text || /html/i.test(String(res.headers["content-type"] ?? "")) || /^\s*<(?:!doctype html|html)/i.test(data.subarray(0, 256).toString("latin1"))
    ? { kind: "page", url, html: data.subarray(0, MAX_HTML_BYTES).toString("utf8") } : { kind: "other", url };
}

const isPdf = (data: Buffer) => /^\s*%PDF-/.test(data.subarray(0, 1024).toString("latin1").replace(/^\xef\xbb\xbf/, ""));
