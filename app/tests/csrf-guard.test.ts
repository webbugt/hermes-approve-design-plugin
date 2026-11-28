import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as confirmPOST } from "@/app/api/docs/[slug]/confirm/route";
import { PUT as decisionPUT } from "@/app/api/docs/[slug]/decisions/[issueId]/route";
import { POST as publishPOST } from "@/app/api/publish/route";
import { guardStateChange } from "@/lib/http";
import { putDecision, saveDocument } from "@/lib/storage";
import { validatePublishBody } from "@/lib/validation";

let dir: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["DATA_DIR", "APP_ALLOWED_HOSTS", "HERMES_APPLY_WEBHOOK_URL", "HERMES_APPLY_WEBHOOK_SECRET"];
const MD = "# Doc\n## Alpha\nfirst\n## Beta\nsecond\n";

beforeEach(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-csrf-"));
  process.env.DATA_DIR = dir;
  delete process.env.APP_ALLOWED_HOSTS;
  // A webhook that would fire if a rejected confirm got through.
  process.env.HERMES_APPLY_WEBHOOK_URL = "http://127.0.0.1:3199/hook";
  process.env.HERMES_APPLY_WEBHOOK_SECRET = "s";
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const JSON_CT = { "content-type": "application/json" };

async function seed(slug = "doc"): Promise<void> {
  const input = validatePublishBody({ slug, markdown: MD });
  await saveDocument({ slug, title: input.title, board: input.board, markdown: MD, issues: input.parsed.issues });
  await putDecision(slug, "alpha", { category: "urgent" });
}

type Hdrs = Record<string, string>;
const publish = (headers: Hdrs, host = "127.0.0.1:3141") =>
  publishPOST(
    new Request("http://127.0.0.1:3141/api/publish", {
      method: "POST",
      headers: { host, ...headers },
      body: JSON.stringify({ slug: "pub", markdown: MD }),
    }),
  );
const decide = (headers: Hdrs, host = "127.0.0.1:3141") =>
  decisionPUT(
    new Request("http://127.0.0.1:3141/api/docs/doc/decisions/beta", {
      method: "PUT",
      headers: { host, ...headers },
      body: JSON.stringify({ category: "ignored" }),
    }),
    { params: Promise.resolve({ slug: "doc", issueId: "beta" }) },
  );
const confirm = (headers: Hdrs, host = "127.0.0.1:3141", body: string | undefined = "{}") =>
  confirmPOST(
    new Request("http://127.0.0.1:3141/api/docs/doc/confirm", { method: "POST", headers: { host, ...headers }, body }),
    { params: Promise.resolve({ slug: "doc" }) },
  );

async function planFiles(): Promise<string[]> {
  try {
    return await fs.readdir(path.join(dir, "plans"));
  } catch {
    return [];
  }
}

describe("guardStateChange: unit", () => {
  const req = (headers: Hdrs, url = "http://127.0.0.1:3141/x") => new Request(url, { method: "POST", headers });

  it("passes curl-style requests (no Origin, no Sec-Fetch-Site) with a loopback Host and JSON", () => {
    for (const host of ["127.0.0.1:3141", "localhost:3141", "[::1]:3141", "LOCALHOST:3100"]) {
      expect(guardStateChange(req({ host, ...JSON_CT }))).toBeNull();
    }
  });

  it("accepts a JSON content type with parameters and any case", () => {
    expect(guardStateChange(req({ ...JSON_CT, "content-type": "Application/JSON; charset=utf-8" }))).toBeNull();
  });

  it("falls back to the URL host when no Host header is present", () => {
    expect(guardStateChange(new Request("http://127.0.0.1:3141/x", { method: "POST", headers: JSON_CT }))).toBeNull();
    expect(guardStateChange(new Request("http://evil.example/x", { method: "POST", headers: JSON_CT }))?.status).toBe(403);
  });

  it("passes same-origin browser requests (Sec-Fetch-Site same-origin / none, matching Origin)", () => {
    const h = { host: "127.0.0.1:3141", ...JSON_CT };
    expect(guardStateChange(req({ ...h, "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:3141" }))).toBeNull();
    expect(guardStateChange(req({ ...h, "sec-fetch-site": "none" }))).toBeNull();
  });

  it("rejects every other Sec-Fetch-Site value", () => {
    for (const site of ["cross-site", "same-site", "bogus", ""]) {
      const res = guardStateChange(req({ host: "127.0.0.1:3141", ...JSON_CT, "sec-fetch-site": site }));
      expect(res?.status, site).toBe(403);
    }
  });

  it("rejects Origin whose host:port differs from Host, including 'null' and garbage", () => {
    const base = { host: "127.0.0.1:3141", ...JSON_CT };
    for (const origin of ["https://evil.example", "http://127.0.0.1:9999", "http://localhost:3141", "null", "not a url"]) {
      expect(guardStateChange(req({ ...base, origin }))?.status, origin).toBe(403);
    }
  });

  it("rejects malformed Host values", () => {
    for (const host of ["127.0.0.1:3141@evil.example", "127.0.0.1:3141/x", "127.0.0.1:99999x", "127.0.0.1 evil.example"]) {
      const res = guardStateChange(new Request("http://127.0.0.1:3141/x", { method: "POST", headers: { ...JSON_CT, host } }));
      expect(res?.status, host).toBe(403);
    }
  });

  it("APP_ALLOWED_HOSTS: bare name allows any port, name:port only that port, still case-insensitive", () => {
    process.env.APP_ALLOWED_HOSTS = "Design.tail1234.ts.net, other.example:8080";
    const ok = (host: string) => guardStateChange(req({ host, ...JSON_CT }));
    expect(ok("design.tail1234.ts.net")).toBeNull();
    expect(ok("design.tail1234.ts.net:3141")).toBeNull();
    expect(ok("other.example:8080")).toBeNull();
    expect(ok("other.example:9090")?.status).toBe(403);
    expect(ok("other.example")?.status).toBe(403);
    expect(ok("evil.example:3141")?.status).toBe(403);
  });

  it("content type: 415 for missing, text/plain, form types and JSON lookalikes", () => {
    const base = { host: "127.0.0.1:3141" };
    for (const ct of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", "text/json"]) {
      const res = guardStateChange(req(ct === undefined ? base : { ...base, "content-type": ct }));
      expect(res?.status, String(ct)).toBe(415);
    }
  });

  it("checks Host first, then provenance, then content type", () => {
    // wrong Host + cross-site + text/plain -> Host wins
    expect(guardStateChange(req({ host: "evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" }))?.status).toBe(403);
    // cross-site text/plain on a good Host is a 403, not a 415
    expect(guardStateChange(req({ host: "127.0.0.1:3141", "sec-fetch-site": "cross-site", "content-type": "text/plain" }))?.status).toBe(403);
  });
});

describe("POST /api/publish", () => {
  it("allows the curl-style path", async () => {
    expect((await publish(JSON_CT)).status).toBe(201);
  });
  it("allows a same-origin browser request", async () => {
    expect((await publish({ ...JSON_CT, origin: "http://127.0.0.1:3141", "sec-fetch-site": "same-origin" })).status).toBe(201);
  });
  it("403 cross-site (Sec-Fetch-Site) even with text/plain (the R2 repro)", async () => {
    const res = await publish({ "content-type": "text/plain", origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(await fs.readdir(dir)).not.toContain("docs");
  });
  it("403 on Origin mismatch without Sec-Fetch-Site", async () => {
    expect((await publish({ ...JSON_CT, origin: "https://evil.example" })).status).toBe(403);
  });
  it("403 on a non-loopback Host (DNS rebinding)", async () => {
    expect((await publish(JSON_CT, "evil.example:3141")).status).toBe(403);
  });
  it("415 on text/plain and on a missing content type", async () => {
    expect((await publish({ "content-type": "text/plain" })).status).toBe(415);
    expect((await publish({})).status).toBe(415);
  });
  it("nothing is written for any rejection", async () => {
    await publish({ "content-type": "text/plain" });
    await publish(JSON_CT, "evil.example");
    await publish({ ...JSON_CT, "sec-fetch-site": "cross-site" });
    expect(await fs.readdir(dir)).not.toContain("docs");
  });
});

describe("PUT /api/docs/[slug]/decisions/[issueId]", () => {
  beforeEach(async () => {
    await seed();
  });
  it("allows the curl-style path", async () => {
    expect((await decide(JSON_CT)).status).toBe(200);
  });
  it("403 cross-site, 403 Origin mismatch, 403 bad Host, 415 wrong content type", async () => {
    expect((await decide({ ...JSON_CT, "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status).toBe(403);
    expect((await decide({ ...JSON_CT, origin: "https://evil.example" })).status).toBe(403);
    expect((await decide(JSON_CT, "evil.example:3141")).status).toBe(403);
    expect((await decide({ "content-type": "text/plain" })).status).toBe(415);
    expect((await decide({})).status).toBe(415);
  });
  it("a rejected request does not change the decision", async () => {
    await decide({ ...JSON_CT, "sec-fetch-site": "cross-site" });
    const stored = JSON.parse(await fs.readFile(path.join(dir, "decisions", "doc.json"), "utf8"));
    expect(Object.keys(stored)).not.toContain("beta");
  });
});

describe("POST /api/docs/[slug]/confirm", () => {
  beforeEach(async () => {
    await seed();
  });
  it("allows the curl-style path with {} and with an empty body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    expect((await confirm(JSON_CT)).status).toBe(201);
    expect((await confirm(JSON_CT, "127.0.0.1:3141", undefined)).status).toBe(201);
  });
  it("403 cross-site with no content-type (the R2 repro): no plan, no webhook", async () => {
    const f = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", f);
    const res = await confirm({ origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(f).not.toHaveBeenCalled();
    expect(await planFiles()).toEqual([]);
  });
  it("403 on Origin mismatch alone", async () => {
    expect((await confirm({ ...JSON_CT, origin: "https://evil.example" })).status).toBe(403);
    expect(await planFiles()).toEqual([]);
  });
  it("403 on Host evil.example:3141 (the R2 repro): no plan, no webhook", async () => {
    const f = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", f);
    expect((await confirm(JSON_CT, "evil.example:3141")).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
    expect(await planFiles()).toEqual([]);
  });
  it("415 without application/json, and nothing is created", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect((await confirm({})).status).toBe(415);
    expect((await confirm({ "content-type": "text/plain" })).status).toBe(415);
    expect(f).not.toHaveBeenCalled();
    expect(await planFiles()).toEqual([]);
  });
  it("APP_ALLOWED_HOSTS lets an extra host through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    process.env.APP_ALLOWED_HOSTS = "design.tail1234.ts.net";
    const res = await confirm({ ...JSON_CT, origin: "https://design.tail1234.ts.net:3141" }, "design.tail1234.ts.net:3141");
    expect(res.status).toBe(201);
  });
});
