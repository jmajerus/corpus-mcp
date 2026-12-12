import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { timed, watchStalls } from "../src/stalls.js";

it("identifies non-MCP work that overlaps a stall", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.fn();
  const stop = watchStalls(log);
  const sync = Promise.withResolvers<void>();
  const background = timed("background task", "terminology sync", () => sync.promise);
  try {
    const response = timed("HTTP request", "POST /api/verify", () => {
      now += 66_000;
      return 200;
    });
    expect(response).toBe(200);
    vi.advanceTimersByTime(1_000);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toContain("event loop held for 65.0s; main-thread CPU");
    expect(log.mock.calls[0][0]).toContain("HTTP request POST /api/verify took 66.0s");
    expect(log.mock.calls[0][0]).toContain("background task terminology sync in flight for 66.0s");

    now += 66_000;
    for (let i = 0; i < 20; i++) timed("HTTP request", "GET /health", () => {});
    vi.advanceTimersByTime(1_000);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toContain("background task terminology sync in flight for 132.0s");
    expect(log.mock.calls[1][0]).toContain("; 1 more");
  } finally {
    stop();
    sync.resolve();
    await background;
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
