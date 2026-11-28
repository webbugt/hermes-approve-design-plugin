/**
 * SPEC D2/D3, section 3 F2 and section 6: decision categories and validation
 * of the body of PUT /api/docs/[slug]/decisions/[issueId]. Pure, no I/O.
 */
import { ValidationError } from "./validation";

/** Categories a user can choose. `remaining` is implicit (no decision yet). */
export const CATEGORIES = ["phase", "urgent", "not-urgent", "ignored"] as const;
export type Category = (typeof CATEGORIES)[number];

export const MAX_PHASE_LENGTH = 80;
export const MAX_NOTE_LENGTH = 2000;
/** Issue ids are parser slugs (<= 80 chars) plus -2, -3 ... de-duplication suffixes. */
export const ISSUE_ID_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;

export interface Decision {
  category: Category;
  phase?: string;
  note?: string;
  decidedAt: string;
}

export type DecisionMap = Record<string, Decision>;

export interface DecisionInput {
  category: Category;
  phase?: string;
  note?: string;
}

export function isCategory(v: unknown): v is Category {
  return typeof v === "string" && (CATEGORIES as readonly string[]).includes(v);
}

export function isValidIssueId(id: unknown): id is string {
  return typeof id === "string" && ISSUE_ID_RE.test(id);
}

export function assertValidIssueId(id: unknown): string {
  if (!isValidIssueId(id)) throw new ValidationError("invalid issue id");
  return id;
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// Same, but newlines and tabs are fine in a note.
// eslint-disable-next-line no-control-regex
const NOTE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Validate an untrusted decision body.
 * - `category` must be one of CATEGORIES.
 * - `phase` is required (non-empty, single line, <= 80 chars) for `phase`;
 *   for every other category it is dropped, so changing a decision from
 *   `phase` to `urgent` never keeps a stale phase name.
 * - `note` is optional text, <= 2000 chars; empty becomes absent.
 */
export function validateDecisionBody(body: unknown): DecisionInput {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("body must be a JSON object");
  }
  const b = body as Record<string, unknown>;

  if (!isCategory(b.category)) {
    throw new ValidationError(`category must be one of: ${CATEGORIES.join(", ")}`);
  }
  const category = b.category;
  const out: DecisionInput = { category };

  if (b.phase !== undefined && b.phase !== null && typeof b.phase !== "string") {
    throw new ValidationError("phase must be a string");
  }
  const phase = typeof b.phase === "string" ? b.phase.trim() : "";
  if (category === "phase") {
    if (phase === "") throw new ValidationError("phase is required when category is phase");
    if (phase.length > MAX_PHASE_LENGTH) throw new ValidationError(`phase exceeds ${MAX_PHASE_LENGTH} characters`);
    if (CONTROL_RE.test(phase)) throw new ValidationError("phase must be a single line without control characters");
    out.phase = phase;
  }

  if (b.note !== undefined && b.note !== null && typeof b.note !== "string") {
    throw new ValidationError("note must be a string");
  }
  if (typeof b.note === "string") {
    const note = b.note.trim();
    if (note.length > MAX_NOTE_LENGTH) throw new ValidationError(`note exceeds ${MAX_NOTE_LENGTH} characters`);
    if (NOTE_CONTROL_RE.test(note)) throw new ValidationError("note must not contain control characters");
    if (note !== "") out.note = note;
  }
  return out;
}

/** Parse a stored decisions file; entries that do not validate are dropped. */
export function parseDecisionMap(raw: string): DecisionMap {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return {};
  // Null prototype: an issue id such as "constructor" must not hit Object.prototype.
  const out: DecisionMap = Object.create(null) as DecisionMap;
  for (const [id, v] of Object.entries(data as Record<string, unknown>)) {
    if (!isValidIssueId(id) || v === null || typeof v !== "object") continue;
    const d = v as Record<string, unknown>;
    if (!isCategory(d.category)) continue;
    if (typeof d.decidedAt !== "string" || Number.isNaN(Date.parse(d.decidedAt))) continue;
    if (d.category === "phase" && (typeof d.phase !== "string" || d.phase === "")) continue;
    const dec: Decision = { category: d.category, decidedAt: d.decidedAt };
    if (d.category === "phase") dec.phase = d.phase as string;
    if (typeof d.note === "string" && d.note !== "") dec.note = d.note;
    out[id] = dec;
  }
  return out;
}
