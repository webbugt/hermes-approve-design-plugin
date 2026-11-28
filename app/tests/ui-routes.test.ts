import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getUpload } from "@/app/uploads/[file]/route";
import { listDecisionRows, listDocRows } from "@/lib/dashboard";
import { parseFilters } from "@/lib/filters";
import { proxy } from "@/proxy";
import { parseDocument } from "@/lib/parser";
import { putDecision, saveDocument } from "@/lib/storage";

let dir: string;
const OLD_ENV = { ...process.env };

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "hadp-ui-"));
  process.env.DATA_DIR = dir;
  delete process.env.APP_ALLOWED_HOSTS;
});
afterEach(async () => {
  process.env = { ...OLD_ENV };
  await fs.rm(dir, { recursive: true, force: true });
});

const ctx = (file: string) => ({ params: Promise.resolve({ file }) });

describe("proxy (Host check on reads, R2b L4)", () => {
  const call = (host: string | null) =>
    proxy(new NextRequest("http://127.0.0.1:3100/api/docs", host === null ? undefined : { headers: { host } }));

  it("lets loopback hosts through", () => {
    for (const h of ["127.0.0.1:3100", "localhost:3100", "[::1]:3100"]) {
      expect(call(h).status).toBe(200);
    }
  });
  it("refuses a rebound hostname with 403", () => {
    expect(call("evil.example:3100").status).toBe(403);
    expect(call("127.0.0.1.evil.example").status).toBe(403);
  });
  it("honours APP_ALLOWED_HOSTS", () => {
    process.env.APP_ALLOWED_HOSTS = "design.tailnet.ts.net";
    expect(call("design.tailnet.ts.net").status).toBe(200);
    expect(call("other.tailnet.ts.net").status).toBe(403);
  });
});

describe("GET /uploads/[file]", () => {
  it("serves a png with safe headers", async () => {
    await fs.mkdir(path.join(dir, "uploads"));
    await fs.writeFile(path.join(dir, "uploads", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await getUpload(new Request("http://127.0.0.1/uploads/shot.png"), ctx("shot.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
  it("404 for a missing file", async () => {
    expect((await getUpload(new Request("http://x/uploads/none.png"), ctx("none.png"))).status).toBe(404);
  });
  it.each(["../secret.png", "..%2Fsecret.png", ".hidden.png", "a/b.png", "x.svg", "x.html", "x.png.exe", "", "a\\b.png"])(
    "400 for %j",
    async (name) => {
      expect((await getUpload(new Request("http://x/uploads/y"), ctx(name))).status).toBe(400);
    },
  );
  it("does not follow a symlink-free traversal even when the file exists outside", async () => {
    await fs.writeFile(path.join(dir, "outside.png"), "x");
    expect((await getUpload(new Request("http://x/uploads/y"), ctx("../outside.png"))).status).toBe(400);
  });
});

describe("dashboard decision rows", () => {
  const md = "# Review\n\n## Slow login\nBody one.\n\n## Broken nav\nBody two.\n\n## Dark mode\nBody three.\n";

  async function seed() {
    await saveDocument({ slug: "demo", title: "Review", board: "b", markdown: md, issues: parseDocument(md).issues });
    await putDecision("demo", "slow-login", { category: "urgent", note: "customer escalation" }, new Date("2026-11-27T10:00:00Z"));
    await putDecision("demo", "broken-nav", { category: "phase", phase: "Phase 2" }, new Date("2026-11-28T10:00:00Z"));
  }

  it("lists decisions newest first with issue titles", async () => {
    await seed();
    const f = parseFilters(new URLSearchParams());
    const rows = await listDocRows(f);
    const dec = await listDecisionRows(rows, f);
    expect(dec.map((d) => [d.issueTitle, d.category, d.phase ?? null])).toEqual([
      ["Broken nav", "phase", "Phase 2"],
      ["Slow login", "urgent", null],
    ]);
  });

  it("a category filter limits decisions to that category; remaining keeps all", async () => {
    await seed();
    const urgent = parseFilters(new URLSearchParams("category=urgent"));
    expect((await listDecisionRows(await listDocRows(urgent), urgent)).map((d) => d.issueId)).toEqual(["slow-login"]);
    const rem = parseFilters(new URLSearchParams("category=remaining"));
    expect((await listDecisionRows(await listDocRows(rem), rem)).length).toBe(2);
  });

  it("is empty when no document matches", async () => {
    await seed();
    const f = parseFilters(new URLSearchParams("slug=other"));
    expect(await listDecisionRows(await listDocRows(f), f)).toEqual([]);
  });
});
