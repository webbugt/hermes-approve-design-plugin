import { readDecisions, readDocument } from "@/lib/storage";
import { isValidSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isValidSlug(slug)) return Response.json({ error: "invalid slug" }, { status: 400 });

  // Issues were sanitised once at publish and stored; reads never parse Markdown.
  const doc = await readDocument(slug);
  if (!doc) return Response.json({ error: "not found" }, { status: 404 });

  const { issueCount, issueIds, ...meta } = doc.meta;
  void issueCount;
  void issueIds;
  const decisions = await readDecisions(slug);
  return Response.json({ ...meta, markdown: doc.markdown, issues: doc.issues, decisions });
}
