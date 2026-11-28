# hermes-approve-design-plugin

A Hermes plugin plus a Next.js service for reviewing agent-found issues.

1. An agent publishes a Markdown design document as an HTML page (tool: `design_publish`).
2. The Next.js app loads the document by slug and walks through the found issues one by one (with optional screenshots).
3. The user sorts each issue into **phases**, **urgent**, **not urgent** or **ignored**.
4. Once the user confirms the plan, the linked Kanban cards are updated, or new cards are created.

## Status

Phase 1 (planning). No authentication yet; auth is planned for a later phase.

Board: `hermes-approve-design-plugin`

## Install as a Hermes plugin

`hermes plugins install` takes the repo root, so the root is a plugin too: `plugin.yaml` (name `hermes-approve-design-plugin`) and a shim `__init__.py` that only re-exports `register` from `plugin/`. The code and its tests live in `plugin/` (source of truth); `plugin/plugin.yaml` keeps the toolset name `design_approve` and a test fails if the two manifests drift. Check without installing or enabling anything:

```
hermes plugins validate <repo root>
```

Installing and enabling it in a profile is a config change that needs the user's OK; nothing in this repo does it.

## Publish answers

`POST /api/publish`: 201 on success; 400 for invalid or oversized input (retrying cannot help); 413 for a huge body; **503 with `Retry-After`** when sanitising exceeds the 4 s budget or the queue is full (retry; the document may be perfectly valid and the host just busy).

## Write-request guard

`POST /api/publish`, `PUT /api/docs/<slug>/decisions/<issueId>` and `POST /api/docs/<slug>/confirm` refuse:

- a `Host` that is not `127.0.0.1`, `localhost` or `[::1]` (403, DNS rebinding); extra hosts via `APP_ALLOWED_HOSTS` (comma list; `name` allows any port, `name:port` only that port);
- `Sec-Fetch-Site` other than `same-origin`/`none`, or an `Origin` whose host:port differs from `Host` (403);
- any content type other than `application/json` (415; an empty body or `{}` is fine for confirm).

Requests with no `Origin` and no `Sec-Fetch-Site` (curl, the plugin) are allowed, but they must still send `Content-Type: application/json`.

## UI (Phase 1)

- `/` dashboard: documents and decisions tables, filters for slug, category, status, date range and text (a plain GET form, so a filtered view is a shareable URL). Every row links to `/docs/<slug>`.
- `/docs/<slug>`: one issue at a time with Previous/Next and numbered chips, screenshots, four category buttons (Phase needs a phase name), note field, "n of N decided" progress and a Confirm button that shows how many issues stay open. The viewer opens on the first undecided issue.
- `/uploads/<file>`: serves raster images (png, jpg, gif, webp) from `DATA_DIR/uploads` for screenshots referenced as `/uploads/...`. Plain file names only, `nosniff`, sandbox CSP.
- Reads are Host-checked too (`src/proxy.ts`): a non-loopback Host that is not in `APP_ALLOWED_HOSTS` gets 403 on every page and API route.

### Screenshot harness

```
cd app
scripts/run-screenshots.sh ../docs/screenshots
```

Builds the app, starts `pnpm start -p 3100` on a throw-away `DATA_DIR`, seeds fixtures (`scripts/fixture.mjs`), drives the installed `google-chrome` over the DevTools protocol (`scripts/capture.mjs`, debug port 3191), also clicks through a decision and a confirm in the real browser, and stops the server on exit. Fixture screenshot is a synthetic mock image, not real user data.
