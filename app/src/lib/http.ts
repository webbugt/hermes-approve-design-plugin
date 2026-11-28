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

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Split a Host header value into lower-case hostname and optional port. */
function splitHost(value: string): { hostname: string; port: string } | null {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(value.trim());
  return m ? { hostname: m[1].toLowerCase(), port: m[2] ?? "" } : null;
}

/**
 * Host header (falling back to the request URL's host when a runtime did not
 * set one) must be a loopback name, or listed in APP_ALLOWED_HOSTS
 * (comma-separated; `name` allows any port, `name:port` only that port).
 * This is the DNS-rebinding defence: a rebound hostname resolves to 127.0.0.1
 * but the browser still sends the attacker's name in Host.
 */
export function hostAllowed(host: string): boolean {
  const h = splitHost(host);
  if (!h) return false;
  if (LOOPBACK_HOSTNAMES.has(h.hostname)) return true;
  const extra = (process.env.APP_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.some((entry) => entry === h.hostname || (h.port !== "" && entry === `${h.hostname}:${h.port}`));
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

/**
 * Guard for state-changing routes (POST/PUT). Returns a ready-made rejection
 * or null when the request may proceed. Order: Host (403), browser
 * provenance (403), content type (415), so a cross-site text/plain form post
 * is refused as cross-site rather than as a bad media type.
 *
 * Requests without Origin and Sec-Fetch-Site (curl, the Hermes plugin) pass
 * the provenance check; they still need a loopback/allowed Host and a JSON
 * content type. A JSON content type cannot be sent cross-site without a CORS
 * preflight, which this app never answers.
 */
export function guardStateChange(req: Request): Response | null {
  const host = req.headers.get("host") ?? new URL(req.url).host;
  if (!hostAllowed(host)) return Response.json({ error: "host not allowed" }, { status: 403 });

  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") {
    return Response.json({ error: "cross-site request refused" }, { status: 403 });
  }

  const origin = req.headers.get("origin");
  if (origin !== null) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      /* "null" or garbage: refuse below */
    }
    if (originHost === null || originHost !== host.trim().toLowerCase()) {
      return Response.json({ error: "cross-origin request refused" }, { status: 403 });
    }
  }

  if (!isJsonContentType(req.headers.get("content-type"))) {
    return Response.json({ error: "content-type must be application/json" }, { status: 415 });
  }
  return null;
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
