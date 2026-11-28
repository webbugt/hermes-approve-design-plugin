# design_approve — Hermes plugin (Phase 1)

Two tools for the review flow described in `docs/SPEC.md`:

| Tool | What it does |
| --- | --- |
| `design_publish(slug, markdown, title?, board?)` | `POST {DESIGN_APP_URL}/api/publish`; returns `{ok, slug, url, issues}`. Post `url` back to the chat (SPEC D1). |
| `design_apply_plan(plan_id)` | Reads `DATA_DIR/plans/<plan_id>.json`, applies it to the kanban board, writes the results back into the same file. Idempotent. |

**Not enabled anywhere.** Installing the plugin into a profile and adding the webhook route are config changes
that need the user's OK (SPEC section 12/13). `hermes plugins validate plugin` passes (manifest, loadable,
capability probe, no collisions, security scan) and does not enable anything.

## Configuration (environment of the Hermes process)

| Variable | Default | Meaning |
| --- | --- | --- |
| `DESIGN_APP_URL` | `http://127.0.0.1:3100` | Where the Next.js app listens (ports 3100-3199 are reserved for it). http(s) only, no credentials. |
| `DATA_DIR` | `<repo>/app/data` | Same value as the app's `DATA_DIR`. The plan files are shared through it. |
| `HERMES_BIN` | `hermes` | Binary used for `kanban` calls. |

The app side (not this plugin) reads `HERMES_APPLY_WEBHOOK_URL` and `HERMES_APPLY_WEBHOOK_SECRET`.

## Kanban mapping (SPEC section 7, F3)

Every command is an argv list run with `shell=False`; `--board` is the global `kanban` flag and comes before the subcommand.
The plan builder (app) fixes `action`; the plugin re-derives it from category + card id and refuses a plan where they disagree.

| Plan item | Commands |
| --- | --- |
| `phase` / `urgent` / `not-urgent`, no card id | `hermes kanban --board <b> create --body-file <f> --priority=<n> --idempotency-key design-<slug>-<issueId> --json -- "<title>"` (no `--assignee`: left unassigned). Title is `[<phase>] <issue title>` for `phase`. |
| same, with card id | `hermes kanban --board <b> comment <id> "<text>"`, then `hermes kanban --board <b> edit <id> --priority=<n>`. The title is not edited (the card was not created by this tool). |
| `ignored`, with card id | `hermes kanban --board <b> comment <id> "ignored in design review <slug>"` only. |
| `ignored`, no card id | nothing. |

`--priority` is an integer on `hermes kanban` (higher first), so SPEC's labels map as **high = 10, normal = 0, low = -10**
(`phase` = normal, `urgent` = high, `not-urgent` = low). It is passed as one element (`--priority=-10`).

The title is passed after `--` so a title starting with `-` cannot become a flag.

### Idempotency and write-back

- Each item gets `item.apply = {status: applied|skipped|failed, cardId?, at, error?, steps: {create|comment|priority: {ok, at, error?}}}`.
- Re-running `design_apply_plan` skips `applied`/`skipped` items. A `failed` item resumes at the first step that did not succeed
  (a posted comment is not posted again). A repeated `create` reuses the idempotency key, so kanban returns the existing card.
- The file is rewritten (tmp + rename) after every item. `plan.status` becomes `applied` when every item is done, otherwise
  `failed` (plus `lastAttemptAt`); `appliedAt` is set on success.
- One apply per plan at a time (`flock` on `plans/.<id>.lock`; a second caller gets an error, not a double apply).
- The whole plan is validated before the first command (plan id, slug, board, card ids, action vs category/card, idempotency
  key `design-<slug>-<issueId>`). A tampered plan runs nothing.

## Receiving side: the Hermes webhook route (documented, not enabled)

Source: <https://hermes-agent.nousresearch.com/docs/user-guide/messaging/webhooks> (read 2026-11-28).

The app signs the same way as the gateway's "generic V2" scheme: header `X-Webhook-Timestamp` (unix seconds) and
`X-Webhook-Signature-V2` = hex HMAC-SHA256 over `"<timestamp>.<raw body>"`, keyed with `HERMES_APPLY_WEBHOOK_SECRET`.
The gateway accepts it within +-300 s and answers `404` for a bad or missing signature. Body:

```json
{"event":"plan.confirmed","planId":"plan-...-...","slug":"...","board":"...","createdAt":"...","status":"pending_apply",
 "applied":3,"remaining":1,"remainingIssues":["..."]}
```

Route to add (by the user, in the profile that should apply plans; `hermes webhook subscribe` cannot set `toolsets`):

```yaml
platforms:
  webhook:
    enabled: true
    extra:
      port: 8644
      routes:
        design-plan-confirmed:
          secret: "<same value as HERMES_APPLY_WEBHOOK_SECRET>"
          signature: generic
          # The gateway reads the event type from X-GitHub-Event / X-GitLab-Event / payload.event_type / payload.type,
          # none of which the app sends, so do not use `events:`. Filter on the payload field instead:
          filters:
            - field: "payload.event"
              equals: "plan.confirmed"
          # Webhook runs get only web/clarify tools by default; this route needs the plugin's toolset.
          toolsets: ["design_approve"]
          prompt: |
            A design review plan was confirmed. Call design_apply_plan with plan_id "{planId}" and
            report the result in one short message. Do nothing else.
          deliver: "log"
```

And in the app's environment: `HERMES_APPLY_WEBHOOK_URL=http://127.0.0.1:8644/webhooks/design-plan-confirmed`
and the same `HERMES_APPLY_WEBHOOK_SECRET`.

Notes:

- The route's agent run needs the plugin enabled in that profile; otherwise the tool does not exist. Without the webhook,
  a plan stays `pending_apply` until someone calls `design_apply_plan` (SPEC F7).
- `planId` is the only payload field used in the prompt, and it is a fixed-format id (`plan-<base36>-<16 hex>`); the
  tool validates it again and only ever reads `plans/<id>.json`.
- The app sends no delivery id, so the gateway's duplicate cache does not apply; duplicates are harmless because apply is idempotent.
- `plugin/webhook.py` has `verify_signature()` (constant-time, +-300 s, no secret = nothing verifies) for any receiver
  other than the gateway. A test pins it to a signature produced by the app's own `signWebhook`.
- Not verified live: the `filters` / `toolsets` route above follows the docs; no gateway was started or reconfigured.

## Tests

```
python -m pytest plugin        # from the repo root; needs only pytest (plugin/pytest.ini pins the rootdir, see below)
```

`plugin/pytest.ini` exists on purpose: the repo root is itself a package (install shim `__init__.py`), and without an ini file inside `plugin/` pytest would take the root as rootdir and try to import that shim as a top-level module. A 503 from the app (budget overrun or busy) is reported by `design_publish` as `HTTP 503 ... (temporary; retry in N s)`.

Run with a fake executor, so no `hermes kanban` write happens. `test_real_parser.py` parses the generated argv with Hermes'
own `kanban` argparse tree (parse only) and skips when no Hermes source is found (`HERMES_AGENT_SRC`) or its dependencies
are not importable; to include it, put Hermes' site-packages on `PYTHONPATH`.
