"""SPEC section 7 / F3: argv per category. Pure builders, nothing is executed."""

from __future__ import annotations

import pytest
from conftest import item  # tests dir is on sys.path (rootdir/conftest mode)

from plugin import kanban_apply as ka

BOARD = "hermes-approve-design-plugin"
HEAD = ["hermes", "kanban", "--board", BOARD]


@pytest.fixture(autouse=True)
def _no_hermes_bin(monkeypatch):
    monkeypatch.delenv("HERMES_BIN", raising=False)


def test_create_argv_phase_has_idempotency_key_and_no_assignee():
    argv = ka.build_create_argv(BOARD, "[Phase 2] Add login", "normal", "design-demo-add-login", "/tmp/b.md")
    assert argv == [
        *HEAD,
        "create",
        "--body-file",
        "/tmp/b.md",
        "--priority=0",
        "--idempotency-key",
        "design-demo-add-login",
        "--json",
        "--",
        "[Phase 2] Add login",
    ]
    assert "--assignee" not in argv  # SPEC section 7: "--assignee <none>" = leave unassigned


@pytest.mark.parametrize("label,expected", [("high", "--priority=10"), ("normal", "--priority=0"), ("low", "--priority=-10")])
def test_priorities_are_single_argv_elements(label, expected):
    assert ka.priority_arg(label) == expected
    assert expected in ka.build_edit_priority_argv(BOARD, "t_abc123", label)
    assert expected in ka.build_create_argv(BOARD, "T", label, "design-demo-x", "/tmp/b.md")


def test_board_flag_precedes_the_subcommand():
    for argv in (
        ka.build_create_argv(BOARD, "T", "high", "design-demo-x", "/tmp/b.md"),
        ka.build_comment_argv(BOARD, "t_abc123", "hello"),
        ka.build_edit_priority_argv(BOARD, "t_abc123", "low"),
    ):
        assert argv[:4] == HEAD


def test_update_branch_comment_then_edit_priority_for_a_card():
    assert ka.build_comment_argv(BOARD, "t_abc123", "x") == [*HEAD, "comment", "t_abc123", "x"]
    assert ka.build_edit_priority_argv(BOARD, "t_abc123", "high") == [*HEAD, "edit", "t_abc123", "--priority=10"]


def test_title_starting_with_a_dash_cannot_become_a_flag():
    argv = ka.build_create_argv(BOARD, "--assignee root", "low", "design-demo-x", "/tmp/b.md")
    assert argv[-2:] == ["--", "--assignee root"]


def test_hermes_bin_override(monkeypatch):
    monkeypatch.setenv("HERMES_BIN", "/opt/hermes/bin/hermes")
    assert ka.build_comment_argv(BOARD, "t_abc123", "x")[0] == "/opt/hermes/bin/hermes"


@pytest.mark.parametrize("board", ["", "UPPER", "a b", "a;b", "-x", "a/../b", "x" * 65])
def test_bad_board_is_rejected(board):
    with pytest.raises(ka.PlanError):
        ka.build_comment_argv(board, "t_abc123", "x")


@pytest.mark.parametrize("card", ["", "abc", "t_", "t_a b", "t_a;rm", "-t_abc", "t_abc\n"])
def test_bad_card_id_is_rejected(card):
    with pytest.raises(ka.PlanError):
        ka.build_comment_argv(BOARD, card, "x")
    with pytest.raises(ka.PlanError):
        ka.build_edit_priority_argv(BOARD, card, "low")


def test_bad_priority_title_key_and_comment_are_rejected():
    with pytest.raises(ka.PlanError):
        ka.priority_arg("urgent")  # category name, not a priority label
    with pytest.raises(ka.PlanError):
        ka.build_create_argv(BOARD, "two\nlines", "low", "design-demo-x", "/tmp/b.md")
    with pytest.raises(ka.PlanError):
        ka.build_create_argv(BOARD, "T", "low", "bad key; rm", "/tmp/b.md")
    with pytest.raises(ka.PlanError):
        ka.build_comment_argv(BOARD, "t_abc123", "   ")


def test_shell_metacharacters_stay_inside_one_argv_element():
    nasty = "Fix $(reboot); `id` | cat > /etc/x && echo 'q'"
    argv = ka.build_create_argv(BOARD, nasty, "high", "design-demo-x", "/tmp/b.md")
    assert argv[-1] == nasty and isinstance(argv, list)
    c = ka.build_comment_argv(BOARD, "t_abc123", nasty)
    assert c[-1] == nasty and len(c) == 7


def test_comment_text_ignored_matches_spec():
    it = item("g", "ignored", card="t_dddd4444")
    assert ka.comment_text("demo", it) == "ignored in design review demo"


def test_comment_text_update_mentions_category_phase_and_note():
    it = item("d", "phase", card="t_aaaa1111", phase="Phase 2", note="soon")
    text = ka.comment_text("demo", it)
    assert text.startswith("Design review demo: decided as phase (phase: Phase 2)")
    assert "Note: soon" in text


def test_card_body_has_text_note_and_screenshots():
    body = ka.card_body("demo", item("a", "urgent", note="n1"))
    assert "design review `demo`" in body and "Body of a." in body
    assert "Reviewer note: n1" in body and "https://example.com/a.png" in body


# --- plan item validation (SPEC section 7 mapping is enforced, not trusted) -------------------
@pytest.mark.parametrize(
    "category,card,action",
    [
        ("phase", None, "create"),
        ("urgent", None, "create"),
        ("not-urgent", None, "create"),
        ("phase", "t_a1", "update"),
        ("urgent", "t_a1", "update"),
        ("not-urgent", "t_a1", "update"),
        ("ignored", "t_a1", "comment"),
        ("ignored", None, "skip"),
    ],
)
def test_validate_item_accepts_the_spec_mapping(category, card, action):
    it = item("x-1", category, card=card, phase="P" if category == "phase" else None)
    assert it["action"] == action
    assert ka.validate_item("demo", it) is it


def test_validate_item_rejects_action_that_contradicts_category_and_card():
    it = item("x-1", "urgent")  # create ...
    it["action"] = "update"  # ... but claims a card update without a card
    with pytest.raises(ka.PlanError):
        ka.validate_item("demo", it)


def test_validate_item_rejects_foreign_idempotency_key():
    it = item("x-1", "urgent")
    it["idempotencyKey"] = "design-other-x-1"
    with pytest.raises(ka.PlanError):
        ka.validate_item("demo", it)
