/** Small helpers shared by route handlers. */

/**
 * Read the request body as UTF-8 text, counting bytes as they arrive. Returns
 * null (and cancels the stream) as soon as more than `max` bytes were seen, so
 * a chunked upload without content-length is never buffered past the cap.
 */
export async function readBodyCapped(req: Request, max: number): Promise<string | null> {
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

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/** Read and parse a small JSON body; failures come back as ready-made 4xx responses. */
export async function readJsonBody(req: Request, max: number): Promise<JsonBody> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) return { ok: false, response: Response.json({ error: "request body too large" }, { status: 413 }) };
  let raw: string | null;
  try {
    raw = await readBodyCapped(req, max);
  } catch {
    return { ok: false, response: Response.json({ error: "could not read request body" }, { status: 400 }) };
  }
  if (raw === null) return { ok: false, response: Response.json({ error: "request body too large" }, { status: 413 }) };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, response: Response.json({ error: "body must be valid JSON" }, { status: 400 }) };
  }
}
