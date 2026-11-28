/**
 * SPEC section 4 parser. Pure module: no I/O, no Node APIs.
 *
 * - Optional YAML front matter: title, slug, board.
 * - Every ATX H2 (`## `) outside a fenced code block is ONE issue.
 * - `<!-- card: t_xxxxx -->` inside an issue links it to a kanban card.
 * - Screenshots are Markdown images; only http(s) URLs and `/uploads/...`
 *   paths are accepted.
 * - Issue text is sanitised: raw HTML is removed, unsafe link schemes are
 *   dropped. Code (fenced blocks, inline code spans) is left untouched.
 */
import { parse as parseYaml } from "yaml";

export interface Screenshot {
  alt: string;
  url: string;
}

export interface Issue {
  /** Stable slug of the heading, de-duplicated with -2, -3 suffixes. */
  id: string;
  title: string;
  /** Sanitised Markdown body (images and comments removed). */
  text: string;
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

const CARD_RE = /<!--\s*card:\s*(t_[A-Za-z0-9]+)\s*-->/;
const ANY_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
// Destination: <...> or non-space chars with one level of balanced parentheses.
const DEST = String.raw`(<[^>\n]*>|(?:[^\s()]|\([^\s()]*\))*)`;
const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'))?`;
const IMAGE_RE = new RegExp(String.raw`!\[([^\]]*)\]\(\s*${DEST}${TITLE}\s*\)`, "g");
const LINK_RE = new RegExp(String.raw`(?<!!)\[([^\]]*)\]\(\s*${DEST}${TITLE}\s*\)`, "g");
const REF_DEF_RE = /^[ ]{0,3}\[[^\]\n]+\]:\s*(\S+).*$/gm;
const DANGEROUS_BLOCK_RE =
  /<(script|style|iframe|object|embed|noscript|template|svg|math)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const TAG_RE = /<\/?[A-Za-z][^>]*>?/g;
const AUTOLINK_RE = /^<(?:https?:\/\/|mailto:)[^\s<>]+>$/i;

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
// Code-aware segmentation
// ---------------------------------------------------------------------------

interface Segment {
  code: boolean;
  text: string;
}

/** Split text into fenced-code, inline-code and prose segments (in order). */
function segment(text: string): Segment[] {
  const out: Segment[] = [];
  const lines = text.split("\n");
  let prose: string[] = [];
  let fence: { char: string; len: number; lines: string[] } | null = null;

  const flushProse = () => {
    if (prose.length) {
      out.push(...splitInlineCode(prose.join("\n") + "\n"));
      prose = [];
    }
  };

  for (const line of lines) {
    if (fence) {
      fence.lines.push(line);
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line.replace(/\r$/, ""));
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        out.push({ code: true, text: fence.lines.join("\n") + "\n" });
        fence = null;
      }
      continue;
    }
    const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      flushProse();
      fence = { char: open[1][0], len: open[1].length, lines: [line] };
      continue;
    }
    prose.push(line);
  }
  if (fence) out.push({ code: true, text: fence.lines.join("\n") + "\n" }); // unterminated fence runs to the end
  flushProse();

  // The "\n" appended per chunk over-counts by one at the very end; trim it.
  const last = out[out.length - 1];
  if (last && last.text.endsWith("\n") && !text.endsWith("\n")) last.text = last.text.slice(0, -1);
  return out;
}

function splitInlineCode(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out;
}

// ---------------------------------------------------------------------------
// Sanitisation / extraction
// ---------------------------------------------------------------------------

export function isAllowedImageUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url || /[\s\u0000-\u001f<>"']/.test(url)) return false;
  if (/^https?:\/\/[^/\s]+/i.test(url)) {
    try {
      const u = new URL(url);
      return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
    } catch {
      return false;
    }
  }
  if (url.startsWith("/uploads/")) {
    const rest = url.slice("/uploads/".length);
    if (!rest || rest.includes("\\") || rest.includes("//")) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      return false;
    }
    return !decoded.split("/").some((p) => p === ".." || p === "." || p === "") && !decoded.includes("\\");
  }
  return false;
}

function isAllowedLinkUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url) return false;
  if (/[\u0000-\u001f]/.test(url)) return false;
  if (url.startsWith("#") || url.startsWith("/")) return !url.startsWith("//");
  return /^(https?:|mailto:)/i.test(url);
}

function unwrapDest(dest: string): string {
  return dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1) : dest;
}

function sanitiseProse(text: string): string {
  let t = text.replace(ANY_COMMENT_RE, "");
  t = t.replace(DANGEROUS_BLOCK_RE, "");
  t = t.replace(TAG_RE, (tag) => (AUTOLINK_RE.test(tag) ? tag : ""));
  t = t.replace(LINK_RE, (full, label: string, dest: string) =>
    isAllowedLinkUrl(unwrapDest(dest)) ? full : label,
  );
  t = t.replace(REF_DEF_RE, (full, dest: string) => (isAllowedLinkUrl(unwrapDest(dest)) ? full : ""));
  return t;
}

/**
 * Sanitise issue Markdown. Returns the cleaned text plus the screenshots and
 * card id found in it. Images are lifted out of the text into `screenshots`.
 */
export function sanitiseIssueBody(body: string): { text: string; card?: string; screenshots: Screenshot[] } {
  const segments = segment(body);

  // Card id: first comment outside code.
  let card: string | undefined;
  for (const s of segments) {
    if (s.code) continue;
    const m = CARD_RE.exec(s.text);
    if (m) {
      card = m[1];
      break;
    }
  }

  const screenshots: Screenshot[] = [];
  const parts = segments.map((s) => {
    if (s.code) return s.text;
    // Comments and dangerous blocks go first so images inside them are not extracted.
    let t = s.text.replace(ANY_COMMENT_RE, "").replace(DANGEROUS_BLOCK_RE, "");
    t = t.replace(IMAGE_RE, (_full, alt: string, dest: string) => {
      const url = unwrapDest(dest).trim();
      if (isAllowedImageUrl(url)) {
        screenshots.push({ alt: alt.trim(), url });
      }
      return "";
    });
    return sanitiseProse(t);
  });

  const text = parts
    .join("")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, card, screenshots };
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

function cleanHeading(raw: string): string {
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
    const { text, card, screenshots } = sanitiseIssueBody(r.lines.join("\n"));
    const title = r.title || "Untitled issue";
    const issue: Issue = { id: uniqueId(slugify(title), used), title, text, screenshots };
    if (card) issue.card = card;
    return issue;
  });

  const title = frontMatter.title || h1 || undefined;
  return { frontMatter, title, issues };
}
