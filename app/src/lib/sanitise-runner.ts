/**
 * Bounded document parsing for POST /api/publish.
 *
 * CommonMark parsing (micromark) is superlinear on emphasis/bracket-heavy input
 * (64 KB of `*x*` takes ~16 s) and runs on the thread that serves every request.
 * So the publish path never parses on the main thread: the whole parseDocument
 * run happens in a worker_thread that is terminated when it exceeds a wall-clock
 * budget. The event loop stays free (health checks answer in milliseconds) and
 * hostile input is cut off after the budget instead of being "eventually"
 * processed (the caller answers 503 + Retry-After, see BudgetError).
 *
 * Also limited: concurrent workers (each can burn a CPU for the full budget) and
 * waiting requests; beyond that the caller gets a BusyError (503).
 */
import { Worker } from "node:worker_threads";
import { existsSync } from "node:fs";
import path from "node:path";
import { ParseError, type ParsedDocument } from "./parser";

/**
 * Wall-clock budget for one document. Each call uses a fresh worker with a cold
 * JIT, which is ~2x slower than the warm in-process path: a legitimate 512 KB
 * document takes ~1.4 s and a 1000-line nested-list payload ~2.5 s, so 4 s leaves
 * headroom while a hostile body still costs at most 4 s of one of two CPU slots.
 */
export const DEFAULT_SANITISE_TIMEOUT_MS = 4000;
const MAX_CONCURRENT = 2;
const MAX_WAITING = 8;
const WORKER_HEAP_MB = 512;

/**
 * Sanitising did not finish inside the wall-clock budget (or the worker died without an answer).
 * Whether the document is at fault or the host is merely loaded cannot be told apart, so this is
 * NOT a client error: the publish route answers 503 + Retry-After, never 400. A valid document
 * must not be rejected because the machine was busy.
 */
export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

/** Too many publishes are being processed right now. Retry later. */
export class BusyError extends Error {
  constructor() {
    super("server is busy processing other documents, retry shortly");
    this.name = "BusyError";
  }
}

export interface BoundedParseOptions {
  timeoutMs?: number;
}

function workerPath(): string {
  const override = process.env.SANITISE_WORKER_PATH;
  // `next start` / `next dev` / vitest all run with cwd = the app directory.
  const file = override || path.resolve(/*turbopackIgnore: true*/ process.cwd(), "src/lib/sanitise-worker.mjs");
  if (!existsSync(file)) throw new Error(`sanitise worker not found at ${file}`);
  return file;
}

let running = 0;
const waiting: Array<() => void> = [];

function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_WAITING) return Promise.reject(new BusyError());
  return new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next(); // hand the slot over
  else running--;
}

type WorkerReply =
  | { ok: true; parsed: ParsedDocument }
  | { ok: false; kind: "parse" | "error"; message: string };

function runWorker(markdown: string, timeoutMs: number): Promise<ParsedDocument> {
  return new Promise<ParsedDocument>((resolve, reject) => {
    const worker = new Worker(workerPath(), {
      workerData: { markdown },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new BudgetError(`document is too complex: processing exceeded the ${timeoutMs} ms budget`))),
      timeoutMs,
    );
    worker.once("message", (reply: WorkerReply) =>
      finish(() => {
        if (reply.ok) resolve(reply.parsed);
        else if (reply.kind === "parse") reject(new ParseError(reply.message));
        else reject(new ParseError("document could not be processed (too deeply nested or too large)"));
      }),
    );
    worker.once("error", (e) =>
      finish(() => {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        // Heap use is a property of the document, not of host load: deterministic, so a client error.
        if (code === "ERR_WORKER_OUT_OF_MEMORY") reject(new ParseError("document is too complex: processing ran out of memory"));
        else reject(e);
      }),
    );
    worker.once("exit", () =>
      finish(() => reject(new BudgetError("document could not be processed (worker exited unexpectedly)"))),
    );
  });
}

/**
 * parseDocument() in a worker thread with a hard wall-clock budget.
 * Rejects with ParseError (bad document, deterministic: 400), BudgetError (time budget exceeded
 * or worker lost: 503 + Retry-After) or BusyError (queue full: 503); anything else is an
 * unexpected server error.
 */
export async function parseDocumentBounded(markdown: string, opts: BoundedParseOptions = {}): Promise<ParsedDocument> {
  await acquire();
  try {
    return await runWorker(markdown, opts.timeoutMs ?? DEFAULT_SANITISE_TIMEOUT_MS);
  } finally {
    release();
  }
}
