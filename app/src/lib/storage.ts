/**
 * SPEC section 5 file storage under DATA_DIR (default ./data).
 * This card implements docs/<slug>.md and docs/<slug>.meta.json only.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ValidationError, assertValidSlug } from "./validation";

export interface DocMeta {
  title: string;
  slug: string;
  board: string;
  publishedAt: string;
  updatedAt: string;
  versionCount: number;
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

function docPaths(slug: string): { md: string; meta: string } {
  const s = assertValidSlug(slug);
  return { md: safePath("docs", `${s}.md`), meta: safePath("docs", `${s}.meta.json`) };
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
}

/** Create a document, or republish it (keeps publishedAt, bumps versionCount). */
export function saveDocument(input: SaveInput): Promise<DocMeta> {
  const { md, meta } = docPaths(input.slug);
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
    };
    await atomicWrite(md, input.markdown);
    await atomicWrite(meta, JSON.stringify(next, null, 2) + "\n");
    return next;
  });
}

export async function readDocument(slug: string): Promise<{ meta: DocMeta; markdown: string } | null> {
  const { md, meta } = docPaths(slug);
  const [metaRaw, markdown] = await Promise.all([readIfExists(meta), readIfExists(md)]);
  if (metaRaw === null || markdown === null) return null;
  return { meta: JSON.parse(metaRaw) as DocMeta, markdown };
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
    try {
      metas.push(JSON.parse(raw) as DocMeta);
    } catch {
      /* skip corrupt meta */
    }
  }
  return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
