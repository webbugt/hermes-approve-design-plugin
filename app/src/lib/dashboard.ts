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
import type { Category } from "./decisions";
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

/** One decision on the dashboard, with its document and issue title. */
export interface DecisionRow {
  slug: string;
  docTitle: string;
  issueId: string;
  issueTitle: string;
  category: Category;
  phase?: string;
  note?: string;
  decidedAt: string;
}

/**
 * Decisions of the listed documents, newest first. When the category filter
 * names a real category only decisions of that category are listed.
 */
export async function listDecisionRows(rows: readonly DocRow[], filters: DocFilters): Promise<DecisionRow[]> {
  const out: DecisionRow[] = [];
  for (const row of rows) {
    const [decisions, issues] = await Promise.all([readDecisions(row.slug), readStoredIssues(row.slug)]);
    if (!issues) continue;
    for (const issue of issues) {
      if (!Object.hasOwn(decisions, issue.id)) continue;
      const d = decisions[issue.id];
      if (filters.category !== undefined && filters.category !== "remaining" && d.category !== filters.category) continue;
      out.push({
        slug: row.slug,
        docTitle: row.title,
        issueId: issue.id,
        issueTitle: issue.title,
        category: d.category,
        phase: d.phase,
        note: d.note,
        decidedAt: d.decidedAt,
      });
    }
  }
  return out.sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}
