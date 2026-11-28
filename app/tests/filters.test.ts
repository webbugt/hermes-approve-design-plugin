import { describe, expect, it } from "vitest";
import {
  applyFilters,
  buildSearchText,
  parseDateBound,
  parseFilters,
  summariseDecisions,
  type DocFilters,
  type DocRow,
  type SearchableRow,
} from "@/lib/filters";
import { ValidationError } from "@/lib/validation";

function row(slug: string, o: Partial<DocRow> = {}): DocRow {
  return {
    slug,
    title: `Title of ${slug}`,
    board: "main-board",
    publishedAt: "2026-11-15T12:00:00.000Z",
    updatedAt: "2026-11-15T12:00:00.000Z",
    versionCount: 1,
    issues: 4,
    decided: 0,
    remaining: 4,
    categories: { phase: 0, urgent: 0, "not-urgent": 0, ignored: 0 },
    status: "open",
    planStatus: null,
    ...o,
  };
}

// Fixture: five documents that differ in every filterable property.
const alpha = row("alpha", {
  title: "Auth redesign",
  publishedAt: "2026-11-10T00:00:00.000Z",
  decided: 2,
  remaining: 2,
  categories: { phase: 1, urgent: 1, "not-urgent": 0, ignored: 0 },
});
const beta = row("beta", {
  title: "Billing",
  publishedAt: "2026-11-10T23:59:59.999Z",
  decided: 4,
  remaining: 0,
  status: "complete",
  planStatus: "pending_apply",
  categories: { phase: 0, urgent: 0, "not-urgent": 2, ignored: 2 },
});
const gamma = row("gamma", {
  title: "Search",
  publishedAt: "2026-11-11T00:00:00.000Z",
  decided: 4,
  remaining: 0,
  status: "complete",
  planStatus: "applied",
  categories: { phase: 2, urgent: 0, "not-urgent": 0, ignored: 2 },
});
const delta = row("delta", {
  title: "Mail",
  publishedAt: "2026-11-09T23:59:59.999Z",
  decided: 1,
  remaining: 3,
  planStatus: "failed",
  categories: { phase: 0, urgent: 0, "not-urgent": 0, ignored: 1 },
});
const epsilon = row("epsilon", { title: "Untouched", publishedAt: "2026-11-20T08:00:00.000Z" });
const ALL = [alpha, beta, gamma, delta, epsilon];

const text: Record<string, string> = {
  alpha: "alpha auth redesign login tokens",
  beta: "beta billing invoices stripe",
  gamma: "gamma search index",
  delta: "delta mail smtp note: ship TOMORROW",
  epsilon: "epsilon untouched",
};
// buildSearchText lower-cases its output; the fixture does the same.
const entries: SearchableRow[] = ALL.map((r) => ({ row: r, searchText: text[r.slug].toLowerCase() }));
const slugs = (f: DocFilters) => applyFilters(entries, f).map((r) => r.slug);
const qs = (s: string) => parseFilters(new URLSearchParams(s));

describe("no filters", () => {
  it("returns every row in input order", () => {
    expect(slugs({})).toEqual(["alpha", "beta", "gamma", "delta", "epsilon"]);
    expect(slugs(qs(""))).toEqual(["alpha", "beta", "gamma", "delta", "epsilon"]);
  });
});

describe("each filter alone", () => {
  it("slug is an exact match", () => {
    expect(slugs(qs("slug=beta"))).toEqual(["beta"]);
    expect(slugs(qs("slug=bet"))).toEqual([]);
    expect(slugs(qs("slug=nope"))).toEqual([]);
  });

  it("category: documents with at least one decision in it", () => {
    expect(slugs(qs("category=phase"))).toEqual(["alpha", "gamma"]);
    expect(slugs(qs("category=urgent"))).toEqual(["alpha"]);
    expect(slugs(qs("category=not-urgent"))).toEqual(["beta"]);
    expect(slugs(qs("category=ignored"))).toEqual(["beta", "gamma", "delta"]);
  });

  it("category=remaining: documents with undecided issues", () => {
    expect(slugs(qs("category=remaining"))).toEqual(["alpha", "delta", "epsilon"]);
  });

  it("status: open/complete and the newest plan status", () => {
    expect(slugs(qs("status=open"))).toEqual(["alpha", "delta", "epsilon"]);
    expect(slugs(qs("status=complete"))).toEqual(["beta", "gamma"]);
    expect(slugs(qs("status=pending_apply"))).toEqual(["beta"]);
    expect(slugs(qs("status=applied"))).toEqual(["gamma"]);
    expect(slugs(qs("status=failed"))).toEqual(["delta"]);
  });

  it("q: case-insensitive substring over the search text", () => {
    expect(slugs(qs("q=BILLING"))).toEqual(["beta"]);
    expect(slugs(qs("q=tomorrow"))).toEqual(["delta"]);
    expect(slugs(qs("q=%20%20auth%20"))).toEqual(["alpha"]); // trimmed
    expect(slugs(qs("q=zzz"))).toEqual([]);
  });

  it("q without search text matches nothing instead of everything", () => {
    expect(applyFilters([{ row: alpha }], { q: "auth" })).toEqual([]);
  });

  it("from alone and to alone", () => {
    expect(slugs(qs("from=2026-11-11"))).toEqual(["gamma", "epsilon"]);
    expect(slugs(qs("to=2026-11-10"))).toEqual(["alpha", "beta", "delta"]);
  });
});

describe("date range edges are inclusive", () => {
  it("date-only from starts at 00:00:00.000 UTC and to ends at 23:59:59.999 UTC", () => {
    // alpha = 11-10 00:00:00.000 (first instant), beta = 11-10 23:59:59.999 (last instant)
    expect(slugs(qs("from=2026-11-10&to=2026-11-10"))).toEqual(["alpha", "beta"]);
    // delta = 11-09 23:59:59.999 is out of a 11-10 range, gamma = 11-11 00:00:00.000 too
    expect(slugs(qs("from=2026-11-09&to=2026-11-09"))).toEqual(["delta"]);
    expect(slugs(qs("from=2026-11-11&to=2026-11-11"))).toEqual(["gamma"]);
  });

  it("exact timestamp bounds include a row sitting exactly on the edge, exclude 1 ms outside", () => {
    expect(slugs(qs("from=2026-11-10T00:00:00.000Z&to=2026-11-10T23:59:59.999Z"))).toEqual(["alpha", "beta"]);
    expect(slugs(qs("from=2026-11-10T00:00:00.001Z&to=2026-11-10T23:59:59.998Z"))).toEqual([]);
    expect(slugs(qs("from=2026-11-10T00:00:00.001Z&to=2026-11-10T23:59:59.999Z"))).toEqual(["beta"]);
    expect(slugs(qs("from=2026-11-10T00:00:00.000Z&to=2026-11-10T23:59:59.998Z"))).toEqual(["alpha"]);
  });

  it("from == to with a timestamp is a single instant", () => {
    expect(slugs(qs("from=2026-11-10T00:00:00Z&to=2026-11-10T00:00:00Z"))).toEqual(["alpha"]);
  });

  it("timestamps with an offset are compared as instants", () => {
    // 2026-11-10T01:00:00+01:00 == 2026-11-10T00:00:00Z
    expect(slugs(qs("from=2026-11-10T01:00:00%2B01:00&to=2026-11-10T01:00:00%2B01:00"))).toEqual(["alpha"]);
  });

  it("parseDateBound rounds date-only values to the day edges", () => {
    expect(parseDateBound("2026-11-10", "from", false)).toBe(Date.UTC(2026, 10, 10, 0, 0, 0, 0));
    expect(parseDateBound("2026-11-10", "to", true)).toBe(Date.UTC(2026, 10, 10, 23, 59, 59, 999));
  });
});

describe("combined filters (AND)", () => {
  it("category + status", () => {
    expect(slugs(qs("category=ignored&status=complete"))).toEqual(["beta", "gamma"]);
    expect(slugs(qs("category=ignored&status=open"))).toEqual(["delta"]);
  });

  it("category + date range + q", () => {
    expect(slugs(qs("category=ignored&from=2026-11-10&to=2026-11-10"))).toEqual(["beta"]);
    expect(slugs(qs("category=ignored&from=2026-11-09&q=mail"))).toEqual(["delta"]);
    expect(slugs(qs("category=ignored&q=billing&status=applied"))).toEqual([]);
  });

  it("slug + any other filter can only narrow", () => {
    expect(slugs(qs("slug=gamma&status=applied"))).toEqual(["gamma"]);
    expect(slugs(qs("slug=gamma&status=failed"))).toEqual([]);
    expect(slugs(qs("slug=gamma&category=urgent"))).toEqual([]);
  });

  it("all filters together", () => {
    expect(slugs(qs("slug=beta&category=not-urgent&status=complete&from=2026-11-10&to=2026-11-10&q=invoices"))).toEqual(["beta"]);
    expect(slugs(qs("slug=beta&category=not-urgent&status=complete&from=2026-11-10&to=2026-11-10&q=nothing"))).toEqual([]);
  });

  it("empty values are ignored", () => {
    expect(slugs(qs("slug=&category=&status=&from=&to=&q="))).toHaveLength(5);
  });
});

describe("parseFilters validation", () => {
  it.each([
    ["slug=Bad", /slug/],
    ["slug=../x", /slug/],
    ["category=urgentish", /category/],
    ["status=done", /status/],
    ["from=yesterday", /from/],
    ["to=2026-13-01", /calendar/],
    ["from=2026-02-30", /calendar/],
    ["from=2026-11-10T00:00:00", /from/], // no zone
    ["from=2026-11-11&to=2026-11-10", /after/],
    [`q=${"x".repeat(201)}`, /exceeds/],
  ])("rejects %s", (query, msg) => {
    expect(() => qs(query)).toThrow(ValidationError);
    expect(() => qs(query)).toThrow(msg);
  });

  it("accepts a leap day and equal bounds", () => {
    expect(() => qs("from=2028-02-29&to=2028-02-29")).not.toThrow();
  });
});

describe("summariseDecisions", () => {
  it("counts only current issues and derives status", () => {
    const d = { decidedAt: "2026-11-28T00:00:00.000Z" };
    const s = summariseDecisions(["a", "b", "c"], {
      a: { category: "phase", phase: "P", ...d },
      b: { category: "urgent", ...d },
      stale: { category: "ignored", ...d },
    });
    expect(s).toEqual({
      decided: 2,
      remaining: 1,
      categories: { phase: 1, urgent: 1, "not-urgent": 0, ignored: 0 },
      status: "open",
    });
    expect(summariseDecisions(["a"], { a: { category: "ignored", ...d } }).status).toBe("complete");
    expect(summariseDecisions([], {}).status).toBe("open");
  });
});

describe("buildSearchText", () => {
  it("covers slug, title, board, issue title and text, phase and note; lower-cased", () => {
    const t = buildSearchText(
      { slug: "S-Lug", title: "My TITLE", board: "Board-X" },
      [{ title: "Issue ONE", text: "Body TEXT" }],
      { a: { category: "phase", phase: "PhaseName", note: "A Note", decidedAt: "2026-11-28T00:00:00.000Z" } },
    );
    for (const part of ["s-lug", "my title", "board-x", "issue one", "body text", "phasename", "a note"]) {
      expect(t).toContain(part);
    }
    expect(t).toBe(t.toLowerCase());
  });
});
