# hermes-approve-design-plugin

A Hermes plugin plus a Next.js service for reviewing agent-found issues.

1. An agent publishes a Markdown design document as an HTML page (tool: `design_publish`).
2. The Next.js app loads the document by slug and walks through the found issues one by one (with optional screenshots).
3. The user sorts each issue into **phases**, **urgent**, **not urgent** or **ignored**.
4. Once the user confirms the plan, the linked Kanban cards are updated, or new cards are created.

## Status

Phase 1 (planning). No authentication yet; auth is planned for a later phase.

Board: `hermes-approve-design-plugin`

## Write-request guard

`POST /api/publish`, `PUT /api/docs/<slug>/decisions/<issueId>` and `POST /api/docs/<slug>/confirm` refuse:

- a `Host` that is not `127.0.0.1`, `localhost` or `[::1]` (403, DNS rebinding); extra hosts via `APP_ALLOWED_HOSTS` (comma list; `name` allows any port, `name:port` only that port);
- `Sec-Fetch-Site` other than `same-origin`/`none`, or an `Origin` whose host:port differs from `Host` (403);
- any content type other than `application/json` (415; an empty body or `{}` is fine for confirm).

Requests with no `Origin` and no `Sec-Fetch-Site` (curl, the plugin) are allowed, but they must still send `Content-Type: application/json`.
