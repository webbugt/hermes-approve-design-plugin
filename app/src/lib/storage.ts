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
import type { Issue } from "./parser";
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
  return {
    title: m.title,
    slug: m.slug,
    board: m.board,
    publishedAt,
    updatedAt: m.updatedAt,
    versionCount,
    issueCount: m.issueCount,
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
