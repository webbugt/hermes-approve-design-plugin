"""Tool schemas and handlers registered by __init__.register()."""

from __future__ import annotations

import json
import os
from pathlib import Path

from . import kanban_apply, publish as publish_mod

TOOLSET = "design_approve"


def data_dir() -> Path:
    """DATA_DIR of the app (SPEC F5). Default: <repo>/app/data, where `pnpm dev` from app/ puts it."""
    raw = (os.environ.get("DATA_DIR") or "").strip()
    return Path(raw) if raw else Path(__file__).resolve().parent.parent / "app" / "data"


def _ok(**data) -> str:
    return json.dumps({"ok": True, **data}, ensure_ascii=False)


def _fail(message: str, **extra) -> str:
    return json.dumps({"ok": False, "error": message, **extra}, ensure_ascii=False)


DESIGN_PUBLISH_SCHEMA = {
    "name": "design_publish",
    "description": (
        "Publish a Markdown design document as an HTML review page. Every H2 heading is one issue; "
        "an issue may carry `<!-- card: t_xxxxx -->` to link a kanban card, and screenshots as Markdown "
        "images (http(s) or /uploads/ paths only). Returns the page URL: post that link back to the chat "
        "so the user can sort the issues (phase / urgent / not-urgent / ignored) and confirm."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "slug": {"type": "string", "description": "URL slug, ^[a-z0-9][a-z0-9-]{0,80}$. Republishing a slug updates it."},
            "markdown": {"type": "string", "description": "The document, max 512 KB. Optional YAML front matter: title, slug, board."},
            "title": {"type": "string", "description": "Optional page title."},
            "board": {
                "type": "string",
                "description": "Optional kanban board slug for the resulting cards (default hermes-approve-design-plugin).",
            },
        },
        "required": ["slug", "markdown"],
    },
}

DESIGN_APPLY_PLAN_SCHEMA = {
    "name": "design_apply_plan",
    "description": (
        "Apply a confirmed design-review plan to the kanban board: creates cards for decided issues without "
        "a card id, comments/reprioritises linked cards. Idempotent per plan id; re-running skips finished items. "
        "Use it when a plan has status pending_apply and no webhook delivered it."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "plan_id": {"type": "string", "description": "Plan id returned by the confirm step, plan-<time>-<16 hex>."},
        },
        "required": ["plan_id"],
    },
}


def handle_design_publish(args: dict, **_kw) -> str:
    try:
        res = publish_mod.publish(args.get("slug"), args.get("markdown"), args.get("title"), args.get("board"))
    except publish_mod.PublishError as e:
        return _fail(str(e))
    return _ok(**res)


def handle_design_apply_plan(args: dict, *, executor=None, **_kw) -> str:
    plan_id = args.get("plan_id")
    try:
        if not isinstance(plan_id, str):
            raise kanban_apply.PlanError("plan_id is required")
        summary = kanban_apply.apply_plan(data_dir(), plan_id, executor)
    except kanban_apply.PlanError as e:
        return _fail(str(e))
    except OSError as e:
        return _fail(f"plan file I/O failed: {e.strerror or e.__class__.__name__}")
    return _ok(**summary)
