import { readUpload } from "@/lib/storage";

export const dynamic = "force-dynamic";

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/** Plain file names only: no separators, no leading dot, raster images only (no SVG). */
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(png|jpe?g|gif|webp)$/i;

/** Serves screenshots placed in DATA_DIR/uploads (SPEC section 4 `/uploads/...`). */
export async function GET(_req: Request, ctx: { params: Promise<{ file: string }> }): Promise<Response> {
  const { file } = await ctx.params;
  if (!FILE_RE.test(file) || file.includes("..")) return Response.json({ error: "invalid file name" }, { status: 400 });
  const data = await readUpload(file);
  if (!data) return Response.json({ error: "not found" }, { status: 404 });
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return new Response(new Uint8Array(data), {
    headers: {
      "content-type": TYPES[ext],
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-cache",
    },
  });
}
