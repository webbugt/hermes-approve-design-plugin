import { parseDocument } from "@/lib/parser";
import { listDocuments, readDocument } from "@/lib/storage";

export const dynamic = "force-dynamic";

/** Minimal list (no filters yet; filters and decided/remaining counts are card C2). */
export async function GET(): Promise<Response> {
  const metas = await listDocuments();
  const docs = await Promise.all(
    metas.map(async (meta) => {
      const doc = await readDocument(meta.slug);
      const issues = doc ? parseDocument(doc.markdown).issues.length : 0;
      return { ...meta, issues };
    }),
  );
  return Response.json({ docs });
}
