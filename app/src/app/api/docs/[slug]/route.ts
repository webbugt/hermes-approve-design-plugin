import { parseDocument } from "@/lib/parser";
import { readDocument } from "@/lib/storage";
import { isValidSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isValidSlug(slug)) return Response.json({ error: "invalid slug" }, { status: 400 });

  const doc = await readDocument(slug);
  if (!doc) return Response.json({ error: "not found" }, { status: 404 });

  const parsed = parseDocument(doc.markdown);
  // decisions are not implemented yet (later card); always empty for now.
  return Response.json({ ...doc.meta, markdown: doc.markdown, issues: parsed.issues, decisions: {} });
}
