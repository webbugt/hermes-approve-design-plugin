// Seeds a running app with fixture data for the screenshot harness.
// Usage: node scripts/fixture.mjs <baseUrl> <dataDir>
//  - writes a synthetic mock screenshot to <dataDir>/uploads/login-slow.png
//  - publishes "demo-review" (3 issues, issue 2 has the screenshot)
//  - publishes "checkout-flow" with two decisions and a confirmed plan (for the dashboard)
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const [base, dataDir] = process.argv.slice(2);
if (!base || !dataDir) {
  console.error("usage: node scripts/fixture.mjs <baseUrl> <dataDir>");
  process.exit(2);
}

/** Minimal PNG writer: a synthetic mock "slow login" screen, no real user data. */
function mockPng(w, h) {
  const px = Buffer.alloc(w * h * 4);
  const rect = (x0, y0, x1, y1, [r, g, b]) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * w + x) * 4;
        px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = 255;
      }
    }
  };
  rect(0, 0, w, h, [240, 242, 246]);
  rect(0, 0, w, 48, [42, 91, 215]); // header bar
  rect(w / 2 - 140, 90, w / 2 + 140, 330, [255, 255, 255]); // login card
  rect(w / 2 - 110, 130, w / 2 + 110, 166, [214, 219, 227]); // user field
  rect(w / 2 - 110, 186, w / 2 + 110, 222, [214, 219, 227]); // password field
  rect(w / 2 - 110, 250, w / 2 + 110, 290, [42, 91, 215]); // sign-in button
  rect(w / 2 - 110, 300, w / 2 - 110 + 150, 312, [179, 38, 30]); // red "slow" progress bar
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(path.join(dataDir, "uploads"), { recursive: true });
writeFileSync(path.join(dataDir, "uploads", "login-slow.png"), mockPng(640, 360));

const json = { "content-type": "application/json" };
async function call(method, url, body) {
  const res = await fetch(base + url, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text}`);
  return JSON.parse(text);
}

const demo = `---
title: Login and navigation review
board: hermes-approve-design-plugin
---
# Login and navigation review

## Slow login
Signing in takes about nine seconds on a cold start. The spinner shows, but nothing tells the user that the server is waking up.

<!-- card: t_demo001 -->

## Broken navigation on phones
The top navigation overflows at 390 px width and the last two items cannot be reached. See the screenshot below.

![Login screen with the slow progress bar](/uploads/login-slow.png)

## Dark mode
Several users asked for a dark theme. No card exists for this yet.
`;

const checkout = `# Checkout flow audit

## Coupon field is hidden
The coupon field only appears after the payment step.

## Error banner wording
The banner says "Error 17" without a hint.

## Receipt email layout
The receipt breaks in one mail client.
`;

console.log(await call("POST", "/api/publish", { slug: "demo-review", markdown: demo }));
console.log(await call("POST", "/api/publish", { slug: "checkout-flow", markdown: checkout }));

await call("PUT", "/api/docs/checkout-flow/decisions/coupon-field-is-hidden", { category: "urgent", note: "Blocks conversion" });
await call("PUT", "/api/docs/checkout-flow/decisions/error-banner-wording", { category: "phase", phase: "Phase 2" });
console.log(await call("POST", "/api/docs/checkout-flow/confirm", {}));

// demo-review: issue 1 decided, so the viewer opens on issue 2 (the one with the screenshot).
await call("PUT", "/api/docs/demo-review/decisions/slow-login", { category: "urgent", note: "Customer escalation" });
console.log("fixture ready");
