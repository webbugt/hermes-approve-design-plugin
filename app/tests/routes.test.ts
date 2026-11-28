import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as healthGET } from "@/app/api/health/route";
import { POST as publishPOST } from "@/app/api/publish/route";
import { GET as listGET } from "@/app/api/docs/route";
import { GET as docGET } from "@/app/api/docs/[slug]/route";
import { listDocuments, readDocument, saveDocument } from "@/lib/storage";

let dir: string;
const prevDataDir = process.env.DATA_DIR;
const prevBase = process.env.APP_BASE_URL;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-test-"));
  process.env.DATA_DIR = dir;
  delete process.env.APP_BASE_URL;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  if (prevBase === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = prevBase;
});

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
  });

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
    const res = await publishPOST(post({ slug: "ok", markdown: "## a\n" + "x".repeat(1024 * 1024 + 10) }));
    expect(res.status).toBe(413);
  });

  it("never writes outside DATA_DIR for traversal attempts", async () => {
    const parent = path.dirname(dir);
    const before = await fs.readdir(parent);
    for (const slug of ["../x", "..%2fx", "....//x", "/etc/x"]) {
      expect((await publishPOST(post({ slug, markdown: md }))).status).toBe(400);
    }
    expect(await fs.readdir(parent)).toEqual(before);
  });
});

describe("GET /api/docs and /api/docs/[slug]", () => {
  it("lists published docs with issue counts, newest first", async () => {
    await saveDocument({ slug: "old", title: "Old", board: "b", markdown: "## a\n" });
    await new Promise((r) => setTimeout(r, 5));
    await publishPOST(post({ slug: "new-one", markdown: md }));
    const body = await (await listGET()).json();
    expect(body.docs.map((d: { slug: string }) => d.slug)).toEqual(["new-one", "old"]);
    expect(body.docs[0]).toMatchObject({ title: "Front title", issues: 2, versionCount: 1 });
  });

  it("returns an empty list when nothing is published", async () => {
    expect(await (await listGET()).json()).toEqual({ docs: [] });
  });

  it("returns a document with parsed issues", async () => {
    await publishPOST(post({ slug: "my-doc", markdown: md }));
    const res = await docGET(new Request("http://x/api/docs/my-doc"), { params: Promise.resolve({ slug: "my-doc" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ slug: "my-doc", title: "Front title", markdown: md, decisions: {} });
    expect(body.issues).toEqual([
      { id: "first", title: "First", text: "text", card: "t_abc123", screenshots: [{ alt: "s", url: "https://a.b/c.png" }] },
      { id: "second", title: "Second", text: "more", screenshots: [] },
    ]);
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
