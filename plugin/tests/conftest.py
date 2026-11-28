"""Shared fixtures. No test here runs a real `hermes kanban` command."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

# `python -m pytest plugin` from the repo root already has it; this keeps a bare `pytest plugin` working.
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from plugin.kanban_apply import ExecResult  # noqa: E402

PLAN_ID = "plan-0abc1234-0123456789abcdef"


class FakeExecutor:
    """Records argv lists; answers `create` with a task id, everything else with success.

    `fail_when(argv) -> str | None` makes a call fail with that stderr text.
    """

    def __init__(self, fail_when=None):
        self.calls: list[list[str]] = []
        self.bodies: dict[int, str] = {}
        self.fail_when = fail_when
        self._n = 0

    def __call__(self, argv):
        assert isinstance(argv, list) and all(isinstance(a, str) for a in argv), "argv must be a list of str"
        self.calls.append(list(argv))
        if "--body-file" in argv:  # the temp file only exists during the call
            path = argv[argv.index("--body-file") + 1]
            self.bodies[len(self.calls) - 1] = Path(path).read_text(encoding="utf-8")
        if self.fail_when:
            err = self.fail_when(argv)
            if err:
                return ExecResult(1, "", err)
        if "create" in argv:
            self._n += 1
            return ExecResult(0, json.dumps({"id": f"t_new{self._n:04d}", "status": "todo"}), "")
        return ExecResult(0, "", "")

    def subcommands(self):
        return [c[4] for c in self.calls]  # [hermes, kanban, --board, b, <sub>, ...]


def item(issue_id, category, *, card=None, phase=None, note=None, slug="demo"):
    action = ("comment" if card else "skip") if category == "ignored" else ("update" if card else "create")
    priority = {"phase": "normal", "urgent": "high", "not-urgent": "low", "ignored": None}[category]
    title = f"Title of {issue_id}"
    it = {
        "issueId": issue_id,
        "issueTitle": title,
        "text": f"Body of {issue_id}.",
        "screenshots": [{"alt": "shot", "url": "https://example.com/a.png"}],
        "category": category,
        "decidedAt": "2026-11-28T08:00:00.000Z",
        "action": action,
        "cardTitle": f"[{phase}] {title}" if category == "phase" else title,
        "priority": priority,
        "idempotencyKey": f"design-{slug}-{issue_id}",
    }
    if phase:
        it["phase"] = phase
    if note:
        it["note"] = note
    if card:
        it["card"] = card
    return it


def make_plan(items, *, slug="demo", board="hermes-approve-design-plugin", plan_id=PLAN_ID, remaining=()):
    return {
        "planId": plan_id,
        "slug": slug,
        "board": board,
        "createdAt": "2026-11-28T08:00:00.000Z",
        "status": "pending_apply",
        "items": list(items),
        "remaining": list(remaining),
    }


@pytest.fixture
def data_dir(tmp_path):
    (tmp_path / "plans").mkdir()
    return tmp_path


def write_plan_file(data_dir, plan):
    path = data_dir / "plans" / f"{plan['planId']}.json"
    path.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    return path


@pytest.fixture
def all_categories_plan():
    return make_plan(
        [
            item("a-phase-new", "phase", phase="Phase 2"),
            item("b-urgent-new", "urgent", note="do it first"),
            item("c-low-new", "not-urgent"),
            item("d-phase-card", "phase", phase="Phase 2", card="t_aaaa1111"),
            item("e-urgent-card", "urgent", card="t_bbbb2222", note="blocker"),
            item("f-low-card", "not-urgent", card="t_cccc3333"),
            item("g-ignored-card", "ignored", card="t_dddd4444"),
            item("h-ignored-new", "ignored"),
        ],
        remaining=["i-undecided"],
    )
