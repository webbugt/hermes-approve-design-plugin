import { ParseError } from "@/lib/parser";
import { saveDocument } from "@/lib/storage";
import { ValidationError, validatePublishBody } from "@/lib/validation";

export const dynamic = "force-dynamic";

/** Hard cap on the raw request body (markdown is capped at 512 KB inside it). */
const MAX_BODY_BYTES = 1024 * 1024;

function baseUrl(req: Request): string {
  const configured = process.env.APP_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(req.url).origin;
}

export async function POST(req: Request): Promise<Response> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return Response.json({ error: "request body too large" }, { status: 413 });
  }

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return Response.json({ error: "could not read request body" }, { status: 400 });
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "request body too large" }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "body must be valid JSON" }, { status: 400 });
  }

  try {
    const input = validatePublishBody(body);
    await saveDocument({
      slug: input.slug,
      title: input.title,
      board: input.board,
      markdown: input.markdown,
    });
    return Response.json(
      { slug: input.slug, url: `${baseUrl(req)}/docs/${input.slug}`, issues: input.parsed.issues.length },
      { status: 201 },
    );
  } catch (e) {
    if (e instanceof ValidationError || e instanceof ParseError) {
      return Response.json({ error: e.message }, { status: 400 });
    }
    console.error("publish failed", e);
    return Response.json({ error: "internal error" }, { status: 500 });
  }
}
