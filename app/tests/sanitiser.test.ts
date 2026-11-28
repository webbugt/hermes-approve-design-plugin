import { describe, expect, it } from "vitest";
import { parseDocument } from "@/lib/parser";
import { isAllowedLinkUrl, sanitiseMarkdown } from "@/lib/markdown";

/** Everything the UI could render for an issue. */
function rendered(md: string) {
  const [issue] = parseDocument(`## A\n${md}`).issues;
  return { issue, all: [issue.text, issue.html, JSON.stringify(issue.screenshots)].join("\n") };
}

function expectClean(all: string) {
  expect(all).not.toMatch(/<script/i);
  expect(all).not.toMatch(/onerror/i);
  expect(all).not.toMatch(/javascript:/i);
  expect(all).not.toMatch(/data:/i);
}

// The eight R1 bypass payloads (H1), published verbatim after an H2.
const PAYLOADS: Array<[string, string]> = [
  ["1 code span across blank lines", "`a\n\n<script>alert(1)</script>\n\n`"],
  ["2 escaped backtick", "\\`<img src=x onerror=alert(1)>`"],
  ["3 fence inside HTML block", "<div>\n```\n<script>alert(2)</script>\n```\n</div>"],
  ["4 reference definition in blockquote", "> [r]: javascript:alert(3)\n\n[click][r]"],
  ["5 reference definition in list item", "- [r]: javascript:alert(5)\n\n[go][r]"],
  ["6 brackets in link text", "[a [b] c](javascript:alert(4))"],
  ["7 nested parens in destination", "[x](javascript:a((1)))"],
  ["8 brackets in image alt", "![a [b]](data:image/svg+xml,x)"],
];

describe("R1 H1 bypass payloads", () => {
  for (const [name, payload] of PAYLOADS) {
    it(`payload ${name}`, () => {
      const { issue, all } = rendered(payload);
      expectClean(all);
      expect(issue.screenshots).toEqual([]);
      expect(issue.html).not.toMatch(/<(script|img|iframe|svg|div)\b/i);
      expect(issue.html).not.toMatch(/\son\w+=/i);
    });
  }

  it("keeps the harmless text of neutralised links", () => {
    expect(rendered("[a [b] c](javascript:alert(4))").issue.text).toBe("a [b] c");
    expect(rendered("[x](javascript:a((1)))").issue.text).toBe("x");
    expect(rendered("> [r]: javascript:alert(3)\n\n[click][r]").issue.text).toContain("click");
    expect(rendered("- [r]: javascript:alert(5)\n\n[go][r]").issue.text).toContain("go");
  });

  it("payload 1 only loses the HTML block, the rest is plain text", () => {
    const { issue } = rendered("`a\n\n<script>alert(1)</script>\n\n`");
    expect(issue.text).not.toContain("alert");
    expect(issue.html).toContain("<p>");
  });
});

describe("more bypass attempts", () => {
  const cases: Array<[string, string]> = [
    ["entity-encoded scheme", "[x](javascript&colon;alert(1))"],
    ["entity-encoded decimal", "[x](&#106;avascript:alert(1))"],
    ["tab inside scheme", "[x](java\tscript:alert(1))"],
    ["uppercase scheme", "[x](JaVaScRiPt:alert(1))"],
    ["javascript autolink", "<javascript:alert(1)>"],
    ["angle destination", "[x](<javascript:alert(1)>)"],
    ["reference link, collapsed", "[r][]\n\n[r]: javascript:alert(1)"],
    ["reference link, shortcut", "[r]\n\n[r]: javascript:alert(1)"],
    ["definition after use", "[x][R]\n\n[r]: javascript:alert(1)"],
    ["image reference with data url", "![x][i]\n\n[i]: data:image/svg+xml,x"],
    ["image in link", "[![x](javascript:alert(1))](javascript:alert(2))"],
    ["data link", "[x](data:text/html;base64,PHNjcmlwdD4=)"],
    ["vbscript link", "[x](vbscript:msgbox(1))"],
    ["html re-assembled by deleting a comment", "<scr<!-- -->ipt>alert(1)</scr<!-- -->ipt>"],
    ["inline script with content", "before<script>alert(1)</script>after"],
    ["unterminated inline script", "before <script>alert(1)"],
    ["event handler inline", "x <b onclick=\"alert(1)\">y</b>"],
    ["svg onload", "<svg onload=alert(1)>"],
    ["iframe srcdoc", "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>"],
    ["html in list item", "- <script>alert(1)</script>"],
    ["html in blockquote", "> <script>alert(1)</script>"],
    ["html in heading", "### x <script>alert(1)</script>"],
    ["html in link label", "[<script>alert(1)</script>](https://ok.test)"],
    ["html in emphasis", "*a <script>alert(1)</script> b*"],
    ["html in link title", '[x](https://ok.test "<script>alert(1)</script>")'],
    ["markup in definition label", "[x][<b>]\n\n[<b>]: https://ok.test"],
    ["markup in definition title", '[x][r]\n\n[r]: https://ok.test "<script>alert(1)</script>"'],
    ["setext html", "<script>alert(1)</script>\n---"],
    ["indented html", "   <script>alert(1)</script>"],
    ["CDATA / processing instruction", "<![CDATA[<script>alert(1)</script>]]> <?php alert(1) ?>"],
    ["backslash-slash relative link", "[x](/\\evil.test/x)"],
    ["protocol-relative link", "[x](//evil.test/x)"],
  ];
  for (const [name, md] of cases) {
    it(name, () => {
      const { issue, all } = rendered(md);
      expectClean(all);
      expect(issue.html).not.toMatch(/<(script|img|iframe|svg|style)\b/i);
      expect(issue.html).not.toMatch(/\son\w+=/i);
      expect(issue.html).not.toMatch(/href="(?!https?:|mailto:|#|\/(?!\/|\\))[^"]*:/i);
      expect(issue.html).not.toMatch(/href="\/[\\/]/);
      expect(issue.screenshots).toEqual([]);
    });
  }

  it("text is a fixed point: re-sanitising it changes nothing", () => {
    for (const [, payload] of PAYLOADS) {
      const first = sanitiseMarkdown(payload);
      const second = sanitiseMarkdown(first.text);
      expect(second.text).toBe(first.text);
      expect(second.html).toBe(first.html);
    }
  });

  it("deeply nested re-assembly terminates without raw HTML", () => {
    let md = "<script>alert(1)</script>";
    for (let i = 0; i < 40; i++) md = md.replace("<script>", "<scr<!-- -->ipt>").replace("</script>", "</scr<!-- -->ipt>");
    const { all } = rendered(md);
    expectClean(all);
  });
});

describe("allowed content survives", () => {
  it("keeps safe links and adds rel to external ones", () => {
    const { issue } = rendered("[a](https://ok.test/x) [m](mailto:a@b.c) [h](#frag) [r](/docs/x) [rel](x/y.html) <https://auto.test>");
    expect(issue.text).toBe(
      "[a](https://ok.test/x) [m](mailto:a@b.c) [h](#frag) [r](/docs/x) [rel](x/y.html) <https://auto.test>",
    );
    expect(issue.html).toContain('<a href="https://ok.test/x" rel="nofollow noopener noreferrer">a</a>');
    expect(issue.html).toContain('<a href="mailto:a@b.c">m</a>');
    expect(issue.html).toContain('<a href="#frag">h</a>');
    expect(issue.html).toContain('<a href="/docs/x">r</a>');
    expect(issue.html).toContain('<a href="https://auto.test" rel="nofollow noopener noreferrer">https://auto.test</a>');
  });

  it("keeps allowed reference definitions and resolves them in html", () => {
    const { issue } = rendered("[x][1]\n\n[1]: https://ok.test\n");
    expect(issue.text).toBe("[x][1]\n\n[1]: https://ok.test");
    expect(issue.html).toContain('href="https://ok.test"');
  });

  it("escapes code content in html and leaves it intact in text", () => {
    const { issue } = rendered("`<b>x</b>`\n\n```html\n<script>keep()</script>\n```\n");
    expect(issue.text).toContain("`<b>x</b>`");
    expect(issue.text).toContain("<script>keep()</script>");
    expect(issue.html).toContain("<code>&#x3C;b>x&#x3C;/b></code>");
    expect(issue.html).toContain("&#x3C;script>keep()&#x3C;/script>");
    expect(issue.html).not.toMatch(/<script/i);
    expect(issue.html).toContain('class="language-html"');
  });

  it("renders basic Markdown structure", () => {
    const { issue } = rendered("Some *em* and **strong**\n\n- one\n- two\n\n> quote\n");
    expect(issue.html).toContain("<em>em</em>");
    expect(issue.html).toContain("<strong>strong</strong>");
    expect(issue.html).toContain("<li>one</li>");
    expect(issue.html).toContain("<blockquote>");
  });

  it("html-escapes text that looks like markup", () => {
    const { issue } = rendered("a &lt;script&gt;alert(1)&lt;/script&gt; b");
    expect(issue.html).not.toMatch(/<script/i);
    expect(issue.html).toContain("&#x3C;script>");
  });
});

describe("screenshots from the AST", () => {
  it("extracts images with brackets in alt and nested parens in the URL", () => {
    const { issue } = rendered("![a [b]](https://ok.test/x_(1).png)");
    expect(issue.screenshots).toEqual([{ alt: "a [b]", url: "https://ok.test/x_(1).png" }]);
    expect(issue.text).toBe("");
  });

  it("extracts reference-style images and drops disallowed ones", () => {
    const { issue } = rendered("![ok][a] ![bad][b]\n\n[a]: /uploads/s.png\n[b]: javascript:alert(1)\n");
    expect(issue.screenshots).toEqual([{ alt: "ok", url: "/uploads/s.png" }]);
    expectClean(issue.text + issue.html);
  });

  it("keeps a valid image but strips angle brackets from its alt text", () => {
    const { issue, all } = rendered("![<script>alert(1)</script>](https://ok.test/a.png)");
    expect(issue.screenshots).toEqual([{ alt: "scriptalert(1)/script", url: "https://ok.test/a.png" }]);
    expect(all).not.toMatch(/<script/i);
  });

  it("filters every image through isAllowedImageUrl", () => {
    const { issue } = rendered(
      [
        "![a](javascript:alert(1))",
        "![b](data:image/png;base64,AAAA)",
        "![c](//evil.test/x.png)",
        "![d](https://u:p@evil.test/x.png)",
        "![e](/uploads/../x.png)",
        "![ok](https://ok.test/a.png)",
      ].join("\n"),
    );
    expect(issue.screenshots).toEqual([{ alt: "ok", url: "https://ok.test/a.png" }]);
  });
});

describe("card comments and ids", () => {
  it("extracts a card id from an inline or block comment and strips it", () => {
    expect(rendered("text <!-- card: t_abc1 --> more").issue.card).toBe("t_abc1");
    expect(rendered("<!-- card: t_abc2 -->\n\ntext").issue.card).toBe("t_abc2");
    expect(rendered("<!-- card: t_abc2 -->\n\ntext").issue.text).toBe("text");
  });

  it("ignores card comments inside code, blockquote-less script blocks and malformed ids", () => {
    expect(rendered("`<!-- card: t_x1 -->`").issue.card).toBeUndefined();
    expect(rendered("    <!-- card: t_x2 -->").issue.card).toBeUndefined();
    expect(rendered("<script>\n<!-- card: t_x3 -->\n</script>").issue.card).toBeUndefined();
    expect(rendered("<!-- card: nope -->").issue.card).toBeUndefined();
  });

  it("keeps issue ids stable", () => {
    const doc = parseDocument("## Dup\na\n## Dup\nb\n## Dup\nc\n");
    expect(doc.issues.map((i) => i.id)).toEqual(["dup", "dup-2", "dup-3"]);
  });
});

describe("isAllowedLinkUrl", () => {
  it("allows http, https, mailto, fragments and relative references only", () => {
    for (const ok of ["https://a.b", "HTTP://a.b", "mailto:a@b.c", "#x", "/a/b", "a/b", "./a", "../a", "?q=1", "a:b/c".replace("a:b", "x/y")]) {
      expect(isAllowedLinkUrl(ok), ok).toBe(true);
    }
    for (const bad of ["", "javascript:alert(1)", "JAVASCRIPT:1", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "//evil.test", "/\\evil.test", "ftp://a.b", "http://a b", "java\tscript:x", "x:y"]) {
      expect(isAllowedLinkUrl(bad), bad).toBe(false);
    }
  });
});
