import { listDocRows } from "@/lib/dashboard";
import { parseFilters } from "@/lib/filters";
import { ValidationError } from "@/lib/validation";

export const dynamic = "force-dynamic";

/**
 * Dashboard list with decided/remaining counts and filters
 * (slug, category, status, from, to, q; see lib/filters.ts). Reads stored files
 * only: no Markdown is read or parsed here.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const filters = parseFilters(new URL(req.url).searchParams);
    return Response.json({ docs: await listDocRows(filters) });
  } catch (e) {
    if (e instanceof ValidationError) return Response.json({ error: e.message }, { status: 400 });
    console.error("list docs failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
