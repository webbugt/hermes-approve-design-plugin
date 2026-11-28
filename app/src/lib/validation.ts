/** SPEC section 6 request validation for POST /api/publish. */
import { ParseError, parseDocument, type ParsedDocument } from "./parser";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const BOARD_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_MARKDOWN_BYTES = 512 * 1024;
export const MAX_TITLE_LENGTH = 200;
export const DEFAULT_BOARD = "hermes-approve-design-plugin";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function isValidSlug(slug: unknown): slug is string {
  return typeof slug === "string" && SLUG_RE.test(slug);
}

export function assertValidSlug(slug: unknown): string {
  if (typeof slug !== "string" || slug === "") throw new ValidationError("slug is required");
  if (!SLUG_RE.test(slug)) {
    throw new ValidationError("slug must match ^[a-z0-9][a-z0-9-]{0,80}$");
  }
  return slug;
}

export interface PublishInput {
  slug: string;
  title: string;
  board: string;
  markdown: string;
  parsed: ParsedDocument;
}

/** Everything about a publish body that does not need the (expensive) Markdown parse. */
export interface PreparedPublish {
  slug: string;
  markdown: string;
  titleOverride?: string;
  boardOverride?: string;
}

/**
 * Validate an untrusted publish body and parse its Markdown in-process
 * (tests / tools). The publish route instead runs `prepublish`, the worker-bounded
 * parse (sanitise-runner) and `finishPublish`. Precedence for title and board: request body, then front matter, then
 * (title only) first H1, then slug / default board.
 * The request slug is authoritative; a `slug:` in front matter is ignored.
 */
export function validatePublishBody(body: unknown): PublishInput {
  const pre = prepublish(body);
  return finishPublish(pre, parseMarkdown(pre.markdown));
}

function parseMarkdown(markdown: string): ParsedDocument {
  try {
    return parseDocument(markdown);
  } catch (e) {
    if (e instanceof ParseError) throw new ValidationError(e.message);
    throw e;
  }
}

/** Cheap structural checks (no Markdown parsing). */
export function prepublish(body: unknown): PreparedPublish {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("body must be a JSON object");
  }
  const b = body as Record<string, unknown>;

  const slug = assertValidSlug(b.slug);

  if (typeof b.markdown !== "string" || b.markdown.trim() === "") {
    throw new ValidationError("markdown is required and must be a non-empty string");
  }
  if (Buffer.byteLength(b.markdown, "utf8") > MAX_MARKDOWN_BYTES) {
    throw new ValidationError(`markdown exceeds ${MAX_MARKDOWN_BYTES} bytes`);
  }
  if (b.markdown.includes("\u0000")) throw new ValidationError("markdown must not contain NUL bytes");

  if (b.title !== undefined && typeof b.title !== "string") throw new ValidationError("title must be a string");
  if (b.board !== undefined && typeof b.board !== "string") throw new ValidationError("board must be a string");

  return {
    slug,
    markdown: b.markdown,
    titleOverride: (b.title as string | undefined)?.trim() || undefined,
    boardOverride: (b.board as string | undefined)?.trim() || undefined,
  };
}

/** Combine the prepared body with the parsed document into the final publish input. */
export function finishPublish(pre: PreparedPublish, parsed: ParsedDocument): PublishInput {
  if (parsed.issues.length === 0) {
    throw new ValidationError("markdown contains no issues (add at least one H2 heading)");
  }

  const title = (pre.titleOverride || parsed.title || pre.slug).trim();
  if (title.length > MAX_TITLE_LENGTH) {
    throw new ValidationError(`title exceeds ${MAX_TITLE_LENGTH} characters`);
  }

  const board = (pre.boardOverride || parsed.frontMatter.board || DEFAULT_BOARD).trim();
  if (!BOARD_RE.test(board)) {
    throw new ValidationError("board must match ^[a-z0-9][a-z0-9_-]{0,63}$");
  }

  return { slug: pre.slug, title, board, markdown: pre.markdown, parsed };
}
