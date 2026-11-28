import { listDocuments } from "@/lib/storage";

export const dynamic = "force-dynamic";

/**
 * Minimal list (no filters yet; filters and decided/remaining counts are card C2).
 * Reads metas only: the issue count was persisted at publish, so no Markdown is
 * read or parsed here, however many (or however hostile) the stored documents are.
 */
export async function GET(): Promise<Response> {
  const metas = await listDocuments();
  return Response.json({ docs: metas.map(({ issueCount, ...meta }) => ({ ...meta, issues: issueCount })) });
}
