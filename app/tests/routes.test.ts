import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as healthGET } from "@/app/api/health/route";
import { POST as rawPublishPOST } from "@/app/api/publish/route";
import { GET as listGET } from "@/app/api/docs/route";
import { GET as docGET } from "@/app/api/docs/[slug]/route";
import { listDocuments, readDocument, saveDocument } from "@/lib/storage";

let dir: string;

// Every publish started by a test is tracked so afterEach can wait for it: a publish
// still running when DATA_DIR changes would write into the next test's directory.
const inflight = new Set<Promise<unknown>>();
function publishPOST(req: Request): Promise<Response> {
  const p = rawPublishPOST(req);
  inflight.add(p);
  const done = (): void => void inflight.delete(p);
  p.then(done, done);
  return p;
}
const prevDataDir = process.env.DATA_DIR;
const prevBase = process.env.APP_BASE_URL;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-test-"));
  process.env.DATA_DIR = dir;
  delete process.env.APP_BASE_URL;
});

afterEach(async () => {
  await Promise.allSettled([...inflight]); // drain before DATA_DIR is removed/changed
  await fs.rm(dir, { recursive: true, force: true });
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  if (prevBase === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = prevBase;
}, 60_000);

function post(body: unknown, raw = false): Request {
  return new Request("http://127.0.0.1:3100/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

const md = "---\ntitle: Front title\n---\n# H1\n## First\n<!-- card: t_abc123 -->\ntext ![s](https://a.b/c.png)\n## Second\nmore\n";

describe("POST /api/publish", () => {
  it("returns 201 with slug, url and issue count, and stores files", async () => {
    const res = await publishPOST(post({ slug: "my-doc", markdown: md }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ slug: "my-doc", url: "http://127.0.0.1:3100/docs/my-doc", issues: 2 });

    expect(await fs.readFile(path.join(dir, "docs", "my-doc.md"), "utf8")).toBe(md);
    const meta = JSON.parse(await fs.readFile(path.join(dir, "docs", "my-doc.meta.json"), "utf8"));
    expect(meta).toMatchObject({ title: "Front title", slug: "my-doc", board: "hermes-approve-design-plugin", versionCount: 1 });
    expect(Date.parse(meta.publishedAt)).not.toBeNaN();
    expect(meta.updatedAt).toBe(meta.publishedAt);
  });

  it("uses APP_BASE_URL when set", async () => {
    process.env.APP_BASE_URL = "http://100.64.0.1:3100/";
    const res = await publishPOST(post({ slug: "d", markdown: md }));
    expect((await res.json()).url).toBe("http://100.64.0.1:3100/docs/d");
  });

  it("republishing keeps publishedAt and bumps versionCount", async () => {
    await publishPOST(post({ slug: "d", markdown: md }));
    const first = (await readDocument("d"))!.meta;
    await new Promise((r) => setTimeout(r, 5));
    const res = await publishPOST(post({ slug: "d", markdown: md + "## Third\nx\n", title: "New" }));
    expect(res.status).toBe(201);
    expect((await res.json()).issues).toBe(3);
    const second = (await readDocument("d"))!.meta;
    expect(second.publishedAt).toBe(first.publishedAt);
    expect(second.updatedAt > first.updatedAt).toBe(true);
    expect(second.versionCount).toBe(2);
    expect(second.title).toBe("New");
  });

  it("handles concurrent publishes of one slug without losing versions", async () => {
    await Promise.all(Array.from({ length: 8 }, () => publishPOST(post({ slug: "race", markdown: md }))));
    expect((await readDocument("race"))!.meta.versionCount).toBe(8);
  }, 30_000); // 8 cold worker threads, two at a time: slow on a loaded host

  const bad: Array<[string, unknown, boolean?]> = [
    ["bad slug uppercase", { slug: "Bad", markdown: md }],
    ["path traversal slug", { slug: "../../etc/passwd", markdown: md }],
    ["slash slug", { slug: "a/b", markdown: md }],
    ["missing slug", { markdown: md }],
    ["missing markdown", { slug: "ok" }],
    ["oversized markdown", { slug: "ok", markdown: "## a\n" + "x".repeat(512 * 1024) }],
    ["no issues", { slug: "ok", markdown: "no headings here" }],
    ["bad board", { slug: "ok", markdown: md, board: "../x" }],
    ["invalid JSON", "{not json", true],
    ["JSON array", [1, 2]],
    ["JSON null", null],
  ];
  it.each(bad)("returns 400 for %s and writes nothing", async (_name, body, raw) => {
    const res = await publishPOST(post(body, raw));
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe("string");
    expect(await listDocuments()).toEqual([]);
    await expect(fs.access(path.join(dir, "docs"))).rejects.toThrow();
  });

  it("returns 413 when the body is far too large", async () => {
    const res = await publishPOST(post({ slug: "ok", markdown: "## a\n" + "x".repeat(4 * 1024 * 1024) }));
    expect(res.status).toBe(413);
  });

  // L1: JSON escaping must not make a legal (<= 512 KiB) markdown body unpublishable.
  it("accepts markdown under 512 KiB even when JSON escaping inflates it 6x", async () => {
    const markdown = "## a\n" + "\u0001".repeat(200_000);
    const body = JSON.stringify({ slug: "ctl", markdown });
    expect(Buffer.byteLength(markdown)).toBeLessThan(512 * 1024);
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024);
    const res = await publishPOST(post(body, true));
    expect(res.status).toBe(201);
    expect((await readDocument("ctl"))!.markdown).toBe(markdown);
  });

  it("accepts the worst case: exactly 512 KiB of control characters", async () => {
    const markdown = "## a\n" + "\u0001".repeat(512 * 1024 - 5);
    expect(Buffer.byteLength(markdown)).toBe(512 * 1024);
    const res = await publishPOST(post({ slug: "worst", markdown }));
    expect(res.status).toBe(201);
  });

  // L2: chunked bodies (no content-length) are read with a byte counter and aborted at the cap.
  function chunked(chunkCount: number, chunkBytes: number): { req: Request; pulled: () => number; cancelled: () => boolean } {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(chunkBytes).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= chunkCount) return controller.close();
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://127.0.0.1:3100/api/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(req.headers.get("content-length")).toBeNull();
    return { req, pulled: () => pulled, cancelled: () => cancelled };
  }

  it("aborts an endless chunked body at the cap instead of buffering it", async () => {
    const { req, pulled, cancelled } = chunked(100_000, 64 * 1024); // would be ~6.5 GB
    const res = await publishPOST(req);
    expect(res.status).toBe(413);
    expect(cancelled()).toBe(true);
    // cap is ~3.06 MiB = ~49 chunks of 64 KiB; allow stream read-ahead, but nowhere near 100k
    expect(pulled()).toBeLessThan(200);
  });

  it("still accepts a normal chunked body", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ slug: "chunky", markdown: md }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 10));
        controller.enqueue(payload.slice(10));
        controller.close();
      },
    });
    const req = new Request("http://127.0.0.1:3100/api/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await publishPOST(req)).status).toBe(201);
  });

  it("never writes outside DATA_DIR for traversal attempts", async () => {
    // DATA_DIR sits in a private parent so the snapshot cannot race with other test
    // processes creating/removing directories in the shared tmp dir.
    const parent = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-parent-"));
    try {
      process.env.DATA_DIR = path.join(parent, "data");
      await fs.mkdir(process.env.DATA_DIR);
      const before = await fs.readdir(parent);
      for (const slug of ["../x", "..%2fx", "....//x", "/etc/x"]) {
        expect((await publishPOST(post({ slug, markdown: md }))).status).toBe(400);
      }
      expect(await fs.readdir(parent)).toEqual(before);
      expect(await fs.readdir(process.env.DATA_DIR)).toEqual([]);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("GET /api/docs and /api/docs/[slug]", () => {
  it("lists published docs with issue counts, newest first", async () => {
    await saveDocument({ slug: "old", title: "Old", board: "b", markdown: "## a\n", issues: [] });
    await new Promise((r) => setTimeout(r, 5));
    await publishPOST(post({ slug: "new-one", markdown: md }));
    const body = await (await listGET(new Request("http://x/api/docs"))).json();
    expect(body.docs.map((d: { slug: string }) => d.slug)).toEqual(["new-one", "old"]);
    expect(body.docs[0]).toMatchObject({ title: "Front title", issues: 2, versionCount: 1 });
  });

  it("returns an empty list when nothing is published", async () => {
    expect(await (await listGET(new Request("http://x/api/docs"))).json()).toEqual({ docs: [] });
  });

  it("returns a document with parsed issues", async () => {
    await publishPOST(post({ slug: "my-doc", markdown: md }));
    const res = await docGET(new Request("http://x/api/docs/my-doc"), { params: Promise.resolve({ slug: "my-doc" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ slug: "my-doc", title: "Front title", markdown: md, decisions: {} });
    expect(body.issues).toEqual([
      {
        id: "first",
        title: "First",
        text: "text",
        html: "<p>text</p>",
        card: "t_abc123",
        screenshots: [{ alt: "s", url: "https://a.b/c.png" }],
      },
      { id: "second", title: "Second", text: "more", html: "<p>more</p>", screenshots: [] },
    ]);
  });

  it("GET /api/docs/[slug] serves sanitised output for the R1 payloads", async () => {
    const payloads = [
      "`a\n\n<script>alert(1)</script>\n\n`",
      "\\`<img src=x onerror=alert(1)>`",
      "<div>\n```\n<script>alert(2)</script>\n```\n</div>",
      "> [r]: javascript:alert(3)\n\n[click][r]",
      "- [r]: javascript:alert(5)\n\n[go][r]",
      "[a [b] c](javascript:alert(4))",
      "[x](javascript:a((1)))",
      "![a [b]](data:image/svg+xml,x)",
    ];
    const markdown = payloads.map((p, n) => `## P${n + 1}\n${p}\n`).join("");
    expect((await publishPOST(post({ slug: "xss", markdown }))).status).toBe(201);
    const res = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "xss" }) });
    const body = await res.json();
    expect(body.issues).toHaveLength(8);
    for (const issue of body.issues) {
      const out = JSON.stringify([issue.text, issue.html, issue.screenshots]);
      expect(out).not.toMatch(/<script|onerror|javascript:|data:/i);
    }
  });

  // L3: corrupt or incomplete meta must never turn reads into 500s.
  describe("corrupt meta files", () => {
    async function writeMeta(slug: string, content: string) {
      await fs.mkdir(path.join(dir, "docs"), { recursive: true });
      await fs.writeFile(path.join(dir, "docs", `${slug}.md`), "## a\n");
      await fs.writeFile(path.join(dir, "docs", `${slug}.meta.json`), content);
    }
    const corrupt: Array<[string, string]> = [
      ["truncated JSON", '{"title": "x", "slug": "bad'],
      ["empty file", ""],
      ["JSON null", "null"],
      ["JSON array", "[]"],
      ["missing updatedAt", JSON.stringify({ title: "t", slug: "bad", board: "b" })],
      ["non-string updatedAt", JSON.stringify({ title: "t", slug: "bad", board: "b", updatedAt: 5 })],
      ["unparsable updatedAt", JSON.stringify({ title: "t", slug: "bad", board: "b", updatedAt: "yesterday" })],
      ["missing slug", JSON.stringify({ title: "t", board: "b", updatedAt: new Date().toISOString() })],
      ["traversal slug in meta", JSON.stringify({ title: "t", slug: "../x", board: "b", updatedAt: new Date().toISOString() })],
      ["slug mismatch", JSON.stringify({ title: "t", slug: "other", board: "b", updatedAt: new Date().toISOString() })],
    ];
    it.each(corrupt)("%s: list skips it, doc route 404s, good docs still served", async (_n, content) => {
      await publishPOST(post({ slug: "good", markdown: md }));
      await writeMeta("bad", content);

      const list = await listGET(new Request("http://x/api/docs"));
      expect(list.status).toBe(200);
      expect((await list.json()).docs.map((d: { slug: string }) => d.slug)).toEqual(["good"]);

      const doc = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "bad" }) });
      expect(doc.status).toBe(404);
      const good = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "good" }) });
      expect(good.status).toBe(200);
    });

    it("list never reads the markdown: a damaged .md does not change the stored issue count", async () => {
      await publishPOST(post({ slug: "fm", markdown: md }));
      await fs.writeFile(path.join(dir, "docs", "fm.md"), "---\n: [broken\n---\n## a\n");
      const list = await listGET(new Request("http://x/api/docs"));
      expect(list.status).toBe(200);
      expect((await list.json()).docs[0]).toMatchObject({ slug: "fm", issues: 2 });
    });

    it("a meta without issueCount (pre-fix2 layout) is skipped by the list and 404s", async () => {
      await publishPOST(post({ slug: "legacy", markdown: md }));
      const metaFile = path.join(dir, "docs", "legacy.meta.json");
      const meta = JSON.parse(await fs.readFile(metaFile, "utf8"));
      delete meta.issueCount;
      await fs.writeFile(metaFile, JSON.stringify(meta));
      expect((await (await listGET(new Request("http://x/api/docs"))).json()).docs).toEqual([]);
      const doc = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "legacy" }) });
      expect(doc.status).toBe(404);
    });

    it("a missing or corrupt issues file makes the doc unreadable (404), not a 500", async () => {
      await publishPOST(post({ slug: "noissues", markdown: md }));
      const file = path.join(dir, "docs", "noissues.issues.json");
      for (const content of [null, "", "{not json", "{}", "[1]"]) {
        if (content === null) await fs.rm(file);
        else await fs.writeFile(file, content);
        const doc = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "noissues" }) });
        expect(doc.status).toBe(404);
      }
    });
  });

  it("404 for unknown slug and 400 for invalid slug", async () => {
    const nf = await docGET(new Request("http://x"), { params: Promise.resolve({ slug: "nope" }) });
    expect(nf.status).toBe(404);
    for (const slug of ["../x", "A", "a b"]) {
      const r = await docGET(new Request("http://x"), { params: Promise.resolve({ slug }) });
      expect(r.status).toBe(400);
    }
  });
});

describe("GET /api/health", () => {
  it("reports status, branch and commit", async () => {
    const body = await healthGET().json();
    expect(body.status).toBe("ok");
    expect(typeof body.branch).toBe("string");
    expect(typeof body.commit).toBe("string");
  });
});
