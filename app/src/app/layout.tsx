import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Design approvals",
  other: {
    "build-branch": process.env.BUILD_BRANCH ?? "unknown",
    "build-commit": process.env.BUILD_COMMIT ?? "unknown",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
