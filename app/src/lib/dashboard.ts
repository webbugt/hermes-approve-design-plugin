/**
 * Builds the dashboard rows for GET /api/docs from stored files: metas,
 * decisions and plans. Markdown is never read or parsed; the issues file is
 * only read for documents that predate `meta.issueIds` or when `q` is set.
 */
import {
  applyFilters,
  buildSearchText,
  needsSearchText,
  summariseDecisions,
  type DocFilters,
  type DocRow,
  type SearchableRow,
} from "./filters";
import { listDocuments, listPlans, readDecisions, readStoredIssues } from "./storage";

export async function listDocRows(filters: DocFilters): Promise<DocRow[]> {
  const [metas, plans] = await Promise.all([listDocuments(), listPlans()]);
  // listPlans is newest first: the first plan seen per slug is the latest.
  const planStatus = new Map<string, DocRow["planStatus"]>();
  for (const p of plans) if (!planStatus.has(p.slug)) planStatus.set(p.slug, p.status);

  const withQ = needsSearchText(filters);
  const entries: SearchableRow[] = [];
  for (const meta of metas) {
    if (filters.slug !== undefined && meta.slug !== filters.slug) continue; // cheap early exit
    const decisions = await readDecisions(meta.slug);
    let issues = null as Awaited<ReturnType<typeof readStoredIssues>>;
    if (!meta.issueIds || withQ) {
      issues = await readStoredIssues(meta.slug);
      if (!issues) continue; // unusable stored issues: the document 404s on GET, so it is not listed
    }
    const ids = meta.issueIds ?? issues!.map((i) => i.id);
    const sum = summariseDecisions(ids, decisions);
    const row: DocRow = {
      slug: meta.slug,
      title: meta.title,
      board: meta.board,
      publishedAt: meta.publishedAt,
      updatedAt: meta.updatedAt,
      versionCount: meta.versionCount,
      issues: meta.issueCount,
      ...sum,
      planStatus: planStatus.get(meta.slug) ?? null,
    };
    entries.push({ row, searchText: withQ ? buildSearchText(meta, issues!, decisions) : undefined });
  }
  return applyFilters(entries, filters);
}
