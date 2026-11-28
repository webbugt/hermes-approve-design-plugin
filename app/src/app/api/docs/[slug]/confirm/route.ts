import { guardStateChange } from "@/lib/http";
import { createPlan } from "@/lib/storage";
import { ValidationError, isValidSlug } from "@/lib/validation";
import { sendPlanWebhook } from "@/lib/webhook";

export const dynamic = "force-dynamic";

/**
 * Confirm the decisions made so far (SPEC D3, F7).
 * Writes plans/<planId>.json (status pending_apply) with every decided issue,
 * lists the undecided ones as `remaining` (not applied; the document stays
 * open), then notifies Hermes when HERMES_APPLY_WEBHOOK_URL is set. A webhook
 * problem never fails the confirm: the plan is already stored and stays
 * pending_apply, and the outcome is reported in `webhook`.
 * Nothing decided yet -> 409 and no plan file.
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const rejected = guardStateChange(req);
  if (rejected) return rejected;
  const { slug } = await ctx.params;
  if (!isValidSlug(slug)) return Response.json({ error: "invalid slug" }, { status: 400 });

  try {
    const plan = await createPlan(slug);
    if (!plan) return Response.json({ error: "not found" }, { status: 404 });
    if (plan.items.length === 0) {
      return Response.json(
        { error: "no decided issues to confirm", remaining: plan.remaining.length },
        { status: 409 },
      );
    }
    const webhook = await sendPlanWebhook(plan);
    if (webhook.result === "failed" || webhook.result === "skipped") {
      console.warn(`confirm ${plan.planId}: webhook ${webhook.result}: ${webhook.reason}`);
    }
    return Response.json(
      { planId: plan.planId, applied: plan.items.length, remaining: plan.remaining.length, webhook },
      { status: 201 },
    );
  } catch (e) {
    if (e instanceof ValidationError) return Response.json({ error: e.message }, { status: 400 });
    console.error("confirm failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
