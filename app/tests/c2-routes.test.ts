import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as docGET } from "@/app/api/docs/[slug]/route";
import { PUT as decisionPUT } from "@/app/api/docs/[slug]/decisions/[issueId]/route";
import { POST as confirmPOST } from "@/app/api/docs/[slug]/confirm/route";
import { GET as listGET } from "@/app/api/docs/route";
import { GET as plansGET } from "@/app/api/plans/route";
import { POST as publishPOST } from "@/app/api/publish/route";
import { putDecision, saveDocument } from "@/lib/storage";
import { validatePublishBody } from "@/lib/validation";

let dir: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["DATA_DIR", "HERMES_APPLY_WEBHOOK_URL", "HERMES_APPLY_WEBHOOK_SECRET"];

beforeEach(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "hadp-c2-"));
  process.env.DATA_DIR = dir;
  delete process.env.HERMES_APPLY_WEBHOOK_URL;
  delete process.env.HERMES_APPLY_WEBHOOK_SECRET;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const MD = "# Doc\n## Alpha\n<!-- card: t_abc123 -->\nfirst issue\n## Beta\nsecond ![shot](https://a.b/c.png)\n## Gamma\nthird\n## Delta\nfourth\n";

/** Seed a document quickly (in-process parse; publish itself is covered by routes.test.ts). */
async function seed(slug: string, markdown = MD, board?: string): Promise<void> {
  const input = validatePublishBody({ slug, markdown, board });
  await saveDocument({ slug, title: input.title, board: input.board, markdown, issues: input.parsed.issues });
}

const url = (p: string) => `http://127.0.0.1:3100${p}`;
function put(slug: string, issueId: string, body: unknown, raw = false): Promise<Response> {
  return decisionPUT(
    new Request(url(`/api/docs/${slug}/decisions/${issueId}`), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: raw ? (body as string) : JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug, issueId }) },
  );
}
const confirm = (slug: string) =>
  confirmPOST(
    new Request(url(`/api/docs/${slug}/confirm`), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    { params: Promise.resolve({ slug }) },
  );
const list = (query = "") => listGET(new Request(url(`/api/docs${query}`)));
const plans = (query = "") => plansGET(new Request(url(`/api/plans${query}`)));
const getDoc = (slug: string) => docGET(new Request(url(`/api/docs/${slug}`)), { params: Promise.resolve({ slug }) });

describe("PUT /api/docs/[slug]/decisions/[issueId]", () => {
  beforeEach(() => seed("doc"));

  it("stores a decision and reports progress", async () => {
    const res = await put("doc", "alpha", { category: "urgent", note: "now" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      slug: "doc",
      issueId: "alpha",
      decision: { category: "urgent", note: "now" },
      progress: { decided: 1, remaining: 3, total: 4 },
    });
    expect(Date.parse(json.decision.decidedAt)).not.toBeNaN();

    const file = JSON.parse(await fs.readFile(path.join(dir, "decisions", "doc.json"), "utf8"));
    expect(file.alpha).toEqual(json.decision);
  });

  it("requires a phase name for category phase and stores it", async () => {
    expect((await put("doc", "alpha", { category: "phase" })).status).toBe(400);
    expect((await put("doc", "alpha", { category: "phase", phase: "  " })).status).toBe(400);
    const ok = await put("doc", "alpha", { category: "phase", phase: "Phase 1" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).decision).toMatchObject({ category: "phase", phase: "Phase 1" });
    // nothing was stored by the failed attempts
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(dir, "decisions", "doc.json"), "utf8")))).toEqual(["alpha"]);
  });

  it("overwrites an earlier decision and drops the stale phase", async () => {
    await put("doc", "beta", { category: "phase", phase: "P1", note: "n1" });
    const res = await put("doc", "beta", { category: "ignored" });
    expect(res.status).toBe(200);
    const stored = JSON.parse(await fs.readFile(path.join(dir, "decisions", "doc.json"), "utf8"));
    expect(stored.beta.category).toBe("ignored");
    expect(stored.beta.phase).toBeUndefined();
    expect(stored.beta.note).toBeUndefined();
    expect((await res.json()).progress.decided).toBe(1); // overwrite does not double count
  });

  it("rejects an unknown category", async () => {
    for (const category of ["later", "remaining", "", 5, null]) {
      expect((await put("doc", "alpha", { category })).status).toBe(400);
    }
  });

  it("400 for bad slug, bad issue id, bad JSON, non-object body", async () => {
    expect((await put("Bad_Slug", "alpha", { category: "urgent" })).status).toBe(400);
    expect((await put("..", "alpha", { category: "urgent" })).status).toBe(400);
    expect((await put("doc", "../etc", { category: "urgent" })).status).toBe(400);
    expect((await put("doc", "Alpha", { category: "urgent" })).status).toBe(400);
    expect((await put("doc", "alpha", "{nope", true)).status).toBe(400);
    expect((await put("doc", "alpha", "[]", true)).status).toBe(400);
    expect((await put("doc", "alpha", "null", true)).status).toBe(400);
  });

  it("404 for unknown document and unknown issue; nothing written", async () => {
    expect((await put("missing", "alpha", { category: "urgent" })).status).toBe(404);
    expect((await put("doc", "no-such-issue", { category: "urgent" })).status).toBe(404);
    expect((await put("doc", "constructor", { category: "urgent" })).status).toBe(404);
    await expect(fs.access(path.join(dir, "decisions", "doc.json"))).rejects.toThrow();
  });

  it("413 for an oversized body", async () => {
    const res = await put("doc", "alpha", { category: "urgent", note: "x".repeat(40_000) });
    expect(res.status).toBe(413);
  });

  it("concurrent decisions on one document are all kept", async () => {
    const ids = ["alpha", "beta", "gamma", "delta"];
    const rs = await Promise.all(ids.map((id) => put("doc", id, { category: "not-urgent" })));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const stored = JSON.parse(await fs.readFile(path.join(dir, "decisions", "doc.json"), "utf8"));
    expect(Object.keys(stored).sort()).toEqual([...ids].sort());
  });

  it("GET /api/docs/[slug] returns the decisions", async () => {
    await put("doc", "alpha", { category: "phase", phase: "P1" });
    const json = await (await getDoc("doc")).json();
    expect(json.decisions.alpha).toMatchObject({ category: "phase", phase: "P1" });
    expect(json.issueIds).toBeUndefined();
    expect(json.issueCount).toBeUndefined();
  });
});

describe("POST /api/docs/[slug]/confirm", () => {
  beforeEach(() => seed("doc", MD, "my-board"));

  it("201 with counts; writes a pending_apply plan with items and remaining", async () => {
    await put("doc", "alpha", { category: "urgent" }); // has card t_abc123
    await put("doc", "beta", { category: "phase", phase: "Backend", note: "later" });
    await put("doc", "gamma", { category: "ignored" });

    const res = await confirm("doc");
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json).toMatchObject({ applied: 3, remaining: 1, webhook: { result: "disabled" } });
    expect(json.planId).toMatch(/^plan-[0-9a-z]{8,12}-[0-9a-f]{16}$/);

    const plan = JSON.parse(await fs.readFile(path.join(dir, "plans", `${json.planId}.json`), "utf8"));
    expect(plan).toMatchObject({ planId: json.planId, slug: "doc", board: "my-board", status: "pending_apply", remaining: ["delta"] });
    expect(plan.items.map((i: { issueId: string }) => i.issueId)).toEqual(["alpha", "beta", "gamma"]);
    const [a, b, g] = plan.items;
    expect(a).toMatchObject({ action: "update", card: "t_abc123", priority: "high" });
    expect(b).toMatchObject({ action: "create", cardTitle: "[Backend] Beta", priority: "normal", note: "later" });
    expect(b.screenshots).toHaveLength(1);
    expect(g).toMatchObject({ action: "skip", priority: null });
  });

  it("each confirm call gets its own plan id; later decisions show up in the later plan", async () => {
    await put("doc", "alpha", { category: "urgent" });
    const first = await (await confirm("doc")).json();
    await put("doc", "beta", { category: "urgent" });
    const second = await (await confirm("doc")).json();
    expect(second.planId).not.toBe(first.planId);
    expect(first).toMatchObject({ applied: 1, remaining: 3 });
    expect(second).toMatchObject({ applied: 2, remaining: 2 });
    const files = await fs.readdir(path.join(dir, "plans"));
    expect(files.sort()).toEqual([`${first.planId}.json`, `${second.planId}.json`].sort());
  });

  it("everything decided: remaining is 0", async () => {
    for (const id of ["alpha", "beta", "gamma", "delta"]) await put("doc", id, { category: "not-urgent" });
    expect(await (await confirm("doc")).json()).toMatchObject({ applied: 4, remaining: 0 });
  });

  it("nothing decided: 409, no plan file, no webhook", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    process.env.HERMES_APPLY_WEBHOOK_URL = "http://127.0.0.1:3199/hook";
    process.env.HERMES_APPLY_WEBHOOK_SECRET = "k";
    const res = await confirm("doc");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ remaining: 4 });
    await expect(fs.access(path.join(dir, "plans"))).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404 for an unknown document, 400 for a bad slug", async () => {
    expect((await confirm("nope")).status).toBe(404);
    expect((await confirm("Bad..Slug")).status).toBe(400);
  });

  it("ignores decisions of issues removed by a republish", async () => {
    await put("doc", "delta", { category: "urgent" });
    await put("doc", "alpha", { category: "urgent" });
    await seed("doc", "## Alpha\nonly\n");
    const json = await (await confirm("doc")).json();
    expect(json).toMatchObject({ applied: 1, remaining: 0 });
  });

  describe("webhook", () => {
    beforeEach(async () => {
      await put("doc", "alpha", { category: "urgent" });
      process.env.HERMES_APPLY_WEBHOOK_URL = "http://127.0.0.1:3199/hook";
      process.env.HERMES_APPLY_WEBHOOK_SECRET = "topsecret";
    });

    it("posts a signed notification after the plan file exists", async () => {
      let seen: { url: string; init: RequestInit; planFileExisted: boolean } | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (u: URL, init: RequestInit) => {
          const body = JSON.parse(init.body as string);
          const planFileExisted = await fs
            .access(path.join(dir, "plans", `${body.planId}.json`))
            .then(() => true, () => false);
          seen = { url: String(u), init, planFileExisted };
          return new Response("{}", { status: 202 });
        }),
      );
      const res = await confirm("doc");
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.webhook).toEqual({ result: "sent", httpStatus: 202 });
      expect(seen!.url).toBe("http://127.0.0.1:3199/hook");
      expect(seen!.planFileExisted).toBe(true);

      const headers = seen!.init.headers as Record<string, string>;
      const body = seen!.init.body as string;
      expect(JSON.parse(body)).toMatchObject({ event: "plan.confirmed", planId: json.planId, slug: "doc", applied: 1, remaining: 3 });
      const sig = createHmac("sha256", "topsecret").update(`${headers["x-webhook-timestamp"]}.${body}`).digest("hex");
      expect(headers["x-webhook-signature-v2"]).toBe(sig);
    });

    it("a failing receiver does not fail the confirm; the plan stays pending_apply", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const res = await confirm("doc");
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.webhook).toMatchObject({ result: "failed" });
      const plan = JSON.parse(await fs.readFile(path.join(dir, "plans", `${json.planId}.json`), "utf8"));
      expect(plan.status).toBe("pending_apply");
    });

    it("an unreachable receiver does not fail the confirm either", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const res = await confirm("doc");
      expect(res.status).toBe(201);
      expect((await res.json()).webhook).toMatchObject({ result: "failed", reason: "network error" });
    });

    it("URL without secret: nothing is sent, the plan is still written", async () => {
      delete process.env.HERMES_APPLY_WEBHOOK_SECRET;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const res = await confirm("doc");
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.webhook.result).toBe("skipped");
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await fs.readdir(path.join(dir, "plans"))).length).toBe(1);
    });

    it("the secret never appears in the response", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 200 })));
      expect(JSON.stringify(await (await confirm("doc")).json())).not.toContain("topsecret");
    });
  });
});

describe("GET /api/plans", () => {
  it("empty when nothing was confirmed", async () => {
    expect(await (await plans()).json()).toEqual({ plans: [] });
  });

  it("lists plans with status, newest first, filtered by slug", async () => {
    await seed("one");
    await seed("two");
    await put("one", "alpha", { category: "urgent" });
    await put("two", "alpha", { category: "urgent" });
    const p1 = await (await confirm("one")).json();
    await new Promise((r) => setTimeout(r, 5));
    const p2 = await (await confirm("two")).json();
    await new Promise((r) => setTimeout(r, 5));
    const p3 = await (await confirm("one")).json();

    const all = (await (await plans()).json()).plans;
    expect(all.map((p: { planId: string }) => p.planId)).toEqual([p3.planId, p2.planId, p1.planId]);
    expect(all.every((p: { status: string }) => p.status === "pending_apply")).toBe(true);

    const one = (await (await plans("?slug=one")).json()).plans;
    expect(one.map((p: { planId: string }) => p.planId)).toEqual([p3.planId, p1.planId]);
    expect(one[0].items[0]).toMatchObject({ issueId: "alpha", action: "update" });
    expect((await (await plans("?slug=unknown")).json()).plans).toEqual([]);
  });

  it("400 for an invalid slug", async () => {
    expect((await plans("?slug=../x")).status).toBe(400);
    expect((await plans("?slug=Bad")).status).toBe(400);
  });

  it("skips corrupt and foreign files in plans/", async () => {
    await seed("one");
    await put("one", "alpha", { category: "urgent" });
    const p = await (await confirm("one")).json();
    await fs.writeFile(path.join(dir, "plans", "plan-00000000-0000000000000000.json"), "{broken");
    await fs.writeFile(path.join(dir, "plans", "notes.json"), "{}");
    await fs.writeFile(path.join(dir, "plans", "../plans/readme.txt"), "x");
    const all = (await (await plans()).json()).plans;
    expect(all.map((x: { planId: string }) => x.planId)).toEqual([p.planId]);
  });

  it("reflects status written back by the apply side", async () => {
    await seed("one");
    await put("one", "alpha", { category: "urgent" });
    const p = await (await confirm("one")).json();
    const file = path.join(dir, "plans", `${p.planId}.json`);
    const plan = JSON.parse(await fs.readFile(file, "utf8"));
    plan.status = "applied";
    await fs.writeFile(file, JSON.stringify(plan));
    expect((await (await plans("?slug=one")).json()).plans[0].status).toBe("applied");
  });
});

describe("GET /api/docs filters (route level)", () => {
  async function names(query: string): Promise<string[]> {
    const res = await list(query);
    expect(res.status).toBe(200);
    return (await res.json()).docs.map((d: { slug: string }) => d.slug).sort();
  }

  /** Rewrite publishedAt in the meta file (publish always stamps "now"). */
  async function setPublished(slug: string, iso: string): Promise<void> {
    const f = path.join(dir, "docs", `${slug}.meta.json`);
    const meta = JSON.parse(await fs.readFile(f, "utf8"));
    meta.publishedAt = iso;
    meta.updatedAt = iso;
    await fs.writeFile(f, JSON.stringify(meta));
  }

  beforeEach(async () => {
    await seed("auth-redesign", "# Auth redesign\n## Login tokens\nrotate them\n## Sessions\nshorter\n", "board-a");
    await seed("billing", "# Billing\n## Invoices\nstripe\n## Refunds\nrare\n", "board-b");
    await seed("untouched", "# Untouched\n## Only\nx\n", "board-a");
    await setPublished("auth-redesign", "2026-11-10T00:00:00.000Z");
    await setPublished("billing", "2026-11-10T23:59:59.999Z");
    await setPublished("untouched", "2026-11-20T08:00:00.000Z");

    await put("auth-redesign", "login-tokens", { category: "phase", phase: "Backend", note: "hash ALGO check" });
    await put("billing", "invoices", { category: "ignored" });
    await put("billing", "refunds", { category: "not-urgent" });
    const c = await (await confirm("billing")).json();
    expect(c.applied).toBe(2);
  });

  it("returns rows with counts, status and plan status; legacy fields kept", async () => {
    const docs = (await (await list()).json()).docs as Array<Record<string, unknown>>;
    const by = Object.fromEntries(docs.map((d) => [d.slug as string, d]));
    expect(by["auth-redesign"]).toMatchObject({
      title: "Auth redesign",
      board: "board-a",
      issues: 2,
      decided: 1,
      remaining: 1,
      status: "open",
      planStatus: null,
      categories: { phase: 1, urgent: 0, "not-urgent": 0, ignored: 0 },
    });
    expect(by.billing).toMatchObject({
      issues: 2,
      decided: 2,
      remaining: 0,
      status: "complete",
      planStatus: "pending_apply",
      categories: { phase: 0, urgent: 0, "not-urgent": 1, ignored: 1 },
    });
    expect(by.untouched).toMatchObject({ decided: 0, remaining: 1, status: "open" });
    expect(by.billing.issueIds).toBeUndefined();
    expect(by.billing.issueCount).toBeUndefined();
  });

  it("slug", async () => expect(await names("?slug=billing")).toEqual(["billing"]));
  it("category", async () => {
    expect(await names("?category=phase")).toEqual(["auth-redesign"]);
    expect(await names("?category=ignored")).toEqual(["billing"]);
    expect(await names("?category=remaining")).toEqual(["auth-redesign", "untouched"]);
  });
  it("status", async () => {
    expect(await names("?status=complete")).toEqual(["billing"]);
    expect(await names("?status=open")).toEqual(["auth-redesign", "untouched"]);
    expect(await names("?status=pending_apply")).toEqual(["billing"]);
    expect(await names("?status=applied")).toEqual([]);
  });
  it("date range edges", async () => {
    expect(await names("?from=2026-11-10&to=2026-11-10")).toEqual(["auth-redesign", "billing"]);
    expect(await names("?from=2026-11-10T00:00:00.001Z&to=2026-11-10T23:59:59.998Z")).toEqual([]);
    expect(await names("?from=2026-11-11")).toEqual(["untouched"]);
  });
  it("q searches titles, issue text, phase and notes", async () => {
    expect(await names("?q=STRIPE")).toEqual(["billing"]);
    expect(await names("?q=login%20tokens")).toEqual(["auth-redesign"]);
    expect(await names("?q=backend")).toEqual(["auth-redesign"]);
    expect(await names("?q=algo")).toEqual(["auth-redesign"]);
    expect(await names("?q=board-a")).toEqual(["auth-redesign", "untouched"]);
    expect(await names("?q=nothing-matches")).toEqual([]);
  });
  it("combined", async () => {
    expect(await names("?category=ignored&status=complete&q=refunds")).toEqual(["billing"]);
    expect(await names("?category=remaining&from=2026-11-15")).toEqual(["untouched"]);
    expect(await names("?slug=billing&category=phase")).toEqual([]);
  });
  it("400 for invalid filter values", async () => {
    for (const q of ["?slug=Bad", "?category=x", "?status=x", "?from=nope", "?to=2026-02-31", "?from=2026-11-11&to=2026-11-10"]) {
      const res = await list(q);
      expect(res.status, q).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
    }
  });
  it("documents published before C2 (meta without issueIds) are still counted", async () => {
    const f = path.join(dir, "docs", "billing.meta.json");
    const meta = JSON.parse(await fs.readFile(f, "utf8"));
    delete meta.issueIds;
    await fs.writeFile(f, JSON.stringify(meta));
    const docs = (await (await list("?slug=billing")).json()).docs;
    expect(docs[0]).toMatchObject({ decided: 2, remaining: 0, status: "complete" });
  });
});

describe("end to end through publish", () => {
  it("publish -> decide -> confirm -> list", async () => {
    const pub = await publishPOST(
      new Request(url("/api/publish"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: "e2e", markdown: MD }),
      }),
    );
    expect(pub.status).toBe(201);
    expect((await put("e2e", "alpha", { category: "urgent" })).status).toBe(200);
    const c = await (await confirm("e2e")).json();
    expect(c).toMatchObject({ applied: 1, remaining: 3 });
    const doc = (await (await list("?slug=e2e")).json()).docs[0];
    expect(doc).toMatchObject({ decided: 1, remaining: 3, planStatus: "pending_apply" });
    await putDecision("e2e", "beta", { category: "ignored" });
    expect((await (await list("?slug=e2e")).json()).docs[0].decided).toBe(2);
  });
});
