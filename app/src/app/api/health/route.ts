export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    status: "ok",
    branch: process.env.BUILD_BRANCH ?? "unknown",
    commit: process.env.BUILD_COMMIT ?? "unknown",
  });
}
