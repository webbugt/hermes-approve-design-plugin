# SPEC: hermes-approve-design-plugin (Phase 1)

Status: binding for Phase 1. Owner: Webbugt. Coordinator: Taxis (Org).

## 1. Goal
Agents publish a Markdown design document as an HTML page. The user walks the issues in it one at a time (optional screenshots), sorts each into a category, and confirms. The confirmed plan creates or updates Hermes kanban cards. Undecided issues stay "remaining" and the document stays open.

## 2. Binding decisions (from user)
- D1 Matrix: all agent profiles get the `design_publish` tool; the page link is posted back to the Matrix room.
- D2 Connected cards: each issue may carry a kanban card id. On confirm: a categorised issue WITH a card id updates that card; WITHOUT a card id it creates a new card. Both happen.
- D3 Confirm writes the sorted planned features (create/update). Issues not answered yet are listed as `remaining` and are NOT applied; the document stays open for later answers.
- D4 Dashboard: lists past requests (published docs) and decisions, filterable (by slug, category, status, date range, text).
- D5 Stack: Next.js (App Router, TypeScript), pnpm, vitest.
- D6 Phase 1: no authentication. Auth is planned in section 10.

## 3. Flagged defaults (user may override; all overridable)
- F1 Licence: MIT.
- F2 Categories: `phase` (requires a phase name), `urgent`, `not-urgent`, `ignored`, plus `remaining` (implicit, unanswered).
- F3 Kanban mapping: phase -> card title `[<phase>] <issue title>`, priority normal; urgent -> priority high; not-urgent -> priority low; ignored with card id -> add a comment "ignored in design review <slug>" and leave the card as it is; ignored without card id -> nothing created.
- F4 Default board: `hermes-approve-design-plugin`. A document may set `board:` in its front matter to override it.
- F5 Storage: plain files under `DATA_DIR` (default `./data`), no database in Phase 1.
- F6 App binds to 127.0.0.1 by default.
- F7 Apply path: confirm writes a plan file with status `pending_apply`, then calls the Hermes webhook (`HERMES_APPLY_WEBHOOK_URL`, HMAC-signed with `HERMES_APPLY_WEBHOOK_SECRET`) when set. If unset, the plan stays `pending_apply` until the plugin tool `design_apply_plan` runs. Apply is idempotent per plan id.

## 4. Document format (what agents publish)
- Front matter (YAML, optional): `title`, `slug`, `board`.
- Every H2 (`## `) heading is ONE issue. Its body is the issue text.
- Optional HTML comment anywhere in the issue: `<!-- card: t_xxxxx -->` links it to a kanban card.
- Screenshots: Markdown images `![alt](url)`. Only http(s) URLs or `/uploads/...` paths are allowed.
- Issue id = stable slug of the heading (lowercase, hyphenated, de-duplicated with -2, -3 suffixes).

## 5. Data model (files under DATA_DIR)
- `docs/<slug>.md`: source Markdown (as published, front matter kept).
- `docs/<slug>.meta.json`: title, slug, board, publishedAt, updatedAt, versionCount, issueCount.
- `docs/<slug>.issues.json`: sanitised issues (id, title, text, html, card?, screenshots), computed once at publish inside a time-bounded worker thread; reads never parse Markdown.
- `decisions/<slug>.json`: map issueId -> { category, phase?, note?, decidedAt }.
- `plans/<planId>.json`: { planId, slug, createdAt, status: pending_apply|applied|failed, items: [...], remaining: [issueId...] }.
- `uploads/<file>`: uploaded screenshots (Phase 1 may accept only URL links; upload is optional).
JSON here is app data, not project tracking; it does not replace PROJECT memories.

## 6. API (Next.js route handlers)
- `POST /api/publish` body `{ slug, title?, markdown, board? }` -> 201 `{ slug, url, issues: n }`. Validation: slug `^[a-z0-9][a-z0-9-]{0,80}$`, markdown max 512 KB, path traversal impossible (slug is never used raw in a path other than after validation). Invalid or oversized input is 400. If sanitising exceeds the 4 s wall-clock budget (or the queue is full), the answer is **503 + `Retry-After: 5`**, never 400: a valid document must not be rejected because the host is loaded (user decision, card C-pkg). Deterministic failures inside the worker (stack overflow on absurd nesting, heap exhausted) stay 400.
- `GET /api/docs?slug=&category=&status=&from=&to=&q=` -> list with per-doc counts of decided/remaining.
- `GET /api/docs/[slug]` -> document, issues, decisions.
- `PUT /api/docs/[slug]/decisions/[issueId]` body `{ category, phase?, note? }` -> 200. `category` in the allowed set; `phase` required when category is `phase`.
- `POST /api/docs/[slug]/confirm` -> 201 `{ planId, applied: n, remaining: n }`. Creates a plan file with ALL decided issues, includes remaining issue ids, sets `pending_apply`, calls the webhook if configured.
- `GET /api/plans?slug=` -> plans and status.

## 7. Kanban apply (plugin side, Python, invoked as argv lists, never a shell string)
For each plan item:
- category `phase`/`urgent`/`not-urgent` with `card` id -> `hermes kanban --board <b> comment <id> <text>` and `edit <id> --priority <p>` (title edit only if it was created by this tool).
- same with no card id -> `hermes kanban --board <b> create "<title>" --assignee <none> --body-file <f> --priority <p> --idempotency-key design-<slug>-<issueId>`.
- `ignored` with card -> comment only.
- Each item result is written back to the plan file (created id or error). Re-running apply skips items already applied.

## 8. UI
- `/` dashboard: table of documents and decisions, filters (slug, category, status, date range, text), each row links to the doc.
- `/docs/[slug]`: issue viewer, ONE issue at a time, next/prev, screenshots shown, four category buttons plus phase input, note field, progress "n of N decided", Confirm button (shows remaining count before confirming).
- Layout must work on phone width (390 px) and desktop (1280 px).

## 9. Security (Phase 1)
- No auth; bind to 127.0.0.1. Do not expose publicly without auth (section 10).
- Render Markdown with sanitisation (no raw HTML from the document except safe comments). No script execution.
- Validate all IDs and slugs. Plugin passes argv lists, never shell strings.
- Webhook requests are HMAC-signed; reject unsigned requests when the secret is set.

## 10. Future auth (not in Phase 1)
- Phase 2 plan: Matrix-based login or bearer tokens per profile for publish; viewer login (token or OIDC) for the UI; role `reviewer` may decide, `publisher` may publish; audit log of decisions with the user id.

## 11. Acceptance tests (vitest, must pass)
- Parser: issues from H2 headings, stable ids incl. duplicates, card id comments, screenshot extraction, sanitisation of HTML.
- Validation: bad slugs rejected, oversized markdown rejected, traversal attempts rejected.
- Decisions: category validation, `phase` required for phase, overwrite of a decision.
- Plan builder: decided issues in items, undecided in remaining, idempotent plan id per confirm call.
- Kanban argv builder: create vs update branches (card id present or absent), ignored behaviour, priorities, no shell string.
- Dashboard filter logic: each filter alone and combined, date range edges.
- Route handlers: publish 201, invalid publish 400, confirm 201 with counts.
- UI: component tests for issue navigation and category buttons (RTL or equivalent).

## 12. Plugin (Hermes)
- Folder `plugin/` in the repo with the plugin manifest and `__init__.py`.
- Tools: `design_publish(slug, markdown, title?, board?)` (POST to the app) and `design_apply_plan(plan_id)`.
- Installation into profiles is a config change and needs the user's OK. The build does not enable it in any profile.

## 13. Stop points and forbidden actions (all build cards)
- No gateway or dashboard restarts, no sudo, no edits to `~/.hermes/config.yaml` or other profiles.
- No plugin enablement in any Hermes profile.
- No live calls to paid models.
- No pushes to `main`. Work only in the assigned worktree and branch.
- Completion comment must contain: branch, commit hash, the real output of `pnpm test` (and `pnpm build` when relevant), and what is NOT done.

## 14. Repo layout
- `app/` Next.js application.
- `plugin/` Hermes plugin.
- `docs/SPEC.md` this file.
- `README.md` overview.
