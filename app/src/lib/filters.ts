/**
 * SPEC D4 / section 6: dashboard filters for GET /api/docs. Pure functions.
 *
 * Query parameters (all optional, combined with AND):
 * - slug      exact document slug
 * - category  phase | urgent | not-urgent | ignored (document has at least one
 *             decision in it) or `remaining` (document has undecided issues)
 * - status    open (undecided issues left) | complete (every issue decided), or
 *             the status of the document's newest plan: pending_apply | applied | failed
 * - from, to  date range on `publishedAt`, edges INCLUSIVE. `YYYY-MM-DD` is a
 *             whole UTC day (`from` = 00:00:00.000, `to` = 23:59:59.999); a
 *             full ISO timestamp with a time part is used exactly.
 * - q         case-insensitive substring over slug, title, board, issue titles
 *             and text, and decision phase names and notes
 */
import { CATEGORIES, type Category, type DecisionMap } from "./decisions";
import type { Issue } from "./parser";
import { PLAN_STATUSES, type PlanStatus } from "./plan";
import { ValidationError, isValidSlug } from "./validation";

export const DOC_STATUSES = ["open", "complete"] as const;
export type DocStatus = (typeof DOC_STATUSES)[number];

export const MAX_QUERY_LENGTH = 200;

export type CategoryCounts = Record<Category, number>;

/** One dashboard row. */
export interface DocRow {
  slug: string;
  title: string;
  board: string;
  publishedAt: string;
  updatedAt: string;
  versionCount: number;
  /** Number of issues. */
  issues: number;
  decided: number;
  remaining: number;
  categories: CategoryCounts;
  status: DocStatus;
  /** Status of the newest plan of this document, null when never confirmed. */
  planStatus: PlanStatus | null;
}

export interface DocFilters {
  slug?: string;
  category?: Category | "remaining";
  status?: DocStatus | PlanStatus;
  /** Inclusive lower bound, unix ms. */
  fromMs?: number;
  /** Inclusive upper bound, unix ms. */
  toMs?: number;
  /** Lower-cased, trimmed. */
  q?: string;
}

export function emptyCategoryCounts(): CategoryCounts {
  return { phase: 0, urgent: 0, "not-urgent": 0, ignored: 0 };
}

/** Count decisions that belong to a current issue id and derive status. */
export function summariseDecisions(
  issueIds: readonly string[],
  decisions: DecisionMap,
): { decided: number; remaining: number; categories: CategoryCounts; status: DocStatus } {
  const categories = emptyCategoryCounts();
  let decided = 0;
  for (const id of issueIds) {
    if (!Object.hasOwn(decisions, id)) continue;
    decided++;
    categories[decisions[id].category]++;
  }
  const remaining = issueIds.length - decided;
  return { decided, remaining, categories, status: remaining === 0 && issueIds.length > 0 ? "complete" : "open" };
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Parse a `from`/`to` value to unix ms; `endOfDay` applies to date-only values. */
export function parseDateBound(value: string, name: string, endOfDay: boolean): number {
  const m = DATE_ONLY_RE.exec(value);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const start = Date.UTC(y, mo - 1, d);
    const check = new Date(start);
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      throw new ValidationError(`${name} is not a valid calendar date`);
    }
    return endOfDay ? start + 24 * 60 * 60 * 1000 - 1 : start;
  }
  if (ISO_TIME_RE.test(value)) {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  throw new ValidationError(`${name} must be YYYY-MM-DD or an ISO 8601 timestamp with time zone`);
}

/** Parse and validate query parameters. Empty values count as absent. */
export function parseFilters(params: URLSearchParams): DocFilters {
  const get = (k: string): string | undefined => {
    const v = params.get(k)?.trim();
    return v ? v : undefined;
  };
  const f: DocFilters = {};

  const slug = get("slug");
  if (slug !== undefined) {
    if (!isValidSlug(slug)) throw new ValidationError("slug is not a valid slug");
    f.slug = slug;
  }

  const category = get("category");
  if (category !== undefined) {
    if (category !== "remaining" && !(CATEGORIES as readonly string[]).includes(category)) {
      throw new ValidationError(`category must be one of: ${[...CATEGORIES, "remaining"].join(", ")}`);
    }
    f.category = category as DocFilters["category"];
  }

  const status = get("status");
  if (status !== undefined) {
    const allowed: readonly string[] = [...DOC_STATUSES, ...PLAN_STATUSES];
    if (!allowed.includes(status)) throw new ValidationError(`status must be one of: ${allowed.join(", ")}`);
    f.status = status as DocFilters["status"];
  }

  const from = get("from");
  if (from !== undefined) f.fromMs = parseDateBound(from, "from", false);
  const to = get("to");
  if (to !== undefined) f.toMs = parseDateBound(to, "to", true);
  if (f.fromMs !== undefined && f.toMs !== undefined && f.fromMs > f.toMs) {
    throw new ValidationError("from must not be after to");
  }

  const q = get("q");
  if (q !== undefined) {
    if (q.length > MAX_QUERY_LENGTH) throw new ValidationError(`q exceeds ${MAX_QUERY_LENGTH} characters`);
    f.q = q.toLowerCase();
  }
  return f;
}

/** Whether the (more expensive) search text is needed at all. */
export function needsSearchText(f: DocFilters): boolean {
  return f.q !== undefined;
}

/** Lower-cased haystack for `q`. */
export function buildSearchText(
  meta: { slug: string; title: string; board: string },
  issues: readonly Pick<Issue, "title" | "text">[],
  decisions: DecisionMap,
): string {
  const parts: string[] = [meta.slug, meta.title, meta.board];
  for (const i of issues) parts.push(i.title, i.text);
  for (const d of Object.values(decisions)) {
    if (d.phase) parts.push(d.phase);
    if (d.note) parts.push(d.note);
  }
  return parts.join("\n").toLowerCase();
}

/** Row plus the lazily built search text. */
export interface SearchableRow {
  row: DocRow;
  searchText?: string;
}

export function matchesFilters(entry: SearchableRow, f: DocFilters): boolean {
  const { row } = entry;
  if (f.slug !== undefined && row.slug !== f.slug) return false;
  if (f.category !== undefined) {
    if (f.category === "remaining" ? row.remaining === 0 : row.categories[f.category] === 0) return false;
  }
  if (f.status !== undefined && row.status !== f.status && row.planStatus !== f.status) return false;
  if (f.fromMs !== undefined || f.toMs !== undefined) {
    const t = Date.parse(row.publishedAt);
    if (Number.isNaN(t)) return false;
    if (f.fromMs !== undefined && t < f.fromMs) return false;
    if (f.toMs !== undefined && t > f.toMs) return false;
  }
  if (f.q !== undefined && !(entry.searchText ?? "").includes(f.q)) return false;
  return true;
}

export function applyFilters(entries: readonly SearchableRow[], f: DocFilters): DocRow[] {
  return entries.filter((e) => matchesFilters(e, f)).map((e) => e.row);
}
