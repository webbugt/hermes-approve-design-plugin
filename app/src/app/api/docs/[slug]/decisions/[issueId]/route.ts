import { isValidIssueId, validateDecisionBody } from "@/lib/decisions";
import { guardStateChange, readJsonBody } from "@/lib/http";
import { putDecision, readDecisions, readDocument } from "@/lib/storage";
import { ValidationError, isValidSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;

/** Set or overwrite the decision for one issue (SPEC section 6). */
export async function PUT(
  req: Request,
  ctx: { params: Promise<{ slug: string; issueId: string }> },
): Promise<Response> {
  const rejected = guardStateChange(req);
  if (rejected) return rejected;
  const { slug, issueId } = await ctx.params;
  if (!isValidSlug(slug)) return Response.json({ error: "invalid slug" }, { status: 400 });
  if (!isValidIssueId(issueId)) return Response.json({ error: "invalid issue id" }, { status: 400 });

  const body = await readJsonBody(req, MAX_BODY_BYTES);
  if (!body.ok) return body.response;

  try {
    const input = validateDecisionBody(body.value);
    const doc = await readDocument(slug);
    if (!doc) return Response.json({ error: "not found" }, { status: 404 });
    if (!doc.issues.some((i) => i.id === issueId)) {
      return Response.json({ error: "unknown issue" }, { status: 404 });
    }
    const decision = await putDecision(slug, issueId, input);
    const decisions = await readDecisions(slug);
    const decided = doc.issues.filter((i) => Object.hasOwn(decisions, i.id)).length;
    return Response.json({
      slug,
      issueId,
      decision,
      progress: { decided, remaining: doc.issues.length - decided, total: doc.issues.length },
    });
  } catch (e) {
    if (e instanceof ValidationError) return Response.json({ error: e.message }, { status: 400 });
    console.error("put decision failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
