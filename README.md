# hermes-approve-design-plugin

A Hermes plugin plus a Next.js service for reviewing agent-found issues.

1. An agent publishes a Markdown design document as an HTML page (tool: `design_publish`).
2. The Next.js app loads the document by slug and walks through the found issues one by one (with optional screenshots).
3. The user sorts each issue into **phases**, **urgent**, **not urgent** or **ignored**.
4. Once the user confirms the plan, the linked Kanban cards are updated, or new cards are created.

## Status

Phase 1 (planning). No authentication yet; auth is planned for a later phase.

Board: `hermes-approve-design-plugin`
