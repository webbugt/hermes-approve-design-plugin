/**
 * SPEC section 9 Markdown sanitiser. Pure module: no I/O, no Node APIs.
 *
 * Sanitising is done on a real CommonMark parse (micromark via
 * mdast-util-from-markdown), never with regular expressions over the source:
 *
 * 1. Parse the issue body to an mdast tree with source offsets.
 * 2. Collect source edits: raw HTML nodes are deleted (inline `<script>`..
 *    `</script>` spans with their content), images are lifted out into
 *    `screenshots` (only `isAllowedImageUrl` URLs) and deleted, links and
 *    definitions with a disallowed URL are neutralised (link -> its label,
 *    definition -> removed). Code (fenced, indented, inline) is never touched.
 * 3. Apply the edits and re-parse. Repeat until a pass has no edits, so edits
 *    can never assemble new HTML or URLs out of the remaining text
 *    (`<scr<!-- -->ipt>`). `text` is that fixed point: Markdown which parses
 *    to no HTML node, no image and only allowed link URLs.
 * 4. Render the same tree to HTML with mdast-util-to-hast (no dangerous
 *    HTML) and run the result through a hast-util-sanitize allowlist.
 *
 * Consumers must render `html` (or `text` through a Markdown renderer with
 * raw HTML disabled), never the published source Markdown.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import { toHast } from "mdast-util-to-hast";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import type { Element, Nodes as HastNodes } from "hast";
import type { Definition, Nodes, Parent, Root } from "mdast";

export interface Screenshot {
  alt: string;
  url: string;
}

export interface SanitisedBody {
  /** Sanitised Markdown (a fixed point of the sanitiser; images removed). */
  text: string;
  /** Allowlist-sanitised HTML rendering of `text`. Safe to inject. */
  html: string;
  /** Kanban card id from `<!-- card: t_... -->`, if present outside code. */
  card?: string;
  screenshots: Screenshot[];
}

const CARD_COMMENT_RE = /^<!--\s*card:\s*(t_[A-Za-z0-9]+)\s*-->/;
const MAX_PASSES = 12;

/** Elements whose content is dropped together with the tags (inline HTML). */
const DROP_WITH_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "svg",
  "math",
  "textarea",
  "title",
  "xmp",
  "noembed",
  "noframes",
  "plaintext",
]);

/** Parents whose children are inline (phrasing) content. */
const PHRASING_PARENTS = new Set([
  "paragraph",
  "heading",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
]);

// ---------------------------------------------------------------------------
// URL allowlists
// ---------------------------------------------------------------------------

/** Screenshots: http(s) URLs (no credentials) or `/uploads/...` paths. */
export function isAllowedImageUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url || /[\s\u0000-\u001f\u007f-\u009f<>"'\\]/.test(url)) return false;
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
    if (!rest || rest.includes("//")) return false;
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

/**
 * Links: http, https, mailto, `#fragment`, and relative references. Anything
 * with another scheme (javascript:, data:, vbscript:, file: ...) is rejected,
 * as are protocol-relative `//host` and backslash tricks (`/\host`).
 */
export function isAllowedLinkUrl(raw: string): boolean {
  if (!raw) return false;
  if (/[\s\u0000-\u001f\u007f-\u009f\\]/.test(raw)) return false;
  if (raw.startsWith("//")) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (scheme) return ["http", "https", "mailto"].includes(scheme[1].toLowerCase());
  return true; // "#x", "/path", "path/x", "?q" - no scheme, so relative
}

// ---------------------------------------------------------------------------
// Source edits
// ---------------------------------------------------------------------------

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(src: string, start: number, end: number, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = start;
  for (const e of sorted) {
    if (e.start < cursor || e.end > end) continue; // overlapping edits cannot happen; skip defensively
    out += src.slice(cursor, e.start) + e.text;
    cursor = e.end;
  }
  return out + src.slice(cursor, end);
}

/**
 * `target.push(...items)` throws a RangeError once `items` has more than ~100k
 * entries (V8 argument limit); a 400 KB body of `<b>` tags produces that many
 * edits. Always append in a loop.
 */
function pushAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

function offsets(node: Nodes): [number, number] | null {
  const s = node.position?.start.offset;
  const e = node.position?.end.offset;
  return s === undefined || e === undefined ? null : [s, e];
}

interface PassResult {
  edits: Edit[];
  screenshots: Screenshot[];
  card?: string;
}

function analyse(src: string, tree: Root, extractCard: boolean): PassResult {
  // CommonMark: the first definition of a label wins, wherever it sits
  // (blockquote, list item ...).
  const defs = new Map<string, Definition>();
  const collect = (n: Nodes): void => {
    if (n.type === "definition" && !defs.has(n.identifier)) defs.set(n.identifier, n);
    if ("children" in n) for (const c of (n as Parent).children as Nodes[]) collect(c);
  };
  collect(tree);

  const screenshots: Screenshot[] = [];
  let card: string | undefined;

  /**
   * Delete a range. Never takes the line break after it: removing a node's
   * newline would join the next line onto this one and change the block
   * structure (`> - [r]: x` lines would nest one level deeper per removal).
   */
  const del = (s: number, e: number): Edit => ({ start: s, end: e, text: "" });

  // Titles and reference labels are not parsed as inline Markdown, so markup in
  // them would stay verbatim in `text`. Treat such links/definitions as unsafe.
  const markup = (s: string | null | undefined): boolean => !!s && /[<>]/.test(s);
  const linkOk = (url: string, title: string | null | undefined): boolean =>
    isAllowedLinkUrl(url) && !markup(title);
  const defOk = (d: Definition): boolean => linkOk(d.url, d.title) && !markup(d.label);

  // Alt text is plain text; angle brackets are never useful in it.
  const addShot = (alt: string, url: string): void => {
    if (isAllowedImageUrl(url)) screenshots.push({ alt: alt.replace(/[<>]/g, "").trim(), url: url.trim() });
  };

  /** Replace a node by its (edited) label, or delete it if the label is empty. */
  const unwrap = (node: Nodes & Parent, s: number, e: number): Edit => {
    const label = labelOf(node);
    // Autolinks (`<javascript:x>`) have no label of their own: drop them.
    if (src[s] === "<" || label === null || label.trim() === "") return del(s, e);
    return { start: s, end: e, text: label };
  };

  /** Source of a node's children with nested edits applied, or null if empty. */
  function labelOf(node: Parent): string | null {
    const kids = node.children as Nodes[];
    if (kids.length === 0) return null;
    const first = offsets(kids[0]);
    const last = offsets(kids[kids.length - 1]);
    if (!first || !last) return null;
    return applyEdits(src, first[0], last[1], editsFor(node));
  }

  function editsFor(parent: Parent): Edit[] {
    const out: Edit[] = [];
    const phrasing = PHRASING_PARENTS.has(parent.type);
    const children = parent.children as Nodes[];

    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const range = offsets(node);
      if (!range) continue;
      const [s, e] = range;

      switch (node.type) {
        case "html": {
          const tag = /^<\s*(\/)?([A-Za-z][A-Za-z0-9-]*)/.exec(node.value);
          if (phrasing && tag && !tag[1] && DROP_WITH_CONTENT.has(tag[2].toLowerCase())) {
            // Drop `<script>...</script>` with everything between the tags.
            const name = tag[2].toLowerCase();
            let j = children.length - 1;
            for (let k = i + 1; k < children.length; k++) {
              const c = children[k];
              if (c.type !== "html") continue;
              const m = /^<\s*\/\s*([A-Za-z][A-Za-z0-9-]*)/.exec(c.value);
              if (m && m[1].toLowerCase() === name) {
                j = k;
                break;
              }
            }
            const endOff = offsets(children[j])?.[1] ?? e;
            out.push(del(s, endOff));
            i = j;
            break;
          }
          if (extractCard && card === undefined) {
            const m = CARD_COMMENT_RE.exec(node.value.trimStart());
            if (m) card = m[1];
          }
          out.push(del(s, e));
          break;
        }
        case "definition":
          if (!defOk(node)) out.push(del(s, e));
          break;
        case "image":
          addShot(node.alt ?? "", node.url);
          out.push(del(s, e));
          break;
        case "imageReference": {
          const def = defs.get(node.identifier);
          if (def && defOk(def)) addShot(node.alt ?? "", def.url);
          out.push(del(s, e));
          break;
        }
        case "link":
          if (linkOk(node.url, node.title)) pushAll(out, editsFor(node));
          else out.push(unwrap(node, s, e));
          break;
        case "linkReference": {
          const def = defs.get(node.identifier);
          if (def && defOk(def) && !markup(node.label)) pushAll(out, editsFor(node));
          else out.push(unwrap(node, s, e));
          break;
        }
        default:
          if ("children" in node) pushAll(out, editsFor(node as Parent));
      }
    }
    return out;
  }

  const edits = editsFor(tree);
  return { edits, screenshots, card };
}

/** Whitespace-only tidying that cannot change what the Markdown means. */
function tidy(s: string): string {
  return s.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
}

// ---------------------------------------------------------------------------
// HTML rendering (allowlist)
// ---------------------------------------------------------------------------

const HTML_SCHEMA: Schema = {
  ...defaultSchema,
  tagNames: [
    "p",
    "br",
    "hr",
    "strong",
    "em",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "a",
  ],
  attributes: {
    a: ["href"],
    code: [["className", /^language-[A-Za-z0-9_+-]+$/]],
    ol: ["start"],
  },
  protocols: { href: ["http", "https", "mailto"] },
  strip: [...DROP_WITH_CONTENT],
  ancestors: {},
  required: {},
  clobber: [],
  clobberPrefix: "",
};

function addLinkRel(node: HastNodes): void {
  if (node.type === "element") {
    const el = node as Element;
    if (el.tagName === "a" && typeof el.properties.href === "string" && /^(https?:)/i.test(el.properties.href)) {
      el.properties.rel = ["nofollow", "noopener", "noreferrer"];
    }
  }
  if ("children" in node) for (const c of node.children as HastNodes[]) addLinkRel(c);
}

function renderHtml(tree: Root): string {
  const hast = toHast(tree, { allowDangerousHtml: false });
  const clean = sanitize(hast, HTML_SCHEMA);
  addLinkRel(clean);
  return toHtml(clean);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Sanitise one issue's Markdown body. See the module comment. */
export function sanitiseMarkdown(body: string): SanitisedBody {
  let src = tidy(body.replace(/\r\n?/g, "\n"));
  const screenshots: Screenshot[] = [];
  let card: string | undefined;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const tree = fromMarkdown(src);
    const result = analyse(src, tree, pass === 0);
    pushAll(screenshots, result.screenshots);
    if (card === undefined) card = result.card;
    if (result.edits.length === 0) {
      return { text: src, html: renderHtml(tree), card, screenshots };
    }
    src = tidy(applyEdits(src, 0, src.length, result.edits));
  }
  // Adversarially nested input that never settles: publish nothing for it.
  return { text: "", html: "", card, screenshots };
}
