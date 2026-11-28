import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOARD,
  MAX_MARKDOWN_BYTES,
  ValidationError,
  assertValidSlug,
  isValidSlug,
  validatePublishBody,
} from "@/lib/validation";

const md = "## One\ntext\n";

describe("slug validation", () => {
  it.each(["a", "design-1", "0abc", "a".repeat(81)])("accepts %s", (s) => {
    expect(isValidSlug(s)).toBe(true);
  });

  it.each([
    "",
    "-leading",
    "Upper",
    "has space",
    "under_score",
    "dot.dot",
    "a".repeat(82),
    "../etc/passwd",
    "..",
    ".",
    "a/b",
    "a\\b",
    "%2e%2e",
    "a\u0000b",
    "slug\n",
    "ünï",
  ])("rejects %j", (s) => {
    expect(isValidSlug(s)).toBe(false);
    expect(() => assertValidSlug(s)).toThrow(ValidationError);
  });

  it("rejects non-strings", () => {
    for (const v of [undefined, null, 1, {}, ["a"]]) expect(isValidSlug(v)).toBe(false);
  });
});

describe("validatePublishBody", () => {
  it("accepts a minimal body and applies defaults", () => {
    const r = validatePublishBody({ slug: "doc-1", markdown: md });
    expect(r.slug).toBe("doc-1");
    expect(r.title).toBe("doc-1");
    expect(r.board).toBe(DEFAULT_BOARD);
    expect(r.parsed.issues).toHaveLength(1);
  });

  it("title precedence: body > front matter > H1 > slug", () => {
    expect(validatePublishBody({ slug: "s", title: "T", markdown: "---\ntitle: FM\n---\n# H\n## a" }).title).toBe("T");
    expect(validatePublishBody({ slug: "s", markdown: "---\ntitle: FM\n---\n# H\n## a" }).title).toBe("FM");
    expect(validatePublishBody({ slug: "s", markdown: "# H\n## a" }).title).toBe("H");
  });

  it("board precedence: body > front matter > default; board is validated", () => {
    expect(validatePublishBody({ slug: "s", board: "b1", markdown: "---\nboard: fm\n---\n## a" }).board).toBe("b1");
    expect(validatePublishBody({ slug: "s", markdown: "---\nboard: fm\n---\n## a" }).board).toBe("fm");
    expect(() => validatePublishBody({ slug: "s", board: "../x", markdown: md })).toThrow(ValidationError);
    expect(() => validatePublishBody({ slug: "s", markdown: "---\nboard: --evil\n---\n## a" })).toThrow(ValidationError);
  });

  it("request slug wins over front matter slug", () => {
    expect(validatePublishBody({ slug: "real", markdown: "---\nslug: ../../x\n---\n## a" }).slug).toBe("real");
  });

  it.each([null, "str", 1, [], undefined])("rejects non-object body %j", (b) => {
    expect(() => validatePublishBody(b)).toThrow(ValidationError);
  });

  it("rejects missing or non-string markdown", () => {
    expect(() => validatePublishBody({ slug: "s" })).toThrow(/markdown/);
    expect(() => validatePublishBody({ slug: "s", markdown: 5 })).toThrow(/markdown/);
    expect(() => validatePublishBody({ slug: "s", markdown: "   \n" })).toThrow(/markdown/);
  });

  it("rejects bad slugs and traversal attempts", () => {
    for (const slug of ["../x", "a/../b", "/abs", "A", "", undefined]) {
      expect(() => validatePublishBody({ slug, markdown: md })).toThrow(ValidationError);
    }
  });

  it("rejects oversized markdown but accepts the limit", () => {
    const head = "## A\n";
    const atLimit = head + "x".repeat(MAX_MARKDOWN_BYTES - head.length);
    expect(Buffer.byteLength(atLimit)).toBe(MAX_MARKDOWN_BYTES);
    expect(() => validatePublishBody({ slug: "s", markdown: atLimit })).not.toThrow();
    expect(() => validatePublishBody({ slug: "s", markdown: atLimit + "x" })).toThrow(/exceeds/);
  });

  it("measures size in bytes, not characters", () => {
    const md2 = "## A\n" + "č".repeat(MAX_MARKDOWN_BYTES / 2);
    expect(() => validatePublishBody({ slug: "s", markdown: md2 })).toThrow(/exceeds/);
  });

  it("rejects markdown with no issues, NUL bytes, bad front matter", () => {
    expect(() => validatePublishBody({ slug: "s", markdown: "# only a title" })).toThrow(/no issues/);
    expect(() => validatePublishBody({ slug: "s", markdown: "## a\u0000b" })).toThrow(/NUL/);
    expect(() => validatePublishBody({ slug: "s", markdown: "---\ntitle: [x\n---\n## a" })).toThrow(/front matter/);
  });

  it("rejects non-string title/board and overlong title", () => {
    expect(() => validatePublishBody({ slug: "s", markdown: md, title: 1 })).toThrow(/title/);
    expect(() => validatePublishBody({ slug: "s", markdown: md, board: 1 })).toThrow(/board/);
    expect(() => validatePublishBody({ slug: "s", markdown: md, title: "x".repeat(201) })).toThrow(/title/);
  });
});
