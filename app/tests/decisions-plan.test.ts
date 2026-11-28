import { describe, expect, it } from "vitest";
import { isValidIssueId, parseDecisionMap, validateDecisionBody } from "@/lib/decisions";
import { MAX_CARD_TITLE, buildPlan, isValidPlanId, newPlanId, parsePlan, type Plan } from "@/lib/plan";
import type { Issue } from "@/lib/parser";
import { ValidationError } from "@/lib/validation";

describe("validateDecisionBody", () => {
  it.each(["phase", "urgent", "not-urgent", "ignored"])("accepts category %s", (c) => {
    const body = c === "phase" ? { category: c, phase: "P1" } : { category: c };
    expect(validateDecisionBody(body).category).toBe(c);
  });

  it.each([
    ["missing category", {}],
    ["unknown category", { category: "later" }],
    ["remaining is implicit, not selectable", { category: "remaining" }],
    ["category wrong type", { category: 1 }],
    ["array body", []],
    ["null body", null],
    ["string body", "phase"],
  ])("rejects %s", (_n, body) => {
    expect(() => validateDecisionBody(body)).toThrow(ValidationError);
  });

  it("requires phase for category phase", () => {
    expect(() => validateDecisionBody({ category: "phase" })).toThrow(/phase is required/);
    expect(() => validateDecisionBody({ category: "phase", phase: "" })).toThrow(/phase is required/);
    expect(() => validateDecisionBody({ category: "phase", phase: "   " })).toThrow(/phase is required/);
    expect(() => validateDecisionBody({ category: "phase", phase: null })).toThrow(/phase is required/);
  });

  it("trims the phase and enforces type, length and single-line", () => {
    expect(validateDecisionBody({ category: "phase", phase: "  Phase 2 " }).phase).toBe("Phase 2");
    expect(() => validateDecisionBody({ category: "phase", phase: 3 })).toThrow(/string/);
    expect(() => validateDecisionBody({ category: "phase", phase: "x".repeat(81) })).toThrow(/exceeds/);
    expect(validateDecisionBody({ category: "phase", phase: "x".repeat(80) }).phase).toHaveLength(80);
    expect(() => validateDecisionBody({ category: "phase", phase: "a\nb" })).toThrow(/single line/);
    expect(() => validateDecisionBody({ category: "phase", phase: "a\u0000b" })).toThrow(/single line/);
  });

  it("drops phase for non-phase categories (no stale phase after a change)", () => {
    expect(validateDecisionBody({ category: "urgent", phase: "P1" })).toEqual({ category: "urgent" });
    expect(() => validateDecisionBody({ category: "ignored", phase: 5 })).toThrow(/string/); // wrong type is still an error
  });

  it("validates the note", () => {
    expect(validateDecisionBody({ category: "urgent", note: "  a\nb  " }).note).toBe("a\nb");
    expect(validateDecisionBody({ category: "urgent", note: "   " }).note).toBeUndefined();
    expect(validateDecisionBody({ category: "urgent", note: null }).note).toBeUndefined();
    expect(validateDecisionBody({ category: "urgent", note: "x".repeat(2000) }).note).toHaveLength(2000);
    expect(() => validateDecisionBody({ category: "urgent", note: "x".repeat(2001) })).toThrow(/exceeds/);
    expect(() => validateDecisionBody({ category: "urgent", note: 7 })).toThrow(/string/);
    expect(() => validateDecisionBody({ category: "urgent", note: "a\u0007b" })).toThrow(/control/);
  });

  it("ignores unknown fields", () => {
    expect(validateDecisionBody({ category: "urgent", decidedAt: "x", __proto__: { a: 1 }, extra: 1 })).toEqual({ category: "urgent" });
  });
});

describe("issue ids", () => {
  it("accepts parser slugs with dedupe suffixes and rejects anything else", () => {
    for (const id of ["a", "first-issue", "dup-2-2", "x".repeat(200)]) expect(isValidIssueId(id)).toBe(true);
    for (const id of ["", "-a", "A", "a/b", "../x", "a b", "a_b", "__proto__", "x".repeat(201), 3, undefined]) {
      expect(isValidIssueId(id)).toBe(false);
    }
  });
});

describe("parseDecisionMap", () => {
  it("keeps valid entries, drops corrupt ones and survives bad JSON", () => {
    const good = { category: "phase", phase: "P1", note: "n", decidedAt: "2026-11-28T08:00:00.000Z" };
    const map = parseDecisionMap(
      JSON.stringify({
        ok: good,
        "bad-cat": { ...good, category: "zzz" },
        "no-phase": { category: "phase", decidedAt: good.decidedAt },
        "bad-date": { ...good, decidedAt: "nope" },
        "Bad Id": good,
        str: "x",
      }),
    );
    expect(Object.keys(map)).toEqual(["ok"]);
    expect(map.ok).toEqual(good);
    expect(parseDecisionMap("{not json")).toEqual({});
    expect(parseDecisionMap("[]")).toEqual({});
    expect(parseDecisionMap("null")).toEqual({});
  });

  it("an id like 'constructor' does not resolve through the prototype", () => {
    const map = parseDecisionMap("{}");
    expect(Object.hasOwn(map, "constructor")).toBe(false);
    expect(map["constructor"]).toBeUndefined();
  });
});

function issue(id: string, extra: Partial<Issue> = {}): Issue {
  return { id, title: `Title ${id}`, text: `text ${id}`, html: `<p>${id}</p>`, screenshots: [], ...extra };
}
const T = "2026-11-28T08:00:00.000Z";
const NOW = new Date("2026-11-28T09:00:00.000Z");

describe("buildPlan", () => {
  const issues = [
    issue("a", { card: "t_aaa" }),
    issue("b"),
    issue("c", { card: "t_ccc" }),
    issue("d"),
    issue("e"),
    issue("f"),
  ];

  it("decided issues become items, undecided become remaining, in document order", () => {
    const plan = buildPlan({
      slug: "doc",
      board: "bd",
      issues,
      planId: "plan-00000000-0000000000000000",
      now: NOW,
      decisions: {
        a: { category: "urgent", decidedAt: T },
        b: { category: "phase", phase: "Backend", note: "do it", decidedAt: T },
        c: { category: "ignored", decidedAt: T },
        d: { category: "ignored", decidedAt: T },
        e: { category: "not-urgent", decidedAt: T },
      },
    });
    expect(plan.status).toBe("pending_apply");
    expect(plan.slug).toBe("doc");
    expect(plan.board).toBe("bd");
    expect(plan.createdAt).toBe(NOW.toISOString());
    expect(plan.items.map((i) => i.issueId)).toEqual(["a", "b", "c", "d", "e"]);
    expect(plan.remaining).toEqual(["f"]);
  });

  it("maps categories to action, title, priority (SPEC F3, section 7)", () => {
    const plan = buildPlan({
      slug: "doc",
      board: "bd",
      issues,
      planId: "plan-00000000-0000000000000000",
      now: NOW,
      decisions: {
        a: { category: "urgent", decidedAt: T },
        b: { category: "phase", phase: "Backend", note: "do it", decidedAt: T },
        c: { category: "ignored", decidedAt: T },
        d: { category: "ignored", decidedAt: T },
        e: { category: "not-urgent", decidedAt: T },
      },
    });
    const by = Object.fromEntries(plan.items.map((i) => [i.issueId, i]));
    expect(by.a).toMatchObject({ action: "update", card: "t_aaa", priority: "high", cardTitle: "Title a" });
    expect(by.b).toMatchObject({
      action: "create",
      priority: "normal",
      cardTitle: "[Backend] Title b",
      phase: "Backend",
      note: "do it",
      idempotencyKey: "design-doc-b",
    });
    expect(by.b.card).toBeUndefined();
    expect(by.c).toMatchObject({ action: "comment", card: "t_ccc", priority: null });
    expect(by.d).toMatchObject({ action: "skip", priority: null });
    expect(by.e).toMatchObject({ action: "create", priority: "low", cardTitle: "Title e" });
    expect(by.e.phase).toBeUndefined();
    expect(by.a.text).toBe("text a");
  });

  it("nothing decided: no items, every issue remaining", () => {
    const plan = buildPlan({ slug: "d", board: "b", issues, decisions: {}, planId: "plan-00000000-0000000000000000", now: NOW });
    expect(plan.items).toEqual([]);
    expect(plan.remaining).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("everything decided: remaining is empty", () => {
    const decisions = Object.fromEntries(issues.map((i) => [i.id, { category: "ignored" as const, decidedAt: T }]));
    const plan = buildPlan({ slug: "d", board: "b", issues, decisions, planId: "plan-00000000-0000000000000000", now: NOW });
    expect(plan.items).toHaveLength(6);
    expect(plan.remaining).toEqual([]);
  });

  it("ignores decisions for issues that no longer exist and prototype names", () => {
    const plan = buildPlan({
      slug: "d",
      board: "b",
      issues: [issue("constructor"), issue("a")],
      decisions: { gone: { category: "urgent", decidedAt: T }, a: { category: "urgent", decidedAt: T } },
      planId: "plan-00000000-0000000000000000",
      now: NOW,
    });
    expect(plan.items.map((i) => i.issueId)).toEqual(["a"]);
    expect(plan.remaining).toEqual(["constructor"]);
  });
});

describe("plan ids", () => {
  it("are unique per call, well-formed, and sortable by time", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newPlanId(NOW)));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(isValidPlanId(id)).toBe(true);
    expect(newPlanId(new Date("2026-01-01T00:00:00Z")) < newPlanId(new Date("2026-12-01T00:00:00Z"))).toBe(true);
  });

  it("reject anything that is not a generated id (no path characters)", () => {
    for (const id of ["", "plan-1", "../plan-00000000-0000000000000000", "plan-00000000-0000000000000000.json", "plan-00000000-ZZZZ", 3]) {
      expect(isValidPlanId(id)).toBe(false);
    }
  });
});

describe("parsePlan", () => {
  const base: Plan = {
    planId: "plan-00000000-0000000000000000",
    slug: "d",
    board: "b",
    createdAt: T,
    status: "pending_apply",
    items: [],
    remaining: [],
  };
  it("accepts a valid plan and rejects mismatches or corruption", () => {
    expect(parsePlan(JSON.stringify(base), base.planId)).toEqual(base);
    expect(parsePlan(JSON.stringify(base), "plan-11111111-1111111111111111")).toBeNull();
    expect(parsePlan(JSON.stringify({ ...base, status: "weird" }))).toBeNull();
    expect(parsePlan(JSON.stringify({ ...base, items: {} }))).toBeNull();
    expect(parsePlan(JSON.stringify({ ...base, createdAt: "x" }))).toBeNull();
    expect(parsePlan("{oops")).toBeNull();
    expect(parsePlan("[]")).toBeNull();
  });
});

describe("buildPlan card title cap (R4 M1)", () => {
  const build = (title: string, category: "phase" | "urgent", phase?: string) =>
    buildPlan({
      slug: "doc",
      board: "bd",
      issues: [issue("long", { title })],
      planId: "plan-00000000-0000000000000000",
      now: NOW,
      decisions: { long: category === "phase" ? { category, phase: phase!, decidedAt: T } : { category, decidedAt: T } },
    }).items[0]!;

  it("keeps cardTitle within MAX_CARD_TITLE for a 2000-char heading, with an ellipsis", () => {
    const urgent = build("x".repeat(2000), "urgent");
    expect(Array.from(urgent.cardTitle).length).toBe(MAX_CARD_TITLE);
    expect(urgent.cardTitle.endsWith("\u2026")).toBe(true);
    expect(urgent.issueTitle).toBe("x".repeat(2000)); // the full title stays in issueTitle
  });

  it("counts the [phase] prefix and cuts on code points, not UTF-16 units", () => {
    const phase = "P".repeat(80);
    const item = build("\u{1F600}".repeat(2000), "phase", phase);
    expect(Array.from(item.cardTitle).length).toBeLessThanOrEqual(MAX_CARD_TITLE);
    expect(item.cardTitle.startsWith(`[${phase}] `)).toBe(true);
    expect(item.cardTitle).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // no lone surrogate
  });

  it("leaves titles at or under the cap untouched", () => {
    expect(build("y".repeat(MAX_CARD_TITLE), "urgent").cardTitle).toBe("y".repeat(MAX_CARD_TITLE));
    expect(build("Short", "phase", "P1").cardTitle).toBe("[P1] Short");
  });
});
