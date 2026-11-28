import { describe, expect, it } from "vitest";
import { ParseError, isAllowedImageUrl, parseDocument, slugify, splitFrontMatter } from "@/lib/parser";

describe("front matter", () => {
  it("reads title, slug, board", () => {
    const { frontMatter, body } = splitFrontMatter("---\ntitle: My design\nslug: my-design\nboard: other\n---\n## A\ntext\n");
    expect(frontMatter).toEqual({ title: "My design", slug: "my-design", board: "other" });
    expect(body).toBe("## A\ntext\n");
  });

  it("is optional", () => {
    expect(splitFrontMatter("## A\n").frontMatter).toEqual({});
  });

  it("rejects malformed YAML and non-mapping front matter", () => {
    expect(() => splitFrontMatter("---\ntitle: [unclosed\n---\n## A\n")).toThrow(ParseError);
    expect(() => splitFrontMatter("---\n- a\n- b\n---\n## A\n")).toThrow(ParseError);
    expect(() => splitFrontMatter("---\ntitle:\n  nested: x\n---\n## A\n")).toThrow(ParseError);
  });
});

describe("issues from H2 headings", () => {
  it("makes one issue per H2 and ignores H1, H3 and preamble", () => {
    const doc = parseDocument(
      ["# Doc title", "", "intro text", "", "## First issue", "body one", "### sub", "more", "", "## Second issue", "body two"].join("\n"),
    );
    expect(doc.title).toBe("Doc title");
    expect(doc.issues.map((i) => i.title)).toEqual(["First issue", "Second issue"]);
    expect(doc.issues[0].text).toBe("body one\n### sub\nmore");
    expect(doc.issues[1].text).toBe("body two");
  });

  it("front matter title wins over H1", () => {
    expect(parseDocument("---\ntitle: FM\n---\n# H1\n## A\n").title).toBe("FM");
  });

  it("does not treat H2 inside a fenced code block as an issue", () => {
    const doc = parseDocument("## Real\n```md\n## not an issue\n```\nafter\n## Other\n");
    expect(doc.issues.map((i) => i.title)).toEqual(["Real", "Other"]);
    expect(doc.issues[0].text).toContain("## not an issue");
    expect(doc.issues[0].text).toContain("after");
  });

  it("returns no issues when there is no H2", () => {
    expect(parseDocument("# Only title\ntext").issues).toEqual([]);
  });

  it("handles CRLF and empty headings", () => {
    const doc = parseDocument("## A\r\nbody\r\n##\r\nx\r\n");
    expect(doc.issues.map((i) => i.title)).toEqual(["A", "Untitled issue"]);
  });

  it("strips inline markup and closing hashes from titles", () => {
    expect(parseDocument("## **Bold** `code` [link](http://x.y) ##\n").issues[0].title).toBe("Bold code link");
  });
});

describe("stable issue ids", () => {
  it("slugifies headings", () => {
    expect(slugify("Use Postgres, not SQLite!")).toBe("use-postgres-not-sqlite");
    expect(slugify("Đurđevac čćšž")).toBe("durdevac-ccsz");
    expect(slugify("!!!")).toBe("issue");
  });

  it("de-duplicates with -2, -3", () => {
    const doc = parseDocument("## Auth\na\n## Auth\nb\n## Auth\nc\n## auth\nd\n");
    expect(doc.issues.map((i) => i.id)).toEqual(["auth", "auth-2", "auth-3", "auth-4"]);
  });

  it("never collides with an explicit heading that looks like a suffix", () => {
    const doc = parseDocument("## Auth 2\n## Auth\n## Auth\n");
    const ids = doc.issues.map((i) => i.id);
    expect(ids).toEqual(["auth-2", "auth", "auth-3"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is stable across parses", () => {
    const md = "## A b\n## A b\n";
    expect(parseDocument(md).issues.map((i) => i.id)).toEqual(parseDocument(md).issues.map((i) => i.id));
  });
});

describe("card id extraction", () => {
  it("extracts card id and removes the comment from the text", () => {
    const [i] = parseDocument("## A\nsome text\n<!-- card: t_c66d8c7e -->\nmore\n").issues;
    expect(i.card).toBe("t_c66d8c7e");
    expect(i.text).toBe("some text\n\nmore");
  });

  it("tolerates whitespace variants and is per issue", () => {
    const doc = parseDocument("## A\n<!--card:t_abc123-->\n## B\nno card\n## C\n<!--   card:   t_zzz9   -->\n");
    expect(doc.issues.map((i) => i.card)).toEqual(["t_abc123", undefined, "t_zzz9"]);
  });

  it("ignores malformed ids and card comments inside code", () => {
    const doc = parseDocument("## A\n<!-- card: bogus -->\n## B\n```\n<!-- card: t_inCode -->\n```\n");
    expect(doc.issues[0].card).toBeUndefined();
    expect(doc.issues[1].card).toBeUndefined();
  });
});

describe("screenshot extraction", () => {
  it("extracts http(s) and /uploads images and removes them from text", () => {
    const [i] = parseDocument(
      "## A\ntext ![shot one](https://example.com/a.png) and\n![two](/uploads/b.png \"title\")\n![three](http://x.test/c.jpg)\n",
    ).issues;
    expect(i.screenshots).toEqual([
      { alt: "shot one", url: "https://example.com/a.png" },
      { alt: "two", url: "/uploads/b.png" },
      { alt: "three", url: "http://x.test/c.jpg" },
    ]);
    expect(i.text).not.toContain("![");
    expect(i.text).toContain("text");
  });

  it("drops disallowed image URLs", () => {
    const [i] = parseDocument(
      [
        "## A",
        "![a](javascript:alert(1))",
        "![b](data:image/png;base64,AAAA)",
        "![c](file:///etc/passwd)",
        "![d](//evil.test/x.png)",
        "![e](relative/x.png)",
        "![f](/uploads/../secret.png)",
        "![g](/other/x.png)",
        "![ok](/uploads/sub/ok.png)",
      ].join("\n"),
    ).issues;
    expect(i.screenshots).toEqual([{ alt: "ok", url: "/uploads/sub/ok.png" }]);
    expect(i.text).not.toMatch(/javascript|data:|file:/);
  });

  it("does not extract images from code", () => {
    const [i] = parseDocument("## A\n`![x](https://a.b/c.png)`\n```\n![y](https://a.b/d.png)\n```\n").issues;
    expect(i.screenshots).toEqual([]);
    expect(i.text).toContain("![y](https://a.b/d.png)");
  });

  it("isAllowedImageUrl cases", () => {
    expect(isAllowedImageUrl("https://a.b/c.png")).toBe(true);
    expect(isAllowedImageUrl("/uploads/x.png")).toBe(true);
    expect(isAllowedImageUrl("/uploads/%2e%2e/x.png")).toBe(false);
    expect(isAllowedImageUrl("/uploads/")).toBe(false);
    expect(isAllowedImageUrl("https://u:p@a.b/c.png")).toBe(false);
    expect(isAllowedImageUrl("ftp://a.b/c.png")).toBe(false);
    expect(isAllowedImageUrl("")).toBe(false);
  });
});

describe("sanitisation of HTML", () => {
  it("removes script/style/iframe blocks with their content", () => {
    const [i] = parseDocument(
      "## A\nbefore<script>alert(1)</script>after\n<style>body{display:none}</style>\n<iframe src=\"x\"></iframe>\n<SCRIPT>unterminated(",
    ).issues;
    expect(i.text).toContain("beforeafter");
    expect(i.text).not.toMatch(/alert|display|iframe|unterminated|<script/i);
  });

  it("removes inline raw tags and event-handler attributes but keeps text", () => {
    const [i] = parseDocument('## A\nhello <b onclick="evil()">world</b> <img src=x onerror=alert(1)>!\n').issues;
    expect(i.text).toBe("hello world !");
  });

  it("drops a whole raw HTML block (CommonMark html block), including its text", () => {
    const [i] = parseDocument('## A\n<div onclick="evil()">hello <b>world</b></div>\n<img src=x onerror=alert(1)>\n\nafter\n').issues;
    expect(i.text).toBe("after");
  });

  it("removes ordinary HTML comments", () => {
    const [i] = parseDocument("## A\nx <!-- secret note --> y\n<!-- unterminated").issues;
    expect(i.text).toBe("x  y");
  });

  it("neutralises unsafe link schemes but keeps safe ones", () => {
    const [i] = parseDocument(
      "## A\n[bad](javascript:alert(1)) [ok](https://a.b/c) [mail](mailto:a@b.c) [anchor](#x) [rel](/docs/x) [data](data:text/html,x) [proto](//evil.test)\n",
    ).issues;
    expect(i.text).toBe("bad [ok](https://a.b/c) [mail](mailto:a@b.c) [anchor](#x) [rel](/docs/x) data proto");
  });

  it("removes reference definitions with unsafe schemes", () => {
    const [i] = parseDocument("## A\n[x][1]\n\n[1]: javascript:alert(1)\n[2]: https://ok.test\n").issues;
    expect(i.text).not.toContain("javascript");
    expect(i.text).toContain("[2]: https://ok.test");
  });

  it("keeps autolinks and leaves code untouched", () => {
    const [i] = parseDocument("## A\n<https://example.com> and `<b>x</b>`\n```html\n<script>keep()</script>\n```\n").issues;
    expect(i.text).toContain("<https://example.com>");
    expect(i.text).toContain("`<b>x</b>`");
    expect(i.text).toContain("<script>keep()</script>");
  });

  it("does not let a comment hide an image or smuggle a card", () => {
    const [i] = parseDocument("## A\n<!-- ![x](https://a.b/c.png) -->\n").issues;
    expect(i.screenshots).toEqual([]);
  });
});
