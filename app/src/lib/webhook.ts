/**
 * SPEC F7 / section 9: notify Hermes that a plan is waiting to be applied.
 *
 * Signing follows the Hermes gateway webhook platform's "generic V2" scheme
 * (gateway/platforms/webhook.py): `X-Webhook-Timestamp` is integer unix
 * seconds and `X-Webhook-Signature-V2` is the hex HMAC-SHA256, keyed with the
 * shared secret, of `"<timestamp>.<raw body>"`. The timestamp is part of the
 * signed content, so a captured request cannot be replayed outside the
 * receiver's window.
 *
 * Fail closed: with a URL but no secret nothing is sent (an unsigned request
 * would be rejected by a secured receiver and accepted by an open one, and
 * the app must not decide that silently). The plan file is already written
 * before this runs, and it stays `pending_apply` whatever happens here.
 */
import { createHmac } from "node:crypto";
import type { Plan } from "./plan";

export const WEBHOOK_EVENT = "plan.confirmed";
export const WEBHOOK_TIMEOUT_MS = 5000;

export interface WebhookPayload {
  event: typeof WEBHOOK_EVENT;
  planId: string;
  slug: string;
  board: string;
  createdAt: string;
  status: Plan["status"];
  applied: number;
  remaining: number;
  remainingIssues: string[];
}

export type WebhookOutcome =
  | { result: "disabled" } // HERMES_APPLY_WEBHOOK_URL not set
  | { result: "skipped"; reason: string } // configured but not sendable (no secret, bad URL)
  | { result: "sent"; httpStatus: number }
  | { result: "failed"; reason: string };

export function buildWebhookPayload(plan: Plan): WebhookPayload {
  return {
    event: WEBHOOK_EVENT,
    planId: plan.planId,
    slug: plan.slug,
    board: plan.board,
    createdAt: plan.createdAt,
    status: plan.status,
    applied: plan.items.length,
    remaining: plan.remaining.length,
    remainingIssues: plan.remaining,
  };
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>`. */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export interface WebhookEnv {
  HERMES_APPLY_WEBHOOK_URL?: string;
  HERMES_APPLY_WEBHOOK_SECRET?: string;
}

export interface SendOptions {
  env?: WebhookEnv;
  fetchImpl?: typeof fetch;
  /** Unix milliseconds; injectable for tests. */
  nowMs?: number;
  timeoutMs?: number;
}

export async function sendPlanWebhook(plan: Plan, opts: SendOptions = {}): Promise<WebhookOutcome> {
  const env = opts.env ?? (process.env as WebhookEnv);
  const rawUrl = env.HERMES_APPLY_WEBHOOK_URL?.trim();
  if (!rawUrl) return { result: "disabled" };

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { result: "skipped", reason: "HERMES_APPLY_WEBHOOK_URL is not a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { result: "skipped", reason: "HERMES_APPLY_WEBHOOK_URL must be http(s)" };
  }
  // Sign with the secret exactly as configured; only empty or whitespace-only counts as unset.
  const secret = env.HERMES_APPLY_WEBHOOK_SECRET;
  if (secret === undefined || secret.trim() === "") {
    return { result: "skipped", reason: "HERMES_APPLY_WEBHOOK_SECRET is not set; refusing to send an unsigned webhook" };
  }

  const body = JSON.stringify(buildWebhookPayload(plan));
  const timestamp = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-event": WEBHOOK_EVENT,
        "x-webhook-timestamp": timestamp,
        "x-webhook-signature-v2": signWebhook(secret, timestamp, body),
      },
      body,
      redirect: "manual", // never forward the signed body to a redirect target
      signal: AbortSignal.timeout(opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS),
    });
    // Drain so the connection can be reused; the body is not needed.
    await res.arrayBuffer().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { result: "sent", httpStatus: res.status };
    return { result: "failed", reason: `receiver answered HTTP ${res.status}` };
  } catch (e) {
    const name = (e as Error)?.name;
    return { result: "failed", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network error" };
  }
}
