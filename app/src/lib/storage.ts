/**
 * SPEC section 5 file storage under DATA_DIR (default ./data).
 * This card implements docs/<slug>.md, docs/<slug>.meta.json and
 * docs/<slug>.issues.json.
 *
 * The sanitised issues are computed ONCE, at publish, and stored next to the
 * Markdown. Reads never parse Markdown: the list route uses `meta.issueCount`
 * and the document route returns the stored issues. Write order is issues,
 * markdown, meta (the meta file is the commit marker); every file is written
 * atomically (tmp + rename), and reads take the same per-slug lock as writes.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  assertValidIssueId,
  parseDecisionMap,
  type Decision,
  type DecisionInput,
  type DecisionMap,
} from "./decisions";
import type { Issue } from "./parser";
import { buildPlan, isValidPlanId, newPlanId, parsePlan, type Plan } from "./plan";
import { ValidationError, assertValidSlug, isValidSlug } from "./validation";

export interface DocMeta {
  title: string;
  slug: string;
  board: string;
  publishedAt: string;
  updatedAt: string;
  versionCount: number;
  /** Number of issues, persisted at publish so listing never parses Markdown. */
  issueCount: number;
  /**
   * Ids of the issues, persisted at publish so the dashboard can count decided /
   * remaining without reading issues.json. Absent in metas written before C2.
   */
  issueIds?: string[];
}

export function dataDir(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.env.DATA_DIR || "./data");
}

/** Resolve a path inside DATA_DIR/<sub>; throws if it would escape. */
function safePath(sub: string, file: string): string {
  const base = path.resolve(dataDir(), sub);
  const full = path.resolve(base, file);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new ValidationError("path escapes data directory");
  }
  return full;
}

function docPaths(slug: string): { md: string; meta: string; issues: string } {
  const s = assertValidSlug(slug);
  return {
    md: safePath("docs", `${s}.md`),
    meta: safePath("docs", `${s}.meta.json`),
    issues: safePath("docs", `${s}.issues.json`),
  };
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode: 0o644 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

// Serialise read-modify-write per slug within this process.
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(slug) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  locks.set(slug, tail);
  void tail.then(() => {
    if (locks.get(slug) === tail) locks.delete(slug);
  });
  return next;
}

export interface SaveInput {
  slug: string;
  title: string;
  board: string;
  markdown: string;
  /** Sanitised issues, computed once by the caller (never re-derived on read). */
  issues: Issue[];
}

/** Create a document, or republish it (keeps publishedAt, bumps versionCount). */
export function saveDocument(input: SaveInput): Promise<DocMeta> {
  const { md, meta, issues } = docPaths(input.slug);
  return withLock(input.slug, async () => {
    const now = new Date().toISOString();
    const existingRaw = await readIfExists(meta);
    let prev: Partial<DocMeta> = {};
    if (existingRaw) {
      try {
        prev = JSON.parse(existingRaw) as Partial<DocMeta>;
      } catch {
        prev = {};
      }
    }
    const next: DocMeta = {
      title: input.title,
      slug: input.slug,
      board: input.board,
      publishedAt: typeof prev.publishedAt === "string" ? prev.publishedAt : now,
      updatedAt: now,
      versionCount: (typeof prev.versionCount === "number" ? prev.versionCount : 0) + 1,
      issueCount: input.issues.length,
      issueIds: input.issues.map((i) => i.id),
    };
    await atomicWrite(issues, JSON.stringify(input.issues) + "\n");
    await atomicWrite(md, input.markdown);
    await atomicWrite(meta, JSON.stringify(next, null, 2) + "\n");
    return next;
  });
}

/**
 * Parse and validate a stored meta file. Returns null for corrupt or
 * incomplete content (bad JSON, missing/invalid slug, title or timestamps), so
 * one damaged file never turns a read into a 500.
 */
function parseMeta(raw: string, expectedSlug?: string): DocMeta | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const m = data as Record<string, unknown>;
  if (!isValidSlug(m.slug) || (expectedSlug !== undefined && m.slug !== expectedSlug)) return null;
  if (typeof m.title !== "string" || typeof m.board !== "string") return null;
  if (typeof m.updatedAt !== "string" || Number.isNaN(Date.parse(m.updatedAt))) return null;
  const publishedAt = typeof m.publishedAt === "string" && !Number.isNaN(Date.parse(m.publishedAt)) ? m.publishedAt : m.updatedAt;
  const versionCount = typeof m.versionCount === "number" && Number.isFinite(m.versionCount) ? m.versionCount : 1;
  // Metas without a persisted issue count predate it (no stored issues either): unusable.
  if (typeof m.issueCount !== "number" || !Number.isInteger(m.issueCount) || m.issueCount < 0) return null;
  const issueIds =
    Array.isArray(m.issueIds) && m.issueIds.length === m.issueCount && m.issueIds.every((i) => typeof i === "string")
      ? (m.issueIds as string[])
      : undefined;
  return {
    title: m.title,
    slug: m.slug,
    board: m.board,
    publishedAt,
    updatedAt: m.updatedAt,
    versionCount,
    issueCount: m.issueCount,
    ...(issueIds ? { issueIds } : {}),
  };
}

function parseIssues(raw: string): Issue[] | null {
  try {
    const data: unknown = JSON.parse(raw);
    return Array.isArray(data) && data.every((i) => i !== null && typeof i === "object") ? (data as Issue[]) : null;
  } catch {
    return null;
  }
}

/**
 * Null when the document is missing or its stored files are unusable. Returns
 * the issues stored at publish time; Markdown is never parsed here.
 */
export async function readDocument(slug: string): Promise<{ meta: DocMeta; markdown: string; issues: Issue[] } | null> {
  const { md, meta, issues } = docPaths(slug);
  // Same lock as saveDocument, so a read never sees a half-published version.
  return withLock(slug, async () => {
    const [metaRaw, markdown, issuesRaw] = await Promise.all([readIfExists(meta), readIfExists(md), readIfExists(issues)]);
    if (metaRaw === null || markdown === null || issuesRaw === null) return null;
    const parsedMeta = parseMeta(metaRaw, slug);
    const parsedIssues = parseIssues(issuesRaw);
    return parsedMeta && parsedIssues ? { meta: parsedMeta, markdown, issues: parsedIssues } : null;
  });
}

/** Stored issues only (no Markdown, no meta check). Null when missing or unusable. */
export function readStoredIssues(slug: string): Promise<Issue[] | null> {
  const { issues } = docPaths(slug);
  return withLock(slug, async () => {
    const raw = await readIfExists(issues);
    return raw === null ? null : parseIssues(raw);
  });
}

/** All document metas, newest update first. Unreadable entries are skipped. */
export async function listDocuments(): Promise<DocMeta[]> {
  const dir = safePath("docs", ".");
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const metas: DocMeta[] = [];
  for (const name of names) {
    if (!name.endsWith(".meta.json")) continue;
    const raw = await readIfExists(path.join(dir, name));
    if (raw === null) continue;
    const meta = parseMeta(raw);
    // Skip corrupt/incomplete metas and files whose name does not match their slug.
    if (meta && name === `${meta.slug}.meta.json`) metas.push(meta);
  }
  return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ---------------------------------------------------------------------------
// Decisions (SPEC section 5: decisions/<slug>.json) and plans (plans/<id>.json)
// ---------------------------------------------------------------------------

function decisionsPath(slug: string): string {
  return safePath("decisions", `${assertValidSlug(slug)}.json`);
}

/** Lock key for everything that reads or writes decisions of one slug. The colon cannot occur in a slug. */
function decisionsLockKey(slug: string): string {
  return `decisions:${slug}`;
}

async function readDecisionsUnlocked(slug: string): Promise<DecisionMap> {
  const raw = await readIfExists(decisionsPath(slug));
  return raw === null ? (Object.create(null) as DecisionMap) : parseDecisionMap(raw);
}

/** All decisions of a document; a missing or corrupt file means no decisions. */
export function readDecisions(slug: string): Promise<DecisionMap> {
  assertValidSlug(slug);
  return withLock(decisionsLockKey(slug), () => readDecisionsUnlocked(slug));
}

/** Set (or overwrite) the decision for one issue. Returns the stored decision. */
export function putDecision(slug: string, issueId: string, input: DecisionInput, now: Date = new Date()): Promise<Decision> {
  assertValidSlug(slug);
  assertValidIssueId(issueId);
  return withLock(decisionsLockKey(slug), async () => {
    const all = await readDecisionsUnlocked(slug);
    const decision: Decision = { category: input.category, decidedAt: now.toISOString() };
    if (input.phase !== undefined) decision.phase = input.phase;
    if (input.note !== undefined) decision.note = input.note;
    all[issueId] = decision;
    await atomicWrite(decisionsPath(slug), JSON.stringify(all, null, 2) + "\n");
    return decision;
  });
}

function planPath(planId: string): string {
  if (!isValidPlanId(planId)) throw new ValidationError("invalid plan id");
  return safePath("plans", `${planId}.json`);
}

export async function writePlan(plan: Plan): Promise<void> {
  await atomicWrite(planPath(plan.planId), JSON.stringify(plan, null, 2) + "\n");
}

export async function readPlan(planId: string): Promise<Plan | null> {
  const raw = await readIfExists(planPath(planId));
  return raw === null ? null : parsePlan(raw, planId);
}

/**
 * Build and persist a plan from the current document and decisions while no
 * decision can change (same lock as putDecision). Returns null when the
 * document does not exist. A plan without items is returned but NOT written.
 */
export function createPlan(slug: string, now: Date = new Date()): Promise<Plan | null> {
  assertValidSlug(slug);
  return withLock(decisionsLockKey(slug), async () => {
    const doc = await readDocument(slug);
    if (!doc) return null;
    const decisions = await readDecisionsUnlocked(slug);
    const plan = buildPlan({ slug, board: doc.meta.board, issues: doc.issues, decisions, planId: newPlanId(now), now });
    if (plan.items.length > 0) await writePlan(plan);
    return plan;
  });
}

/** Plans, newest first, optionally only those of one slug. Corrupt files are skipped. */
export async function listPlans(slug?: string): Promise<Plan[]> {
  if (slug !== undefined) assertValidSlug(slug);
  const dir = safePath("plans", ".");
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const plans: Plan[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isValidPlanId(id)) continue;
    const plan = await readPlan(id);
    if (plan && (slug === undefined || plan.slug === slug)) plans.push(plan);
  }
  return plans.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.planId.localeCompare(a.planId));
}

/** Bytes of DATA_DIR/uploads/<file>; null when missing. `file` must already be a validated plain name. */
export async function readUpload(file: string): Promise<Buffer | null> {
  if (file.includes("/") || file.includes("\\") || file.includes("..") || file.startsWith(".")) {
    throw new ValidationError("invalid upload name");
  }
  try {
    return await fs.readFile(safePath("uploads", file));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") return null;
    throw e;
  }
}
