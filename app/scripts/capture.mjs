// Headless Chrome screenshot driver (Chrome DevTools Protocol, no extra dependencies).
// Usage: node scripts/capture.mjs <baseUrl> <outDir> [chromePath]
// Chrome's debugging port must stay inside 3100-3199 (project rule): 3191.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const [base, outDir, chromePath = "google-chrome"] = process.argv.slice(2);
if (!base || !outDir) {
  console.error("usage: node scripts/capture.mjs <baseUrl> <outDir> [chromePath]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const PORT = 3191;
const profile = mkdtempSync(path.join(os.tmpdir(), "hadp-chrome-"));
const chrome = spawn(
  chromePath,
  ["--headless=new", `--remote-debugging-port=${PORT}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "--hide-scrollbars", "--no-first-run", "--disable-gpu", "about:blank"],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("chrome did not start");
}

let nextId = 1;
const pending = new Map();
const events = [];
const ws = new WebSocket(await wsUrl());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
  } else if (msg.method) events.push(msg);
};
const send = (method, params = {}) =>
  new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });

async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }).catch((e) => {
    throw new Error(`evaluate failed (${expression.slice(0, 80)}): ${e.message}`);
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception?.description));
  return r.result.value;
}

async function waitFor(expression, what, tries = 60) {
  for (let i = 0; i < tries; i++) {
    if (await evaluate(expression)) return;
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function open(url, width, height, mobile) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  const start = events.length;
  await send("Page.navigate", { url: base + url });
  for (let i = 0; i < 80; i++) {
    if (events.slice(start).some((e) => e.method === "Page.loadEventFired")) break;
    await sleep(100);
  }
  await waitFor("document.readyState === 'complete'", "load");
  // images (the fixture screenshot) must have decoded before the shot
  await waitFor("[...document.images].every((i) => i.complete)", "images");
  await sleep(300);
}

async function shot(name) {
  // Full page height at the current width, so nothing below the fold is cut off.
  const { cssContentSize } = await send("Page.getLayoutMetrics");
  const { data } = await send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: cssContentSize.width, height: Math.ceil(cssContentSize.height), scale: 1 },
  });
  const file = path.join(outDir, name);
  writeFileSync(file, Buffer.from(data, "base64"));
  const overflow = await evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth");
  console.log(`${name}: ${cssContentSize.width}x${Math.ceil(cssContentSize.height)} horizontalOverflow=${overflow}`);
  return overflow;
}

async function clickButton(label) {
  const ok = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
  if (!ok) throw new Error(`button not clickable: ${label}`);
}

await send("Page.enable");
await send("Runtime.enable");

const sizes = [
  ["390", 390, 844, true],
  ["1280", 1280, 900, false],
];
let overflowSeen = false;
try {
  for (const [label, w, h, mobile] of sizes) {
    await open("/docs/demo-review", w, h, mobile);
    overflowSeen = (await shot(`viewer-${label}.png`)) || overflowSeen;
    await open("/", w, h, mobile);
    overflowSeen = (await shot(`dashboard-${label}.png`)) || overflowSeen;
  }

  // Real-browser interaction: click Urgent on issue 2, check that the PUT passed the
  // same-origin guard (progress goes 1 -> 2 of 3), then Confirm and read the plan line.
  await open("/docs/demo-review", 390, 844, true);
  await waitFor("document.querySelector('[data-testid=issue-counter]')?.textContent === 'Issue 2 of 3'", "opens on issue 2");
  await clickButton("Not urgent");
  await waitFor("document.querySelector('[data-testid=progress]')?.textContent === '2 of 3 decided'", "decision saved via PUT");
  console.log("interaction: click Not urgent -> progress", await evaluate("document.querySelector('[data-testid=progress]').textContent"));
  await clickButton("Next");
  await clickButton("Phase");
  await evaluate("(() => { const i = document.getElementById('phase'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'Phase 3'); i.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await clickButton("Save phase");
  await waitFor("document.querySelector('[data-testid=progress]')?.textContent === '3 of 3 decided'", "phase saved");
  await clickButton("Confirm 3 decided (none remaining)");
  await waitFor("!!document.querySelector('[data-testid=confirmed]')", "confirm response");
  console.log("interaction: confirm ->", await evaluate("document.querySelector('[data-testid=confirmed]').textContent"));
  overflowSeen = (await shot("viewer-after-confirm-390.png")) || overflowSeen;
  await open("/?category=phase", 1280, 900, false);
  overflowSeen = (await shot("dashboard-filtered-1280.png")) || overflowSeen;
} finally {
  ws.close();
  chrome.kill("SIGTERM");
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
if (overflowSeen) {
  console.error("FAIL: horizontal overflow detected");
  process.exit(1);
}
