"""SPEC section 7: turn a confirmed plan into `hermes kanban` calls.

Everything that touches the board goes through an injected *executor*
(``Callable[[list[str]], ExecResult]``), so tests never run real kanban
writes. Commands are argv lists and are never joined into a shell string.

Plan items come from the app's plan builder (app/src/lib/plan.ts):
``action`` is one of ``create`` / ``update`` / ``comment`` / ``skip`` and the
card title, priority label and idempotency key are already computed there.
This module re-validates every value that ends up in an argv, because the
plan file is just a file on disk.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

try:  # POSIX only; apply is refused on platforms without flock
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

PLAN_ID_RE = re.compile(r"^plan-[0-9a-z]{8,12}-[0-9a-f]{16}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,80}$")
BOARD_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
CARD_RE = re.compile(r"^t_[A-Za-z0-9]+$")
ISSUE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,100}$")
KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,220}$")

CATEGORIES = ("phase", "urgent", "not-urgent", "ignored")
ACTIONS = ("create", "update", "comment", "skip")
PRIORITY_LABELS = ("high", "normal", "low")

# `hermes kanban --priority` is an integer (higher is picked first). SPEC F3
# names three levels; this is the mapping.
PRIORITY_VALUES = {"high": 10, "normal": 0, "low": -10}

MAX_TITLE = 300
MAX_COMMENT = 4000
EXEC_TIMEOUT_S = 60


class PlanError(ValueError):
    """The plan (or an argument) is not safe or not well formed; nothing was run."""


@dataclass(frozen=True)
class ExecResult:
    returncode: int
    stdout: str = ""
    stderr: str = ""


Executor = Callable[[list], ExecResult]


# --------------------------------------------------------------------------- #
# argv builders
# --------------------------------------------------------------------------- #
def hermes_bin() -> str:
    return os.environ.get("HERMES_BIN", "").strip() or "hermes"


def _need(pattern: re.Pattern, value: Any, what: str) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise PlanError(f"invalid {what}")
    return value


def _one_line(value: Any, what: str, limit: int) -> str:
    if not isinstance(value, str):
        raise PlanError(f"invalid {what}")
    text = value.strip()
    if not text or len(text) > limit or re.search(r"[\x00-\x1f\x7f]", text):
        raise PlanError(f"invalid {what}")
    return text


def card_title(value: Any, what: str = "cardTitle") -> str:
    """A card title that fits MAX_TITLE. An over-long title is cut with an
    ellipsis instead of rejected, so one long heading cannot block the whole
    plan (also covers plans stored before the app capped titles). The empty
    and control-character checks still apply."""
    # Validate the WHOLE title first: cutting must not hide a control character.
    text = _one_line(value, what, max(MAX_TITLE, len(value) if isinstance(value, str) else 0))
    if len(text) > MAX_TITLE:
        text = text[: MAX_TITLE - 1].rstrip() + "\u2026"
    return text


def priority_arg(label: Any) -> str:
    """`--priority=<int>` as ONE argv element (also safe for negative numbers)."""
    if label not in PRIORITY_VALUES:
        raise PlanError("invalid priority")
    return f"--priority={PRIORITY_VALUES[label]}"


def _base(board: str, *rest: str) -> list:
    # --board is a flag of `kanban` itself, so it goes before the subcommand.
    return [hermes_bin(), "kanban", "--board", _need(BOARD_RE, board, "board"), *rest]


def build_create_argv(board: str, title: str, priority: str, idempotency_key: str, body_file: str) -> list:
    """`kanban create`, unassigned (no --assignee), body from a file.

    The title comes last, after `--`, so a title that starts with a dash cannot
    be read as a flag.
    """
    return _base(
        board,
        "create",
        "--body-file",
        _need(re.compile(r"^[^\x00]+$"), body_file, "body file"),
        priority_arg(priority),
        "--idempotency-key",
        _need(KEY_RE, idempotency_key, "idempotency key"),
        "--json",
        "--",
        _one_line(title, "title", MAX_TITLE),
    )


def build_comment_argv(board: str, card: str, text: str) -> list:
    body = text.strip() if isinstance(text, str) else ""
    if not body or len(body) > MAX_COMMENT or "\x00" in body:
        raise PlanError("invalid comment text")
    # `text` is a positional; the card id is validated and the text starts with
    # a fixed word (see comment_text), so neither can be parsed as an option.
    return _base(board, "comment", _need(CARD_RE, card, "card id"), body)


def build_edit_priority_argv(board: str, card: str, priority: str) -> list:
    return _base(board, "edit", _need(CARD_RE, card, "card id"), priority_arg(priority))


def comment_text(slug: str, item: dict) -> str:
    """Comment posted on an existing card (update / comment actions)."""
    if item.get("action") == "comment":
        return f"ignored in design review {slug}"
    lines = [f"Design review {slug}: decided as {item['category']}"]
    if item.get("category") == "phase" and item.get("phase"):
        lines[0] += f" (phase: {item['phase']})"
    lines[0] += f" - issue \"{item.get('issueTitle', item.get('issueId'))}\""
    if item.get("note"):
        lines.append(f"Note: {item['note']}")
    return "\n".join(lines)[:MAX_COMMENT]


def card_body(slug: str, item: dict) -> str:
    """Markdown body for a newly created card (written to a --body-file)."""
    parts = [f"From design review `{slug}`, issue `{item['issueId']}`.", ""]
    parts.append(f"Category: {item['category']}" + (f" (phase: {item['phase']})" if item.get("phase") else ""))
    if item.get("note"):
        parts += ["", f"Reviewer note: {item['note']}"]
    if item.get("text"):
        parts += ["", str(item["text"])]
    shots = item.get("screenshots") or []
    if shots:
        parts += ["", "Screenshots:"]
        parts += [f"- {s.get('alt') or 'screenshot'}: {s.get('url')}" for s in shots if isinstance(s, dict)]
    return "\n".join(parts).rstrip() + "\n"


# --------------------------------------------------------------------------- #
# plan validation
# --------------------------------------------------------------------------- #
def validate_item(slug: str, item: Any) -> dict:
    if not isinstance(item, dict):
        raise PlanError("plan item is not an object")
    issue_id = _need(ISSUE_ID_RE, item.get("issueId"), "issueId")
    category = item.get("category")
    action = item.get("action")
    if category not in CATEGORIES:
        raise PlanError(f"{issue_id}: invalid category")
    if action not in ACTIONS:
        raise PlanError(f"{issue_id}: invalid action")
    card = item.get("card")
    if card is not None:
        _need(CARD_RE, card, f"{issue_id}: card id")
    # The action must follow SPEC section 7 from category + card, whatever the file says.
    expected = ("comment" if card else "skip") if category == "ignored" else ("update" if card else "create")
    if action != expected:
        raise PlanError(f"{issue_id}: action {action!r} does not match category/card (expected {expected!r})")
    if action in ("create", "update"):
        label = item.get("priority")
        if label not in PRIORITY_LABELS:
            raise PlanError(f"{issue_id}: invalid priority")
    if action == "create":
        card_title(item.get("cardTitle"), f"{issue_id}: cardTitle")
        key = _need(KEY_RE, item.get("idempotencyKey"), f"{issue_id}: idempotency key")
        if key != f"design-{slug}-{issue_id}":
            raise PlanError(f"{issue_id}: idempotency key does not match design-<slug>-<issueId>")
    return item


def validate_plan(plan: Any, expected_id: str | None = None) -> dict:
    if not isinstance(plan, dict):
        raise PlanError("plan is not an object")
    plan_id = _need(PLAN_ID_RE, plan.get("planId"), "planId")
    if expected_id is not None and plan_id != expected_id:
        raise PlanError("planId does not match the file name")
    slug = _need(SLUG_RE, plan.get("slug"), "slug")
    _need(BOARD_RE, plan.get("board"), "board")
    if plan.get("status") not in ("pending_apply", "applied", "failed"):
        raise PlanError("invalid plan status")
    if not isinstance(plan.get("items"), list) or not isinstance(plan.get("remaining"), list):
        raise PlanError("plan items/remaining must be lists")
    seen = set()
    for it in plan["items"]:
        validate_item(slug, it)
        if it["issueId"] in seen:
            raise PlanError(f"duplicate issueId {it['issueId']}")
        seen.add(it["issueId"])
    return plan


# --------------------------------------------------------------------------- #
# executor
# --------------------------------------------------------------------------- #
def subprocess_executor(argv: list) -> ExecResult:
    """Real executor: argv list, no shell, bounded runtime."""
    try:
        cp = subprocess.run(
            argv, shell=False, capture_output=True, text=True, timeout=EXEC_TIMEOUT_S, stdin=subprocess.DEVNULL
        )
    except FileNotFoundError:
        return ExecResult(127, "", f"command not found: {argv[0]}")
    except subprocess.TimeoutExpired:
        return ExecResult(124, "", f"timeout after {EXEC_TIMEOUT_S}s")
    return ExecResult(cp.returncode, cp.stdout or "", cp.stderr or "")


_TASK_ID_RE = re.compile(r"\bt_[A-Za-z0-9]+\b")


def parse_created_id(stdout: str) -> str | None:
    """Task id from `kanban create --json` (falls back to `Created t_xxx`)."""
    try:
        data = json.loads(stdout)
        if isinstance(data, dict) and isinstance(data.get("id"), str) and CARD_RE.fullmatch(data["id"]):
            return data["id"]
    except (ValueError, TypeError):
        pass
    m = re.search(r"Created\s+(t_[A-Za-z0-9]+)", stdout or "")
    return m.group(1) if m else None


# --------------------------------------------------------------------------- #
# plan file I/O
# --------------------------------------------------------------------------- #
def plan_file(data_dir: Path, plan_id: str) -> Path:
    _need(PLAN_ID_RE, plan_id, "plan id")
    return Path(data_dir) / "plans" / f"{plan_id}.json"


def load_plan(data_dir: Path, plan_id: str) -> dict:
    path = plan_file(data_dir, plan_id)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise PlanError("plan not found") from None
    try:
        plan = json.loads(raw)
    except ValueError:
        raise PlanError("plan file is not valid JSON") from None
    return validate_plan(plan, plan_id)


def write_plan(data_dir: Path, plan: dict) -> None:
    """Atomic write (tmp + rename), same convention as the app."""
    path = plan_file(data_dir, plan["planId"])
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(plan, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


@contextlib.contextmanager
def plan_lock(data_dir: Path, plan_id: str) -> Iterator[None]:
    """One apply per plan at a time (webhook and a manual tool call can race)."""
    if fcntl is None:  # pragma: no cover
        raise PlanError("apply needs a POSIX host (flock)")
    path = plan_file(data_dir, plan_id)
    if not path.is_file():
        raise PlanError("plan not found")
    lock_path = path.with_name(f".{plan_id}.lock")  # dot-file: the app only lists <id>.json
    with open(lock_path, "a") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise PlanError("another apply of this plan is running") from None
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


# --------------------------------------------------------------------------- #
# apply runner
# --------------------------------------------------------------------------- #
def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _err_text(res: ExecResult) -> str:
    text = (res.stderr or res.stdout or "").strip().splitlines()
    return (text[-1] if text else f"exit {res.returncode}")[:300]


def _apply_item(plan: dict, item: dict, executor: Executor, now: Callable[[], str]) -> None:
    """Run the steps of one item. Steps already done (recorded in item['apply']) are skipped."""
    board, slug = plan["board"], plan["slug"]
    state = item.setdefault("apply", {})
    steps: dict = state.setdefault("steps", {})
    state.pop("error", None)
    action = item["action"]

    def run(name: str, argv: list) -> ExecResult | None:
        if steps.get(name, {}).get("ok"):
            return None
        res = executor(argv)
        if res.returncode == 0:
            steps[name] = {"ok": True, "at": now()}
        else:
            steps[name] = {"ok": False, "at": now(), "error": _err_text(res)}
        return res

    def failed(name: str) -> bool:
        if not steps.get(name, {}).get("ok"):
            state["status"] = "failed"
            state["error"] = f"{name}: {steps[name].get('error', 'failed')}"
            state["at"] = now()
            return True
        return False

    if action == "skip":
        state.update(status="skipped", at=now())
        return

    if action == "create":
        if not steps.get("create", {}).get("ok"):
            with tempfile.TemporaryDirectory(prefix="hadp-body-") as tmp:
                body_path = Path(tmp) / "body.md"
                body_path.write_text(card_body(slug, item), encoding="utf-8")
                argv = build_create_argv(board, card_title(item["cardTitle"]), item["priority"], item["idempotencyKey"], str(body_path))
                res = run("create", argv)
            card_id = parse_created_id(res.stdout) if res is not None and res.returncode == 0 else None
            if res is not None and res.returncode == 0 and card_id is None:
                steps["create"] = {"ok": False, "at": now(), "error": "could not read the new card id from kanban output"}
            elif card_id:
                state["cardId"] = card_id
        if failed("create"):
            return
        state.update(status="applied", at=now())
        return

    card = item["card"]
    state["cardId"] = card
    run("comment", build_comment_argv(board, card, comment_text(slug, item)))
    if failed("comment"):
        return
    if action == "update":
        run("priority", build_edit_priority_argv(board, card, item["priority"]))
        if failed("priority"):
            return
    state.update(status="applied", at=now())


def apply_plan(
    data_dir: Path | str,
    plan_id: str,
    executor: Executor | None = None,
    now: Callable[[], str] = _now,
) -> dict:
    """Apply a plan (idempotent per plan id) and write results back to the plan file.

    - items already `applied`/`skipped` are not run again; failed items resume
      at the first step that did not succeed;
    - the plan file is rewritten after every item, so a crash loses nothing;
    - plan.status becomes `applied` when every item is done, else `failed`.
    """
    executor = executor or subprocess_executor
    data_dir = Path(data_dir)
    with plan_lock(data_dir, plan_id):
        plan = load_plan(data_dir, plan_id)
        counts = {"applied": 0, "skipped": 0, "failed": 0, "already_done": 0}
        for item in plan["items"]:
            prior = (item.get("apply") or {}).get("status")
            if prior in ("applied", "skipped"):
                counts["already_done"] += 1
                continue
            _apply_item(plan, item, executor, now)
            counts[item["apply"]["status"]] += 1
            write_plan(data_dir, plan)
        done = all((it.get("apply") or {}).get("status") in ("applied", "skipped") for it in plan["items"])
        plan["status"] = "applied" if done else "failed"
        plan["appliedAt" if done else "lastAttemptAt"] = now()
        write_plan(data_dir, plan)
    return {
        "planId": plan_id,
        "status": plan["status"],
        "board": plan["board"],
        "items": len(plan["items"]),
        "remaining": len(plan["remaining"]),
        **counts,
        "failures": [
            {"issueId": it["issueId"], "error": it["apply"].get("error")}
            for it in plan["items"]
            if it["apply"]["status"] == "failed"
        ],
        "cards": {it["issueId"]: it["apply"].get("cardId") for it in plan["items"] if it["apply"].get("cardId")},
    }
