import { listPlans } from "@/lib/storage";
import { ValidationError, isValidSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";

/** Plans (newest first) with their status; `?slug=` limits them to one document. */
export async function GET(req: Request): Promise<Response> {
  const slug = new URL(req.url).searchParams.get("slug")?.trim() || undefined;
  if (slug !== undefined && !isValidSlug(slug)) return Response.json({ error: "invalid slug" }, { status: 400 });
  try {
    return Response.json({ plans: await listPlans(slug) });
  } catch (e) {
    if (e instanceof ValidationError) return Response.json({ error: e.message }, { status: 400 });
    console.error("list plans failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
