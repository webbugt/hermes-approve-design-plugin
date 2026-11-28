import { NextResponse, type NextRequest } from "next/server";
import { hostAllowed } from "@/lib/http";

/**
 * DNS-rebinding defence for reads (R2b L4): every page and API route, GET
 * included, needs a loopback Host or one listed in APP_ALLOWED_HOSTS. Writes
 * keep their stricter guardStateChange check on top.
 */
export function proxy(req: NextRequest): NextResponse {
  const host = req.headers.get("host") ?? req.nextUrl.host;
  if (!hostAllowed(host)) {
    return new NextResponse("host not allowed", { status: 403, headers: { "content-type": "text/plain" } });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
