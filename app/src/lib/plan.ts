/**
 * SPEC D2/D3, section 3 F3 and section 5: the plan builder. Pure: no I/O, no
 * clock (callers pass `now` and `planId`), so it is fully testable.
 *
 * Every decided issue becomes one plan item (the plugin decides what to do
 * from `action`); every issue without a decision goes to `remaining` and is
 * NOT applied. Decisions whose issue no longer exists (document republished)
 * are ignored.
 */
import { randomBytes } from "node:crypto";
import type { Category, DecisionMap } from "./decisions";
import type { Issue, Screenshot } from "./parser";

export const PLAN_STATUSES = ["pending_apply", "applied", "failed"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type Priority = "high" | "normal" | "low";

/**
 * What the Hermes plugin does with the item (SPEC section 7):
 * - create: no card id, category phase/urgent/not-urgent -> new card
 * - update: card id present, category phase/urgent/not-urgent -> comment + priority
 * - comment: card id present, category ignored -> comment only
 * - skip: no card id, category ignored -> nothing
 */
export type PlanAction = "create" | "update" | "comment" | "skip";

export interface PlanItem {
  issueId: string;
  issueTitle: string;
  /** Sanitised issue text (Markdown), for the card body. */
  text: string;
  screenshots: Screenshot[];
  category: Category;
  phase?: string;
  note?: string;
  decidedAt: string;
  /** Kanban card id from the document, if linked. */
  card?: string;
  action: PlanAction;
  /** F3: `[<phase>] <issue title>` for phase, the issue title otherwise. */
  cardTitle: string;
  /** F3: phase/normal, urgent/high, not-urgent/low; null for ignored. */
  priority: Priority | null;
  /** SPEC section 7: key for `kanban create`, stable across plans for one issue. */
  idempotencyKey: string;
}

export interface Plan {
  planId: string;
  slug: string;
  board: string;
  createdAt: string;
  status: PlanStatus;
  items: PlanItem[];
  remaining: string[];
}

export const PLAN_ID_RE = /^plan-[0-9a-z]{8,12}-[0-9a-f]{16}$/;

export function isValidPlanId(id: unknown): id is string {
  return typeof id === "string" && PLAN_ID_RE.test(id);
}

/** A new id per call: base36 time (sortable) + 64 random bits. Safe as a file name. */
export function newPlanId(now: Date = new Date()): string {
  return `plan-${now.getTime().toString(36).padStart(8, "0")}-${randomBytes(8).toString("hex")}`;
}

export function priorityFor(category: Category): Priority | null {
  switch (category) {
    case "phase":
      return "normal";
    case "urgent":
      return "high";
    case "not-urgent":
      return "low";
    case "ignored":
      return null;
  }
}

export function actionFor(category: Category, card: string | undefined): PlanAction {
  if (category === "ignored") return card ? "comment" : "skip";
  return card ? "update" : "create";
}

export interface BuildPlanInput {
  slug: string;
  board: string;
  issues: Issue[];
  decisions: DecisionMap;
  planId: string;
  now: Date;
}

/** The plugin caps a card title at this many characters (plugin/kanban_apply.py MAX_TITLE); keep the two equal. */
export const MAX_CARD_TITLE = 300;

/** Cap `title` at `max` code points (the plugin counts code points), ending in an ellipsis when cut. */
export function capTitle(title: string, max: number = MAX_CARD_TITLE): string {
  const chars = Array.from(title);
  if (chars.length <= max) return title;
  return chars.slice(0, max - 1).join("").trimEnd() + "\u2026";
}

export function buildPlan(input: BuildPlanInput): Plan {
  const items: PlanItem[] = [];
  const remaining: string[] = [];

  for (const issue of input.issues) {
    const decision = Object.hasOwn(input.decisions, issue.id) ? input.decisions[issue.id] : undefined;
    if (!decision) {
      remaining.push(issue.id);
      continue;
    }
    const item: PlanItem = {
      issueId: issue.id,
      issueTitle: issue.title,
      text: issue.text,
      screenshots: issue.screenshots ?? [],
      category: decision.category,
      decidedAt: decision.decidedAt,
      action: actionFor(decision.category, issue.card),
      cardTitle: capTitle(decision.category === "phase" ? `[${decision.phase}] ${issue.title}` : issue.title),
      priority: priorityFor(decision.category),
      idempotencyKey: `design-${input.slug}-${issue.id}`,
    };
    if (decision.phase !== undefined) item.phase = decision.phase;
    if (decision.note !== undefined) item.note = decision.note;
    if (issue.card !== undefined) item.card = issue.card;
    items.push(item);
  }

  return {
    planId: input.planId,
    slug: input.slug,
    board: input.board,
    createdAt: input.now.toISOString(),
    status: "pending_apply",
    items,
    remaining,
  };
}

/** Parse a stored plan file; null when corrupt or when it does not match `expectedId`. */
export function parsePlan(raw: string, expectedId?: string): Plan | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const p = data as Record<string, unknown>;
  if (!isValidPlanId(p.planId) || (expectedId !== undefined && p.planId !== expectedId)) return null;
  if (typeof p.slug !== "string" || typeof p.board !== "string") return null;
  if (typeof p.createdAt !== "string" || Number.isNaN(Date.parse(p.createdAt))) return null;
  if (!(PLAN_STATUSES as readonly string[]).includes(p.status as string)) return null;
  if (!Array.isArray(p.items) || !Array.isArray(p.remaining)) return null;
  return data as Plan;
}
