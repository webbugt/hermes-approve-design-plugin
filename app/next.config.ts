import { execFileSync } from "node:child_process";
import type { NextConfig } from "next";

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const nextConfig: NextConfig = {
  env: {
    // Exposed for deployment verification (HTML <meta> tags and /api/health).
    BUILD_BRANCH: process.env.BUILD_BRANCH ?? git(["rev-parse", "--abbrev-ref", "HEAD"]) ?? "unknown",
    BUILD_COMMIT: process.env.BUILD_COMMIT ?? git(["rev-parse", "HEAD"]) ?? "unknown",
  },
};

export default nextConfig;
