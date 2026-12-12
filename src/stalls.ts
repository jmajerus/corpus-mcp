import { performance } from "node:perf_hooks";

/** Synchronous SQLite and filesystem calls can delay every request, including /health. */

const SLOW_CALL_MS = 5_000;
const STALL_MS = 5_000;
const TICK_MS = 1_000;
const RECENT_WORK_LIMIT = 20;

type WorkKind = "tool call" | "HTTP request" | "background task";

interface Work { kind: WorkKind; name: string; args: string; started: number; ended?: number }

const running = new Set<Work>();
const finished: Work[] = [];

function describeArgs(args: unknown): string {
  try {
    const text = JSON.stringify(args) ?? "";
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return "?";
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function done(call: Work): void {
  call.ended = performance.now();
  running.delete(call);
  finished.push(call);
  if (finished.length > RECENT_WORK_LIMIT) finished.shift();
  const took = call.ended - call.started;
  if (took >= SLOW_CALL_MS && call.kind !== "background task") {
    console.error(`slow ${call.kind}: ${call.name} took ${seconds(took)}${call.args}`);
  }
}

/** Tracks work that may overlap a stall, including work awaiting I/O. */
export function timed<T>(kind: WorkKind, name: string, body: () => T, args?: unknown): T {
  const call: Work = { kind, name, args: args === undefined ? "" : ` ${describeArgs(args)}`, started: performance.now() };
  running.add(call);
  let result: T;
  try {
    result = body();
  } catch (error) {
    done(call);
    throw error;
  }
  if (result instanceof Promise) return result.finally(() => done(call)) as T;
  done(call);
  return result;
}

/** Starts the stall timer; returns its stop function. */
export function watchStalls(log: (line: string) => void = (line) => console.error(line)): () => void {
  let last = performance.now();
  let previousCpu = process.threadCpuUsage?.();
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.threadCpuUsage?.();
    const held = now - last - TICK_MS;
    if (held >= STALL_MS) {
      const cpuTime = cpu && previousCpu
        ? seconds((cpu.user + cpu.system - previousCpu.user - previousCpu.system) / 1000)
        : "unavailable";
      // Keep the oldest in-flight work first, then fill the remaining slots with recent completions.
      const work = [...running, ...finished.filter((c) => (c.ended ?? now) >= last).reverse()];
      const during = work.slice(0, RECENT_WORK_LIMIT)
        .map((c) => `${c.kind} ${c.name} ${c.ended === undefined ? `in flight for ${seconds(now - c.started)}` : `took ${seconds(c.ended - c.started)}`}${c.args}`);
      if (work.length > during.length) during.push(`${work.length - during.length} more`);
      log(`event loop held for ${seconds(held)}; main-thread CPU since previous tick: ${cpuTime}; overlapping work: ${during.join("; ") || "none recorded"}`);
    }
    last = now;
    previousCpu = cpu;
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
