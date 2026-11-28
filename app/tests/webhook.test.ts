import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Plan } from "@/lib/plan";
import { buildWebhookPayload, sendPlanWebhook, signWebhook } from "@/lib/webhook";

const plan: Plan = {
  planId: "plan-00000000-0000000000000000",
  slug: "doc",
  board: "bd",
  createdAt: "2026-11-28T09:00:00.000Z",
  status: "pending_apply",
  items: [{ issueId: "a" } as Plan["items"][number], { issueId: "b" } as Plan["items"][number]],
  remaining: ["c"],
};

describe("signWebhook", () => {
  it("matches an independently computed vector (Hermes generic V2: HMAC-SHA256 of '<ts>.<body>')", () => {
    // Computed with Python's hmac/hashlib, mirroring gateway/platforms/webhook.py.
    expect(signWebhook("s3cret", "1795851426", '{"event":"plan.confirmed","planId":"plan-x"}')).toBe(
      "c2bcfa85ec37fd9b64330723de5c184950e2b37ab7d7fe58c129cedb62c0c7c1",
    );
  });

  it("depends on secret, timestamp and body", () => {
    const base = signWebhook("k", "1", "b");
    expect(signWebhook("k2", "1", "b")).not.toBe(base);
    expect(signWebhook("k", "2", "b")).not.toBe(base);
    expect(signWebhook("k", "1", "b2")).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("buildWebhookPayload", () => {
  it("carries ids and counts, not issue text", () => {
    expect(buildWebhookPayload(plan)).toEqual({
      event: "plan.confirmed",
      planId: plan.planId,
      slug: "doc",
      board: "bd",
      createdAt: plan.createdAt,
      status: "pending_apply",
      applied: 2,
      remaining: 1,
      remainingIssues: ["c"],
    });
  });
});

describe("sendPlanWebhook", () => {
  const env = { HERMES_APPLY_WEBHOOK_URL: "http://127.0.0.1:3199/hook", HERMES_APPLY_WEBHOOK_SECRET: "topsecret" };

  it("is disabled without a URL (and never calls fetch)", async () => {
    const f = vi.fn();
    expect(await sendPlanWebhook(plan, { env: {}, fetchImpl: f as unknown as typeof fetch })).toEqual({ result: "disabled" });
    expect(await sendPlanWebhook(plan, { env: { HERMES_APPLY_WEBHOOK_URL: "  " }, fetchImpl: f as unknown as typeof fetch })).toEqual({
      result: "disabled",
    });
    expect(f).not.toHaveBeenCalled();
  });

  it("sends a signed POST: body, timestamp header and signature verify with the secret", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = vi.fn(async (url: URL | string, init: RequestInit) => {
      seen = { url: String(url), init };
      return new Response("ok", { status: 200 });
    });
    const out = await sendPlanWebhook(plan, { env, fetchImpl: f as unknown as typeof fetch, nowMs: 1795851426123 });
    expect(out).toEqual({ result: "sent", httpStatus: 200 });
    expect(f).toHaveBeenCalledTimes(1);
    expect(seen!.url).toBe("http://127.0.0.1:3199/hook");
    expect(seen!.init.method).toBe("POST");
    expect(seen!.init.redirect).toBe("manual");

    const headers = seen!.init.headers as Record<string, string>;
    const body = seen!.init.body as string;
    expect(JSON.parse(body)).toEqual(buildWebhookPayload(plan));
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-webhook-event"]).toBe("plan.confirmed");
    expect(headers["x-webhook-timestamp"]).toBe("1795851426"); // integer seconds
    const expected = createHmac("sha256", "topsecret").update(`1795851426.${body}`).digest("hex");
    expect(headers["x-webhook-signature-v2"]).toBe(expected);
    // The secret itself is never sent.
    expect(JSON.stringify(seen)).not.toContain("topsecret");
  });

  it("fails closed without a secret: nothing is sent", async () => {
    const f = vi.fn();
    for (const secret of [undefined, "", "   "]) {
      const out = await sendPlanWebhook(plan, {
        env: { HERMES_APPLY_WEBHOOK_URL: env.HERMES_APPLY_WEBHOOK_URL, HERMES_APPLY_WEBHOOK_SECRET: secret },
        fetchImpl: f as unknown as typeof fetch,
      });
      expect(out.result).toBe("skipped");
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("signs with the secret exactly as configured (no trimming)", async () => {
    for (const secret of ["  padded secret\n", "trailing ", "\tleading"]) {
      let seen: RequestInit | undefined;
      const f = vi.fn(async (_u: URL | string, init: RequestInit) => {
        seen = init;
        return new Response("ok", { status: 200 });
      });
      const out = await sendPlanWebhook(plan, {
        env: { HERMES_APPLY_WEBHOOK_URL: env.HERMES_APPLY_WEBHOOK_URL, HERMES_APPLY_WEBHOOK_SECRET: secret },
        fetchImpl: f as unknown as typeof fetch,
        nowMs: 1795851426123,
      });
      expect(out.result).toBe("sent");
      const sig = (seen!.headers as Record<string, string>)["x-webhook-signature-v2"];
      const body = seen!.body as string;
      expect(sig).toBe(createHmac("sha256", secret).update(`1795851426.${body}`).digest("hex"));
      expect(sig).not.toBe(createHmac("sha256", secret.trim()).update(`1795851426.${body}`).digest("hex"));
    }
  });

  it("skips invalid or non-http URLs", async () => {
    const f = vi.fn();
    for (const url of ["not a url", "file:///etc/passwd", "ftp://x/y", "javascript:alert(1)"]) {
      const out = await sendPlanWebhook(plan, {
        env: { HERMES_APPLY_WEBHOOK_URL: url, HERMES_APPLY_WEBHOOK_SECRET: "k" },
        fetchImpl: f as unknown as typeof fetch,
      });
      expect(out.result).toBe("skipped");
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("reports non-2xx, redirects, network errors and timeouts as failed, without throwing", async () => {
    const mk = (impl: () => Promise<Response>) => ({ env, fetchImpl: vi.fn(impl) as unknown as typeof fetch });
    expect(await sendPlanWebhook(plan, mk(async () => new Response("no", { status: 401 })))).toEqual({
      result: "failed",
      reason: "receiver answered HTTP 401",
    });
    expect((await sendPlanWebhook(plan, mk(async () => new Response(null, { status: 302 })))).result).toBe("failed");
    expect(
      await sendPlanWebhook(plan, mk(async () => Promise.reject(new TypeError("fetch failed secret=topsecret")))),
    ).toEqual({ result: "failed", reason: "network error" });
    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    expect(await sendPlanWebhook(plan, mk(async () => Promise.reject(timeout)))).toEqual({ result: "failed", reason: "timeout" });
  });

  it("really times out against a hanging fetch", async () => {
    const hang = ((_u: unknown, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal!.addEventListener("abort", () => rej(init.signal!.reason));
      })) as unknown as typeof fetch;
    const out = await sendPlanWebhook(plan, { env, fetchImpl: hang, timeoutMs: 30 });
    expect(out).toEqual({ result: "failed", reason: "timeout" });
  });
});
