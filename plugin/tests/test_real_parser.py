"""Parse our argv with Hermes' own `kanban` argparse tree (parse only, nothing is executed).

Skipped when a Hermes source checkout is not found (set HERMES_AGENT_SRC to point at one).
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys
from pathlib import Path

import pytest

from plugin import kanban_apply as ka

SRC = Path(os.environ.get("HERMES_AGENT_SRC") or Path.home() / ".hermes" / "hermes-agent")


@pytest.fixture(scope="module")
def parser():
    if not (SRC / "hermes_cli" / "kanban_parser.py").is_file():
        pytest.skip("no Hermes source checkout (HERMES_AGENT_SRC)")
    sys.path.insert(0, str(SRC))
    try:
        mod = importlib.import_module("hermes_cli.kanban_parser")
    except Exception as e:  # pragma: no cover - environment dependent
        pytest.skip(f"hermes_cli.kanban_parser not importable: {e}")
    finally:
        sys.path.remove(str(SRC))
    root = argparse.ArgumentParser(prog="hermes", exit_on_error=False)
    mod.build_parser(root.add_subparsers(dest="command"))
    return root


def parse(parser, argv):
    assert argv[0] == "hermes"
    return parser.parse_args(argv[1:])


def test_create_argv_parses_as_intended(parser):
    argv = ka.build_create_argv("my-board", "[Phase 2] Add login", "low", "design-demo-add-login", "/tmp/b.md")
    ns = parse(parser, argv)
    assert (ns.command, ns.kanban_action, ns.board) == ("kanban", "create", "my-board")
    assert ns.title == "[Phase 2] Add login"
    assert ns.priority == -10
    assert ns.idempotency_key == "design-demo-add-login"
    assert ns.body_file == "/tmp/b.md" and ns.json is True
    assert ns.assignee is None


def test_dash_title_is_still_a_title(parser):
    ns = parse(parser, ka.build_create_argv("b", "--assignee root", "high", "design-demo-x", "/tmp/b.md"))
    assert ns.title == "--assignee root" and ns.assignee is None and ns.priority == 10


def test_comment_and_edit_parse(parser):
    ns = parse(parser, ka.build_comment_argv("b", "t_abc123", "ignored in design review demo"))
    assert (ns.kanban_action, ns.board, ns.task_id) == ("comment", "b", "t_abc123")
    assert " ".join(ns.text) == "ignored in design review demo"
    ns = parse(parser, ka.build_edit_priority_argv("b", "t_abc123", "low"))
    assert (ns.kanban_action, ns.task_id, ns.priority) == ("edit", "t_abc123", -10)
