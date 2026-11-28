import { parseDocument } from "@/lib/parser";
import { listDocuments, readDocument } from "@/lib/storage";

export const dynamic = "force-dynamic";

/** Minimal list (no filters yet; filters and decided/remaining counts are card C2). */
export async function GET(): Promise<Response> {
  const metas = await listDocuments();
  const docs = await Promise.all(
    metas.map(async (meta) => {
      let issues = 0;
      try {
        const doc = await readDocument(meta.slug);
        issues = doc ? parseDocument(doc.markdown).issues.length : 0;
      } catch {
        /* unreadable or unparsable markdown: still list the document, with 0 issues */
      }
      return { ...meta, issues };
    }),
  );
  return Response.json({ docs });
}
