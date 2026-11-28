/**
 * C-pkg: a publish that exceeds the sanitising budget is answered with 503 + Retry-After, never 400.
 * A valid document must not be rejected because the host is loaded; invalid input still gets 400.
 *
 * The sanitiser is mocked here so "budget exceeded" is deterministic and does not depend on CPU
 * speed: the real-timeout path is covered (with the real worker) in dos.test.ts.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ParseError } from "@/lib/parser";

const runner = vi.hoisted(() => ({ mode: "pass" as "pass" | "budget" | "busy" | "oom" }));
vi.mock("@/lib/sanitise-runner", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/sanitise-runner")>();
  return {
    ...orig,
    parseDocumentBounded: (markdown: string, opts?: { timeoutMs?: number }) => {
      if (runner.mode === "budget") return Promise.reject(new orig.BudgetError("document is too complex: processing exceeded the 4000 ms budget"));
      if (runner.mode === "busy") return Promise.reject(new orig.BusyError());
      if (runner.mode === "oom") return Promise.reject(new ParseError("document is too complex: processing ran out of memory"));
      return orig.parseDocumentBounded(markdown, opts);
    },
  };
});

import { POST as publishPOST } from "@/app/api/publish/route";
import { listDocuments } from "@/lib/storage";

let dir: string;
const prevDataDir = process.env.DATA_DIR;

beforeEach(async () => {
  runner.mode = "pass";
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-budget-"));
  process.env.DATA_DIR = dir;
});

afterEach(async () => {
  runner.mode = "pass";
  await fs.rm(dir, { recursive: true, force: true });
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
});

function post(body: unknown, raw = false): Request {
  return new Request("http://127.0.0.1:3100/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

const valid = { slug: "valid-doc", markdown: "## First\nbody\n## Second\nmore\n" };

describe("publish budget overrun is a 503, not a 400", () => {
  it("a VALID document whose sanitising exceeds the budget gets 503 + Retry-After", async () => {
    runner.mode = "budget";
    const res = await publishPOST(post(valid));
    expect(res.status).toBe(503);
    const retryAfter = res.headers.get("retry-after");
    expect(retryAfter).toMatch(/^[1-9]\d*$/); // delta-seconds, positive
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
    expect(typeof (await res.json()).error).toBe("string");
  });

  it("stores nothing on a 503, and the same document publishes once the load is gone", async () => {
    runner.mode = "budget";
    expect((await publishPOST(post(valid))).status).toBe(503);
    expect(await listDocuments()).toEqual([]);
    await expect(fs.access(path.join(dir, "docs"))).rejects.toThrow();

    runner.mode = "pass";
    const retry = await publishPOST(post(valid));
    expect(retry.status).toBe(201);
    expect((await listDocuments()).map((d) => d.slug)).toEqual(["valid-doc"]);
  });

  it("a full queue (BusyError) is also 503 + Retry-After", async () => {
    runner.mode = "busy";
    const res = await publishPOST(post(valid));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
  });

  it("never answers 400 for a budget overrun, whatever the document", async () => {
    runner.mode = "budget";
    for (const markdown of ["## a\nx\n", "---\ntitle: T\n---\n## a\n![s](https://a.b/c.png)\n", "## a\n" + "*x*".repeat(1000)]) {
      const res = await publishPOST(post({ slug: "any", markdown }));
      expect(res.status).toBe(503);
    }
  });
});

describe("invalid input is still a 400 (the client has to fix it; retrying cannot help)", () => {
  const cases: Array<[string, unknown, boolean?]> = [
    ["oversized markdown (> 512 KiB)", { slug: "big", markdown: "## a\n" + "x".repeat(512 * 1024) }],
    ["markdown without any issue heading", { slug: "ok", markdown: "no headings here" }],
    ["bad slug", { slug: "Bad_Slug", markdown: valid.markdown }],
    ["invalid JSON", "{not json", true],
    ["broken front matter", { slug: "fm", markdown: "---\n: [broken\n---\n## a\n" }],
  ];

  it.each(cases)("%s -> 400, no Retry-After, nothing stored", async (_name, body, raw) => {
    const res = await publishPOST(post(body, raw));
    expect(res.status).toBe(400);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(typeof (await res.json()).error).toBe("string");
    expect(await listDocuments()).toEqual([]);
  });

  it("stays 400 even while the sanitiser is overloaded: input checks run before the sanitiser", async () => {
    runner.mode = "budget";
    const oversized = await publishPOST(post({ slug: "big", markdown: "## a\n" + "x".repeat(512 * 1024) }));
    expect(oversized.status).toBe(400);
    const invalid = await publishPOST(post({ slug: "Bad", markdown: valid.markdown }));
    expect(invalid.status).toBe(400);
  });

  it("a deterministic worker failure (heap exhausted: ParseError) is a 400, not a retryable 503", async () => {
    runner.mode = "oom";
    const res = await publishPOST(post(valid));
    expect(res.status).toBe(400);
    expect(res.headers.get("retry-after")).toBeNull();
  });
});
