/**
 * R1b M1 / L4 / L5 regression tests: parse cost, event-loop blocking, large edit
 * counts and definition removal inside containers.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The publish route calls parseDocumentBounded with the production budget. A test can set
// budget.timeoutMs to run the real route under a generous wall-clock budget (CPU contention
// from parallel test files otherwise pushes a legitimate parse over the 4 s production one).
const budget = vi.hoisted(() => ({ timeoutMs: undefined as number | undefined }));
vi.mock("@/lib/sanitise-runner", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/sanitise-runner")>();
  return {
    ...orig,
    parseDocumentBounded: (markdown: string, opts: { timeoutMs?: number } = {}) =>
      orig.parseDocumentBounded(markdown, { timeoutMs: budget.timeoutMs, ...opts }),
  };
});

// Count calls into the parser from this thread (the publish worker has its own module instance).
vi.mock("@/lib/parser", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/parser")>();
  return { ...orig, parseDocument: vi.fn(orig.parseDocument), sanitiseIssueBody: vi.fn(orig.sanitiseIssueBody) };
});
vi.mock("@/lib/markdown", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/markdown")>();
  return { ...orig, sanitiseMarkdown: vi.fn(orig.sanitiseMarkdown) };
});

import { GET as listGET } from "@/app/api/docs/route";
import { GET as docGET } from "@/app/api/docs/[slug]/route";
import { POST as publishPOST } from "@/app/api/publish/route";
import { parseDocument, ParseError, sanitiseIssueBody } from "@/lib/parser";
import { sanitiseMarkdown } from "@/lib/markdown";
import { BudgetError, BusyError, parseDocumentBounded } from "@/lib/sanitise-runner";
import { saveDocument } from "@/lib/storage";

let dir: string;
const prevDataDir = process.env.DATA_DIR;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-dos-"));
  process.env.DATA_DIR = dir;
});

afterEach(async () => {
  budget.timeoutMs = undefined;
  await fs.rm(dir, { recursive: true, force: true });
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
});

function post(body: unknown): Request {
  return new Request("http://127.0.0.1:3100/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const getDoc = (slug: string) => docGET(new Request("http://x"), { params: Promise.resolve({ slug }) });
const issue = (markdown: string) => `## Issue\n${markdown}\n`;

/** Max gap between 20 ms timer ticks while `fn` runs: how long the event loop was blocked. */
async function maxLoopLag<T>(fn: () => Promise<T>): Promise<{ result: T; lagMs: number; elapsedMs: number }> {
  let last = performance.now();
  let lag = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - last - 20);
    last = now;
  }, 20);
  const start = performance.now();
  try {
    const result = await fn();
    return { result, lagMs: lag, elapsedMs: performance.now() - start };
  } finally {
    clearInterval(timer);
  }
}

describe("M1: publish cost is bounded and never blocks the event loop", () => {
  const hostile: Array<[string, string]> = [
    ["64 KB of repeated *x* (16.5 s unbounded)", "*x*".repeat(Math.floor((64 * 1024) / 3))],
    ["128 KB of repeated *<i>* (18.2 s unbounded)", "*<i>*".repeat(Math.floor((128 * 1024) / 5))],
  ];

  it.each(hostile)("%s: 201 or a 503 JSON error within the budget, loop stays responsive", async (_n, body) => {
    const { result: res, lagMs, elapsedMs } = await maxLoopLag(() => publishPOST(post({ slug: "hostile", markdown: issue(body) })));
    expect([201, 503]).toContain(res.status);
    const json = await res.json();
    if (res.status === 503) {
      expect(json.error).toMatch(/too complex|budget/i);
      expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    }
    expect(elapsedMs).toBeLessThan(8000); // 4 s budget + worker start/stop on a loaded CI box
    expect(lagMs).toBeLessThan(500); // main thread never parses: /api/health stays < 1 s
  }, 30_000);

  it("a document over the budget gets 503 + Retry-After (not 400), stores nothing, and the server keeps working", async () => {
    const res = await publishPOST(post({ slug: "slow", markdown: issue("*<i>*".repeat(26_000)) }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await res.json()).error).toMatch(/too complex/);
    await expect(fs.access(path.join(dir, "docs"))).rejects.toThrow();
    expect((await publishPOST(post({ slug: "after", markdown: "## ok\nfine\n" }))).status).toBe(201);
  }, 30_000);

  it("parseDocumentBounded honours an explicit timeout and terminates the worker", async () => {
    const t0 = performance.now();
    await expect(parseDocumentBounded(issue("*<i>*".repeat(26_000)), { timeoutMs: 100 })).rejects.toBeInstanceOf(BudgetError);
    expect(performance.now() - t0).toBeLessThan(1500);
  }, 15_000);

  it("parseDocumentBounded returns the same document as parseDocument for normal input", async () => {
    const md = "---\ntitle: T\n---\n## A\ntext *em* **b** [l](http://x.y)\n## B\n![s](https://a.b/c.png)\n";
    expect(await parseDocumentBounded(md)).toEqual(parseDocument(md));
  });

  it("maps a bad front matter in the worker to ParseError (a 400, not a 500)", async () => {
    await expect(parseDocumentBounded("---\n: [broken\n---\n## a\n")).rejects.toBeInstanceOf(ParseError);
    const res = await publishPOST(post({ slug: "fm", markdown: "---\n: [broken\n---\n## a\n" }));
    expect(res.status).toBe(400);
  });

  it("limits concurrent hostile publishes: excess requests get BusyError instead of piling up workers", async () => {
    const md = issue("*<i>*".repeat(26_000));
    const results = await Promise.allSettled(Array.from({ length: 14 }, () => parseDocumentBounded(md, { timeoutMs: 150 })));
    const reasons = results.map((r) => (r.status === "rejected" ? r.reason : null));
    expect(reasons.every((r) => r instanceof BudgetError || r instanceof BusyError)).toBe(true);
    expect(reasons.some((r) => r instanceof BusyError)).toBe(true);
    // slots are released: a normal document still goes through afterwards
    await expect(parseDocumentBounded("## ok\nfine\n")).resolves.toMatchObject({ issues: [{ id: "ok" }] });
  }, 30_000);

  it("a legitimate large document (512 KB of ordinary Markdown) publishes well inside the budget", async () => {
    const para = "Some *emphasis*, **strong text**, `code`, a [link](https://example.com/x) and a sentence.\n\n";
    const markdown = Array.from({ length: 40 }, (_, n) => `## Issue ${n}\n${para.repeat(140)}`).join("");
    expect(Buffer.byteLength(markdown)).toBeGreaterThan(480 * 1024);
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(512 * 1024);
    // Wall-clock budgets are load-sensitive, so this asserts "a legitimate document is accepted and
    // stored", not the production 4 s figure (~1.4 s idle; 5x+ slower with all cores busy).
    budget.timeoutMs = 25_000;
    const res = await publishPOST(post({ slug: "big", markdown }));
    expect(res.status).toBe(201);
    expect((await res.json()).issues).toBe(40);
  }, 40_000);
});

describe("M1: reads never parse Markdown", () => {
  it("publish stores the issues once: docs/<slug>.issues.json plus issueCount in meta", async () => {
    const markdown = "## A\nx <b>y</b>\n## B\n![s](https://a.b/c.png)\n";
    expect((await publishPOST(post({ slug: "stored", markdown }))).status).toBe(201);
    const stored = JSON.parse(await fs.readFile(path.join(dir, "docs", "stored.issues.json"), "utf8"));
    const meta = JSON.parse(await fs.readFile(path.join(dir, "docs", "stored.meta.json"), "utf8"));
    expect(stored).toEqual(parseDocument(markdown).issues);
    expect(meta.issueCount).toBe(2);
    expect((await (await getDoc("stored")).json()).issues).toEqual(stored);
  });

  it("GET /api/docs and GET /api/docs/[slug] do not call the parser or the sanitiser", async () => {
    await publishPOST(post({ slug: "one", markdown: "## A\nx\n## B\ny\n" }));
    await publishPOST(post({ slug: "two", markdown: "## A\nx\n" }));
    vi.mocked(parseDocument).mockClear();
    vi.mocked(sanitiseIssueBody).mockClear();
    vi.mocked(sanitiseMarkdown).mockClear();

    const list = await (await listGET(new Request("http://x/api/docs"))).json();
    expect(list.docs.map((d: { slug: string; issues: number }) => [d.slug, d.issues]).sort()).toEqual([
      ["one", 2],
      ["two", 1],
    ]);
    expect((await getDoc("one")).status).toBe(200);
    expect((await getDoc("two")).status).toBe(200);

    expect(parseDocument).not.toHaveBeenCalled();
    expect(sanitiseIssueBody).not.toHaveBeenCalled();
    expect(sanitiseMarkdown).not.toHaveBeenCalled();
  });

  it("a stored pathological document costs nothing on read (list and doc answer in well under a second)", async () => {
    // Written straight to storage (as if published long ago): re-parsing this took 16.5 s per read before.
    const markdown = issue("*x*".repeat(Math.floor((64 * 1024) / 3)));
    await saveDocument({ slug: "bomb", title: "Bomb", board: "b", markdown, issues: [] });
    await saveDocument({ slug: "bomb2", title: "Bomb 2", board: "b", markdown, issues: [] });
    const t0 = performance.now();
    const list = await listGET(new Request("http://x/api/docs"));
    const doc = await getDoc("bomb");
    const elapsed = performance.now() - t0;
    expect(list.status).toBe(200);
    expect(doc.status).toBe(200);
    expect((await list.json()).docs).toHaveLength(2);
    expect(elapsed).toBeLessThan(500);
  });
});

describe("L4: very large edit counts do not throw", () => {
  it("400 KB of <b> (~133k raw HTML nodes) is sanitised without a RangeError", () => {
    const out = sanitiseMarkdown("<b>".repeat(133_000));
    expect(out.text).toBe("");
    expect(out.html).toBe("");
  }, 60_000);

  it("the same payload through the publish route is 201, 400 or 503, never 500", async () => {
    const res = await publishPOST(post({ slug: "tags", markdown: issue("<b>".repeat(133_000)) }));
    expect([201, 400, 503]).toContain(res.status);
  }, 60_000);

  it("many images do not overflow the screenshot push either", () => {
    const out = sanitiseMarkdown("![a](https://a.b/c.png)".repeat(5000));
    expect(out.screenshots).toHaveLength(5000);
  }, 60_000);

  it("unexpected engine errors (stack overflow on deep nesting) become a ParseError / 400 (or 503 if the time budget hits first)", async () => {
    // In-process (main-thread stack) this overflows -> the sanitiser wrapper turns it into ParseError.
    expect(() => parseDocument(issue("> ".repeat(8_000) + "x"))).toThrow(ParseError);
    // The worker has a bigger stack, so the outcome for moderate depth differs (201 is fine); absurd
    // depth ends as a stack overflow (deterministic: 400) or the time budget (503 + Retry-After).
    // Never a 500.
    const res = await publishPOST(post({ slug: "deep", markdown: issue("> ".repeat(200_000) + "x") }));
    expect([400, 503]).toContain(res.status);
    if (res.status === 503) expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(typeof (await res.json()).error).toBe("string");
  }, 60_000);
});

describe("L5: removing a definition never changes the block structure", () => {
  const line = "> - [r]: javascript:1";
  const payload = (n: number) => Array.from({ length: n }, () => line).join("\n");

  it("1000 container lines (500 before the fix) sanitise without throwing and without javascript:", () => {
    const out = sanitiseMarkdown(payload(1000));
    expect(out.text).not.toMatch(/javascript:/i);
    expect(out.html).not.toMatch(/javascript:/i);
    // each of the 1000 lines is still its own list item: no line was joined into its neighbour
    expect(out.text.split("\n")).toHaveLength(1000);
    expect(out.text.split("\n").every((l) => /^> -\s*$/.test(l) || l === "> -")).toBe(true);
  }, 60_000);

  it("the 1000-line payload publishes with 201 through the route", async () => {
    const res = await publishPOST(post({ slug: "defs", markdown: issue(payload(1000)) }));
    expect(res.status).toBe(201);
    const doc = await (await getDoc("defs")).json();
    expect(JSON.stringify(doc.issues)).not.toMatch(/javascript:/i);
  }, 60_000);

  it("a top-level unsafe definition is removed without gluing the next paragraph to it", () => {
    const out = sanitiseMarkdown("before\n\n[r]: javascript:alert(1)\nafter\n\n[go][r]");
    expect(out.text).not.toMatch(/javascript:/i);
    expect(out.text).toContain("before");
    expect(out.text).toContain("after");
  });
});
