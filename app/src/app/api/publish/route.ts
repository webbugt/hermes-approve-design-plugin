import { ParseError } from "@/lib/parser";
import { BudgetError, BusyError, parseDocumentBounded } from "@/lib/sanitise-runner";
import { saveDocument } from "@/lib/storage";
import { MAX_MARKDOWN_BYTES, ValidationError, finishPublish, prepublish } from "@/lib/validation";

export const dynamic = "force-dynamic";

/**
 * Hard cap on the raw request body. The markdown limit (512 KiB, checked in
 * validation) applies to the decoded string, but JSON escaping can inflate it:
 * a control character such as U+0001 is 1 byte in UTF-8 and 6 bytes (`\u0001`)
 * on the wire. So the cap is 6 x the markdown limit plus 64 KiB for the other
 * fields (slug, title, board, braces).
 */
const MAX_BODY_BYTES = 6 * MAX_MARKDOWN_BYTES + 64 * 1024;

function baseUrl(req: Request): string {
  const configured = process.env.APP_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(req.url).origin;
}

/**
 * Read the request body as UTF-8 text, counting bytes as they arrive. Returns
 * null (and cancels the stream) as soon as more than `max` bytes were seen, so
 * a chunked upload without content-length is never buffered past the cap.
 */
async function readBodyCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(req: Request): Promise<Response> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return Response.json({ error: "request body too large" }, { status: 413 });
  }

  let raw: string | null;
  try {
    raw = await readBodyCapped(req, MAX_BODY_BYTES);
  } catch {
    return Response.json({ error: "could not read request body" }, { status: 400 });
  }
  if (raw === null) {
    return Response.json({ error: "request body too large" }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "body must be valid JSON" }, { status: 400 });
  }

  try {
    const pre = prepublish(body);
    // Sanitising runs in a worker thread with a hard time budget (see sanitise-runner).
    const parsed = await parseDocumentBounded(pre.markdown);
    const input = finishPublish(pre, parsed);
    await saveDocument({
      slug: input.slug,
      title: input.title,
      board: input.board,
      markdown: input.markdown,
      issues: input.parsed.issues,
    });
    return Response.json(
      { slug: input.slug, url: `${baseUrl(req)}/docs/${input.slug}`, issues: input.parsed.issues.length },
      { status: 201 },
    );
  } catch (e) {
    if (e instanceof ValidationError || e instanceof ParseError || e instanceof BudgetError) {
      return Response.json({ error: e.message }, { status: 400 });
    }
    if (e instanceof BusyError) {
      return Response.json({ error: e.message }, { status: 503, headers: { "retry-after": "5" } });
    }
    console.error("publish failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
