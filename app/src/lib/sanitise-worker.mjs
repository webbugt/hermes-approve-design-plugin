// Worker thread entry for src/lib/sanitise-runner.ts. Plain ESM on purpose: it is
// started by path at runtime (never bundled) and loads the TypeScript parser with
// Node's native type stripping, which is why parser.ts imports "./markdown.ts".
//
// Receives { markdown } and answers with exactly one message:
//   { ok: true, parsed }                      parseDocument result
//   { ok: false, kind: "parse", message }     ParseError (client error: bad front matter, ...)
//   { ok: false, kind: "error", message }     anything else (RangeError on absurd nesting, ...)
import { parentPort, workerData } from "node:worker_threads";
import { parseDocument } from "./parser.ts";

try {
  const parsed = parseDocument(workerData.markdown);
  parentPort.postMessage({ ok: true, parsed });
} catch (e) {
  const err = e instanceof Error ? e : new Error(String(e));
  parentPort.postMessage({ ok: false, kind: err.name === "ParseError" ? "parse" : "error", message: err.message });
}
