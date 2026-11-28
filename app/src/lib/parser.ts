/**
 * SPEC section 4 parser. Pure module: no I/O, no Node APIs.
 *
 * - Optional YAML front matter: title, slug, board.
 * - Every ATX H2 (`## `) outside a fenced code block is ONE issue.
 * - `<!-- card: t_xxxxx -->` inside an issue links it to a kanban card.
 * - Screenshots are Markdown images; only http(s) URLs and `/uploads/...`
 *   paths are accepted.
 * - Issue text is sanitised from a real CommonMark parse (see ./markdown):
 *   raw HTML is removed, unsafe link/image URLs are dropped, code is left
 *   untouched. Each issue also carries allowlist-sanitised `html`.
 */
import { parse as parseYaml } from "yaml";
// The explicit `.ts` extension lets the sanitise worker (src/lib/sanitise-worker.mjs)
// load this module with Node's native type stripping, without a bundler.
import { isAllowedImageUrl, sanitiseMarkdown, type Screenshot } from "./markdown.ts";

export { isAllowedImageUrl, type Screenshot };

export interface Issue {
  /** Stable slug of the heading, de-duplicated with -2, -3 suffixes. */
  id: string;
  title: string;
  /** Sanitised Markdown body (images, raw HTML and comments removed). */
  text: string;
  /** Allowlist-sanitised HTML of `text`. The UI must render this, never the raw document. */
  html: string;
  /** Kanban card id from `<!-- card: t_... -->`, if present. */
  card?: string;
  screenshots: Screenshot[];
}

export interface FrontMatter {
  title?: string;
  slug?: string;
  board?: string;
}

export interface ParsedDocument {
  frontMatter: FrontMatter;
  /** front matter title, else first H1, else undefined. */
  title?: string;
  issues: Issue[];
}

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

// ---------------------------------------------------------------------------
// Front matter
// ---------------------------------------------------------------------------

export function splitFrontMatter(markdown: string): { frontMatter: FrontMatter; body: string } {
  const src = markdown.replace(/^\uFEFF/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return { frontMatter: {}, body: src };

  let data: unknown;
  try {
    data = parseYaml(m[1]);
  } catch (e) {
    throw new ParseError(`invalid front matter: ${(e as Error).message.split("\n")[0]}`);
  }
  if (data === null || data === undefined) data = {};
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new ParseError("invalid front matter: expected a mapping");
  }
  const rec = data as Record<string, unknown>;
  const frontMatter: FrontMatter = {};
  for (const key of ["title", "slug", "board"] as const) {
    const v = rec[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" && typeof v !== "number") {
      throw new ParseError(`invalid front matter: "${key}" must be a string`);
    }
    frontMatter[key] = String(v).trim();
  }
  return { frontMatter, body: src.slice(m[0].length) };
}

// ---------------------------------------------------------------------------
// Slugs
// ---------------------------------------------------------------------------

export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/đ/g, "d")
    .replace(/ł/g, "l")
    .replace(/ø/g, "o")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, 80).replace(/-+$/, "") || "issue";
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

// ---------------------------------------------------------------------------
// Sanitisation / extraction
// ---------------------------------------------------------------------------

/**
 * Sanitise issue Markdown. Returns the cleaned text and HTML plus the
 * screenshots and card id found in it. Images are lifted out of the text into
 * `screenshots`.
 */
export function sanitiseIssueBody(body: string): ReturnType<typeof sanitiseMarkdown> {
  try {
    return sanitiseMarkdown(body);
  } catch (e) {
    // Hostile input can hit engine limits (e.g. "Maximum call stack size exceeded"
    // on thousands of nested block quotes). That is a client error, not a 500.
    throw new ParseError(`an issue body could not be sanitised (${e instanceof Error ? e.name : "error"}): too deeply nested or too large`);
  }
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/** Headings are titles: more than this many characters of one is never used. Also bounds the regex work below. */
const MAX_HEADING_SOURCE = 2000;

function cleanHeading(rawHeading: string): string {
  const raw = rawHeading.length > MAX_HEADING_SOURCE ? rawHeading.slice(0, MAX_HEADING_SOURCE) : rawHeading;
  return raw
    .replace(/[ \t]+#+[ \t]*$/, "") // closing hashes
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseDocument(markdown: string): ParsedDocument {
  const { frontMatter, body } = splitFrontMatter(markdown);
  const lines = body.replace(/\r\n?/g, "\n").split("\n");

  interface Raw {
    title: string;
    lines: string[];
  }
  const raws: Raw[] = [];
  let h1: string | undefined;
  let fence: { char: string; len: number } | null = null;

  for (const line of lines) {
    if (fence) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      raws.length && raws[raws.length - 1].lines.push(line);
      continue;
    }
    const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], len: open[1].length };
      raws.length && raws[raws.length - 1].lines.push(line);
      continue;
    }
    const h2 = /^[ ]{0,3}##(?:[ \t]+(.*))?$/.exec(line);
    if (h2) {
      raws.push({ title: cleanHeading(h2[1] ?? ""), lines: [] });
      continue;
    }
    if (h1 === undefined) {
      const m = /^[ ]{0,3}#[ \t]+(.*)$/.exec(line);
      if (m) h1 = cleanHeading(m[1]);
    }
    raws.length && raws[raws.length - 1].lines.push(line);
  }

  const used = new Set<string>();
  const issues: Issue[] = raws.map((r) => {
    const { text, html, card, screenshots } = sanitiseIssueBody(r.lines.join("\n"));
    const title = r.title || "Untitled issue";
    const issue: Issue = { id: uniqueId(slugify(title), used), title, text, html, screenshots };
    if (card) issue.card = card;
    return issue;
  });

  const title = frontMatter.title || h1 || undefined;
  return { frontMatter, title, issues };
}
