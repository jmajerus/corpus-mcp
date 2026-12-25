import { expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { INTAKE_HTML } from "../src/web/intake.js";
import { JOB_HTML } from "../src/web/jobs.js";
import { UPLOAD_HTML } from "../src/web/upload.js";

// The progress shown for an intake scan or staging batch, and each staged file's checks, in the pages' own scripts.

type Answer = (url: string, method: string, body?: any) => unknown;

function mount(html: string, url: string, answer: Answer) {
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", e => errors.push(e));
  const dom = new JSDOM(html, {
    url: "http://corpus.test" + url, runScripts: "dangerously", virtualConsole,
    beforeParse(window) {
      window.fetch = (async (u: string, init?: RequestInit) => {
        const body = await answer(String(u), init?.method ?? "GET", init?.body ? JSON.parse(String(init.body)) : undefined) ?? { can_write: true, identity: { email: "me@example.com" } };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
      }) as typeof fetch;
    },
  });
  const doc = dom.window.document;
  return { doc, errors, close: () => dom.window.close(), el: (id: string) => doc.getElementById(id) as HTMLButtonElement };
}
const until = (check: () => boolean) => expect.poll(check, { timeout: 4000, interval: 10 }).toBe(true);

const list = (progress: unknown, status = "candidate") => ({
  enabled: true, error: null, root: "/intake", counts: { candidate: 1 }, total: 1, status, limit: 50, offset: 0, reset: false, progress, check: null as unknown, checks: { unchecked: 1, attention: 0, ok: 0 },
  items: [{ path: "A <b>.pdf", status, size: 10, title: "A", authors: [], problem: null, book_id: null }],
  staging: { files: 0, bytes: 0, max_files: 50, max_bytes: 1000 },
});
const checking = { kind: "scan", phase: "checking", done: 1, total: 4, file: "A <b>.pdf" };

it("shows a scan already under way on the Intake page, and the new list once it ends", async () => {
  let progress: unknown = checking, lists = 0;
  const page = mount(INTAKE_HTML, "/admin/intake", url => {
    if (url.startsWith("/api/intake/progress")) return { progress };
    if (url.startsWith("/api/intake")) { lists++; return list(progress); }
  });
  try {
    await until(() => !page.el("progress").hidden);
    expect(page.el("progress").textContent).toBe("Checked 1 of 4 filesReading A <b>.pdf");
    expect(page.doc.querySelector("progress")!.getAttribute("value")).toBe("0.250");
    expect([page.el("scan").disabled, page.el("stage").disabled]).toEqual([true, true]);
    progress = null;
    await until(() => lists === 2 && !page.el("scan").disabled);
    expect([page.el("progress").hidden, page.el("stage").disabled]).toEqual([true, false]);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("follows a batch from its click to its answer, even before the server has started it, and keeps ticked rows", async () => {
  let progress: unknown = null, polls = 0, finish = (_: unknown) => {};
  const page = mount(INTAKE_HTML, "/admin/intake", (url, method) => {
    if (method === "POST") return new Promise(resolve => { finish = resolve; });
    if (url.startsWith("/api/intake/progress")) { polls++; return { progress }; }
    if (url.startsWith("/api/intake")) return list(progress);
  });
  try {
    await until(() => !page.el("stage").disabled);
    const box = page.doc.querySelector("#rows input") as HTMLInputElement;
    box.click();
    page.el("stage").click();
    expect(page.el("stage").disabled).toBe(true);
    await until(() => polls === 1);
    progress = { kind: "stage", phase: "staging", done: 0, total: 2, bytes: 0, total_bytes: 100, file: "B.pdf" };
    await until(() => !page.el("progress").hidden);
    expect(page.el("progress").textContent).toMatch(/^Staged 0 of 2 files, .*Reading B\.pdf$/);
    expect((page.doc.querySelector("#rows input") as HTMLInputElement).checked).toBe(true);
    progress = null;
    finish({ staged: 2, linked: 0, remaining: 0 });
    await until(() => !page.el("stage").disabled);
    expect(page.el("notice").textContent).toMatch(/^Staged 2 files\./);
    expect(page.el("progress").hidden).toBe(true);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("stages the ticked files, keeps ticks when more are loaded, and goes back to the next batch without any", async () => {
  const row = (n: number, status: string) => ({ path: `Book ${n}.pdf`, status, size: 1024, title: "", authors: [], problem: null, book_id: null });
  const posts: any[] = [];
  const page = mount(INTAKE_HTML, "/admin/intake", (url, method, body) => {
    if (method === "POST") { posts.push(body); return { staged: 1, linked: 0, remaining: 2, problems: 1, chosen: { waiting: 1, not_ready: 0 } }; }
    const q = new URL(url, "http://corpus.test").searchParams, status = q.get("status")!;
    if (url.startsWith("/api/intake?")) return { ...list(null, status), total: 3, items: q.get("offset") === "0" ? [row(1, status), row(2, status)] : [row(3, status)] };
  });
  const boxes = () => [...page.doc.querySelectorAll("#rows input")] as HTMLInputElement[];
  const all = () => page.el("all") as unknown as HTMLInputElement;
  try {
    await until(() => !page.el("stage").disabled);
    boxes()[1].click();
    expect(page.el("stage").textContent).toBe("Stage 1 selected (1.0 KB)");
    expect(all().indeterminate).toBe(true);
    page.el("more").click();
    await until(() => boxes().length === 3);
    expect(boxes().map(b => b.checked)).toEqual([false, true, false]);
    all().click();
    expect(page.el("stage").textContent).toMatch(/^Stage 3 selected/);
    page.el("stage").click();
    await until(() => page.el("stage").textContent === "Stage next batch" && !page.el("stage").disabled);
    expect(page.el("notice").textContent).toMatch(/^Staged 1 file\. .*1 file could not be staged; see Damaged or DRM\. There was no room for 1 file you selected\.$/);
    page.el("stage").click();
    await until(() => posts.length === 2 && !page.el("stage").disabled);
    expect(posts).toEqual([{ paths: ["Book 1.pdf", "Book 2.pdf", "Book 3.pdf"] }, {}]);
    // A ticked file that can't be staged doesn't start the next batch instead.
    (page.doc.querySelector('[data-status="problem"]') as HTMLButtonElement).click();
    await until(() => boxes().length === 2 && page.doc.querySelector("#rows")!.textContent!.includes("Damaged"));
    boxes()[0].click();
    expect(page.el("stage").disabled).toBe(true);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("drops the ticks as soon as another list is asked for, and stages nothing until it arrives", async () => {
  const answers: Record<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }> = {};
  const page = mount(INTAKE_HTML, "/admin/intake", url => {
    if (!url.startsWith("/api/intake?")) return;
    const status = new URL(url, "http://corpus.test").searchParams.get("status")!;
    if (status === "candidate") return list(null);
    return new Promise((resolve, reject) => { answers[status] = { resolve, reject }; });
  });
  const filter = (status: string) => (page.doc.querySelector(`[data-status="${status}"]`) as HTMLButtonElement).click();
  const rows = () => page.doc.getElementById("rows")!.textContent;
  try {
    await until(() => !page.el("stage").disabled);
    (page.doc.querySelector("#rows input") as HTMLInputElement).click();
    filter("problem");
    expect([page.el("stage").disabled, page.el("stage").textContent, rows()]).toEqual([true, "Stage next batch", "Loading…"]);
    // The answer to an older request doesn't replace the newer list.
    filter("skipped");
    await until(() => !!answers.skipped);
    answers.skipped.resolve(list(null, "skipped"));
    await until(() => rows()!.includes("Left on the NAS"));
    answers.problem.resolve(list(null, "problem"));
    await new Promise(r => setTimeout(r, 30));
    expect(rows()).toContain("Left on the NAS");
    filter("problem");
    await until(() => page.el("stage").disabled);
    answers.problem.reject(new Error("offline"));
    await until(() => rows()!.startsWith("The list could not be loaded"));
    expect(page.el("stage").disabled).toBe(true);
    filter("candidate");
    await until(() => !page.el("stage").disabled);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("offers more until every file is shown", async () => {
  const page = mount(INTAKE_HTML, "/admin/intake", url => {
    if (!url.startsWith("/api/intake?")) return;
    const from = Number(new URL(url, "http://corpus.test").searchParams.get("offset"));
    return { ...list(null), total: 140, items: Array.from({ length: Math.min(50, 140 - from) }, (_, i) => ({ path: `${from + i}.pdf`, status: "candidate", size: 1, title: "", authors: [], problem: null, book_id: null })) };
  });
  const shown = () => page.doc.querySelectorAll("#rows input").length;
  try {
    for (const n of [50, 100]) { await until(() => shown() === n); expect(page.el("more").hidden).toBe(false); page.el("more").click(); }
    await until(() => shown() === 140);
    expect(page.el("more").hidden).toBe(true);
  } finally { page.close(); }
});

it("checks the ticked files, shows findings as they come, keeps the ticks, and stops", async () => {
  const row = (n: number, more: object = {}) => ({ path: `Book ${n}.pdf`, status: "candidate", size: 1024, title: "", authors: [], problem: null, book_id: null, check: null, looks_like: [], ...more });
  let rows = [row(1), row(2), row(3)], check: any = null;
  const posts: [string, any][] = [];
  const page = mount(INTAKE_HTML, "/admin/intake", (url, method, body) => {
    if (url.startsWith("/api/intake/files?")) {
      const p = new URL(url, "http://corpus.test").searchParams;
      const items = rows.filter((r: any) => r.status === p.get("status") && (p.get("check") !== "unchecked" || !r.check));
      return { items, total: items.length, checks: { unchecked: 1, attention: 1, ok: 0 }, counts: { candidate: 2, problem: 1 } };
    }
    if (method === "POST") { posts.push([url, body]); return { files: 2 }; }
    if (url === "/api/intake/progress") return { progress: null, check };
    if (url.startsWith("/api/intake?")) return { ...list(null), total: 3, items: rows };
  });
  const text = () => page.doc.getElementById("rows")!.textContent!;
  try {
    await until(() => !page.el("check").disabled);
    expect(page.el("check").textContent).toBe("Check files");
    for (const i of [0, 1]) (page.doc.querySelectorAll("#rows input")[i] as HTMLInputElement).click();
    expect(page.el("check").textContent).toBe("Check 2 selected");
    check = { progress: { kind: "check", phase: "checking", done: 1, total: 2, file: "Book 2.pdf" }, stopping: false, summary: null };
    rows = [row(1, { check: { isbn: "9780306406157", isbn_from: "Book <1>.epub", year: 1999, reasons: ["No author <found>."] }, looks_like: [{ id: "main:4", title: "Old copy" }] }), row(2), row(3)];
    page.el("check").click();
    await until(() => text().includes("No author <found>."));
    expect(text()).toMatch(/Needs attention.*ISBN 9780306406157 \(from Book <1>\.epub\) · 1999.*main:4.*Checking.*Not checked/s);
    expect(page.el("check").textContent).toBe("Stop checking");
    expect(page.el("check-progress").textContent).toContain("Checked 1 of 2 files");
    // A check doesn't hold up staging.
    expect([page.el("stage").disabled, page.el("stage").textContent]).toEqual([false, "Stage 2 selected (2.0 KB)"]);
    page.el("check").click();
    await until(() => posts.length === 2);
    rows = [rows[0], row(2, { status: "problem", problem: "DRM" }), row(3)];
    check = { progress: null, stopping: true, summary: "Checked 1 file." };
    await until(() => page.el("check").textContent === "Check 1 selected");
    expect(page.el("notice").textContent).toBe("Checked 1 file.");
    // The damaged one has left this list, and its tick with it, so the rest can be staged.
    expect(text()).not.toContain("Book 2.pdf");
    expect([page.el("stage").disabled, page.el("stage").textContent]).toEqual([false, "Stage 1 selected (1.0 KB)"]);
    expect(posts).toEqual([["/api/intake/check", { paths: ["Book 1.pdf", "Book 2.pdf"] }], ["/api/intake/check/stop", {}]]);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("drops a file from the Not checked list once it is checked, and loads more from the right place", async () => {
  const row = (n: number, checked = false) => ({ path: `${String(n).padStart(3, "0")}.pdf`, status: "candidate", size: 1, title: "", authors: [], problem: null, book_id: null, looks_like: [], check: checked ? { isbn: null, year: null, reasons: [] } : null });
  let checked = 0, check: any = { progress: { kind: "check", phase: "checking", done: 0, total: 120 }, stopping: false, summary: null };
  const page = mount(INTAKE_HTML, "/admin/intake", url => {
    if (url === "/api/intake/progress") return { progress: null, check };
    if (!url.startsWith("/api/intake")) return;
    const p = new URL(url, "http://corpus.test").searchParams, from = Number(p.get("offset"));
    const all = Array.from({ length: 120 }, (_, i) => row(i, i < checked)).filter(r => p.get("check") !== "unchecked" || !r.check);
    return { ...list(null), check, checks: { unchecked: 120 - checked, attention: 0, ok: checked }, counts: { candidate: 120 }, total: all.length, items: all.slice(from, from + Number(p.get("limit"))) };
  });
  const paths = () => [...page.doc.querySelectorAll("#rows .path")].map(cell => cell.textContent);
  try {
    await until(() => paths().length === 50);
    (page.doc.querySelector('[data-check="unchecked"]') as HTMLButtonElement).click();
    await until(() => paths().length === 50 && !page.el("stage").disabled);
    for (const i of [1, 30]) (page.doc.querySelectorAll("#rows input")[i] as HTMLInputElement).click();
    checked = 10;
    check = { ...check, progress: { ...check.progress, done: 10 } };
    await until(() => paths()[0] === "010.pdf");
    // The tick on a file still shown stays; the other's went with it.
    expect(page.el("stage").textContent).toMatch(/^Stage 1 selected/);
    expect([...page.doc.querySelectorAll("#rows tr")].filter(tr => tr.querySelector("input")!.checked).map(tr => tr.querySelector(".path")!.textContent)).toEqual(["030.pdf"]);
    page.el("more").click();
    await until(() => paths().length === 100);
    expect([new Set(paths()).size, paths().at(-1)]).toEqual([100, "109.pdf"]);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("shows a running scan's progress on its job page", async () => {
  const page = mount(JOB_HTML, "/admin/jobs/7", url => url.startsWith("/api/admin/jobs/7")
    ? { id: 7, kind: "intake", mode: "scan", status: "running", params: {}, items: [], log: "", started_at: "2026-12-23T00:00:00Z", progress: { kind: "scan", phase: "listing", done: 1, total: null } }
    : url.includes("jobs") ? { jobs: [], kinds: { intake: { title: "Intake scan" } } } : undefined);
  try {
    await until(() => !page.el("progress").hidden);
    expect(page.el("progress").textContent).toBe("Listing the intake folder… 1 file found so far");
    expect(page.doc.querySelector("progress")!.hasAttribute("value")).toBe(false);
    expect(page.errors).toEqual([]);
  } finally { page.close(); }
});

it("says on each staged file whether its background checks are done", async () => {
  const page = mount(UPLOAD_HTML, "/admin/upload", () => undefined);
  try {
    const badge = (it: object) => {
      const box = page.doc.createElement("div");
      box.innerHTML = (page.doc.defaultView as any).eval("checksBadge")(it);
      return [box.firstElementChild!.className, box.textContent];
    };
    expect(badge({ isbn_lookup: { status: "pending" }, cover: { status: "pending" }, contents_pending: ["PDF"] })).toEqual(["badge checks", "…Still checking: ISBN lookup, cover, contents"]);
    expect(badge({ isbn_lookup: { status: "found" }, cover: { status: "none", error: null }, contents_pending: [] })).toEqual(["badge good checks", "✓Checks complete"]);
    expect(badge({ isbn_lookup: { status: "error", error: "timed out" }, cover: { status: "found" } })).toEqual(["badge warn checks", "!Checks done, but failed: ISBN lookup"]);
    const warned = (measure: string) => badge({ isbn_lookup: { status: "found" }, cover: { status: "found" }, contents_pending: [], content_warnings: [{ format: "PDF", measure, copy: "main:1", message: "", against: [] }] });
    expect(warned("error")).toEqual(["badge warn checks", "!Checks done, but failed: contents"]);
    expect(warned("words")).toEqual(["badge good checks", "✓Checks complete"]);
  } finally { page.close(); }
});
