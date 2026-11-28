"""Apply runner with a fake executor: argv per category, idempotency key, skip on re-run, write-back."""

from __future__ import annotations

import json
import threading

import pytest
from conftest import PLAN_ID, FakeExecutor, item, make_plan, write_plan_file

from plugin import kanban_apply as ka

BOARD = "hermes-approve-design-plugin"
NOW = lambda: "2026-11-28T09:00:00+00:00"  # noqa: E731


def read_plan(data_dir):
    return json.loads((data_dir / "plans" / f"{PLAN_ID}.json").read_text(encoding="utf-8"))


def run(data_dir, ex):
    return ka.apply_plan(data_dir, PLAN_ID, ex, now=NOW)


def test_argv_per_category(data_dir, all_categories_plan):
    write_plan_file(data_dir, all_categories_plan)
    ex = FakeExecutor()
    summary = run(data_dir, ex)

    by_issue = {}
    # Map calls back to issues through their positional text / title.
    for argv in ex.calls:
        assert argv[:4] == ["hermes", "kanban", "--board", BOARD]
    creates = [c for c in ex.calls if c[4] == "create"]
    assert [c[-1] for c in creates] == ["[Phase 2] Title of a-phase-new", "Title of b-urgent-new", "Title of c-low-new"]
    # priority per category: phase normal(0), urgent high(10), not-urgent low(-10)
    assert [next(a for a in c if a.startswith("--priority=")) for c in creates] == ["--priority=0", "--priority=10", "--priority=-10"]
    # idempotency key per issue
    assert [c[c.index("--idempotency-key") + 1] for c in creates] == [
        "design-demo-a-phase-new",
        "design-demo-b-urgent-new",
        "design-demo-c-low-new",
    ]
    assert all("--assignee" not in c for c in creates)

    comments = {c[5]: c[6] for c in ex.calls if c[4] == "comment"}
    assert set(comments) == {"t_aaaa1111", "t_bbbb2222", "t_cccc3333", "t_dddd4444"}
    assert comments["t_dddd4444"] == "ignored in design review demo"
    edits = {c[5]: c[6] for c in ex.calls if c[4] == "edit"}
    assert edits == {"t_aaaa1111": "--priority=0", "t_bbbb2222": "--priority=10", "t_cccc3333": "--priority=-10"}
    # ignored: comment only, and never an edit; ignored without card: no call at all
    assert "t_dddd4444" not in edits
    assert len(ex.calls) == 3 + 4 + 3  # creates + comments + edits

    assert summary["status"] == "applied"
    assert (summary["applied"], summary["skipped"], summary["failed"]) == (7, 1, 0)
    assert summary["remaining"] == 1
    del by_issue


def test_create_body_file_is_passed_and_removed(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent", note="because")]))
    ex = FakeExecutor()
    run(data_dir, ex)
    body = ex.bodies[0]
    assert "Body of a." in body and "Reviewer note: because" in body
    path = ex.calls[0][ex.calls[0].index("--body-file") + 1]
    import os

    assert not os.path.exists(path)  # temp file cleaned up


def test_results_are_written_back_to_the_plan_file(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent"), item("b", "urgent", card="t_x1"), item("c", "ignored")]))
    run(data_dir, FakeExecutor())
    plan = read_plan(data_dir)
    assert plan["status"] == "applied" and plan["appliedAt"] == NOW()
    a, b, c = plan["items"]
    assert a["apply"]["status"] == "applied" and a["apply"]["cardId"] == "t_new0001"
    assert b["apply"]["status"] == "applied" and b["apply"]["cardId"] == "t_x1"
    assert b["apply"]["steps"]["comment"]["ok"] and b["apply"]["steps"]["priority"]["ok"]
    assert c["apply"]["status"] == "skipped"
    assert plan["remaining"] == []  # untouched fields survive the rewrite
    assert plan["items"][0]["text"] == "Body of a."


def test_rerun_skips_applied_items(data_dir, all_categories_plan):
    write_plan_file(data_dir, all_categories_plan)
    run(data_dir, FakeExecutor())
    ex2 = FakeExecutor()
    summary = run(data_dir, ex2)
    assert ex2.calls == []  # nothing runs twice
    assert summary["already_done"] == 8 and summary["applied"] == 0 and summary["status"] == "applied"


def test_failed_item_is_retried_and_finished_steps_are_not_repeated(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent"), item("b", "urgent", card="t_x1")]))
    flaky = {"on": True}

    def fail_when(argv):
        if flaky["on"] and argv[4] == "edit":
            return "database is locked"
        return None

    ex = FakeExecutor(fail_when)
    first = run(data_dir, ex)
    assert first["status"] == "failed" and first["failed"] == 1 and first["applied"] == 1
    assert "priority: database is locked" in first["failures"][0]["error"]
    plan = read_plan(data_dir)
    assert plan["status"] == "failed"
    assert plan["items"][1]["apply"]["steps"]["comment"]["ok"] is True
    assert plan["items"][1]["apply"]["steps"]["priority"]["ok"] is False

    flaky["on"] = False
    ex2 = FakeExecutor()
    second = run(data_dir, ex2)
    # item a is not re-created, item b's comment is not re-posted; only the failed edit runs again
    assert ex2.subcommands() == ["edit"]
    assert second["status"] == "applied"
    assert read_plan(data_dir)["status"] == "applied"


def test_failed_create_is_recorded_and_retried(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent")]))
    ex = FakeExecutor(lambda argv: "boom" if argv[4] == "create" else None)
    assert run(data_dir, ex)["status"] == "failed"
    ex2 = FakeExecutor()
    assert run(data_dir, ex2)["status"] == "applied"
    assert ex2.subcommands() == ["create"]  # same idempotency key lets kanban dedupe a half-done create
    assert ex2.calls[0][ex2.calls[0].index("--idempotency-key") + 1] == "design-demo-a"


def test_unreadable_create_output_is_a_failure_not_a_fake_id(data_dir):
    from plugin.kanban_apply import ExecResult

    write_plan_file(data_dir, make_plan([item("a", "urgent")]))
    summary = ka.apply_plan(data_dir, PLAN_ID, lambda argv: ExecResult(0, "created something", ""), now=NOW)
    assert summary["status"] == "failed"
    assert "card id" in summary["failures"][0]["error"]
    assert "cardId" not in read_plan(data_dir)["items"][0]["apply"]


def test_executor_gets_lists_only(data_dir, all_categories_plan):
    write_plan_file(data_dir, all_categories_plan)
    ex = FakeExecutor()  # asserts list[str] on every call
    run(data_dir, ex)
    assert ex.calls


def test_plan_with_no_items_is_applied_without_calls(data_dir):
    write_plan_file(data_dir, make_plan([], remaining=["x"]))
    ex = FakeExecutor()
    assert run(data_dir, ex)["status"] == "applied" and ex.calls == []


# --- safety ------------------------------------------------------------------------------------
@pytest.mark.parametrize("bad", ["../etc/passwd", "plan-1", "plan-0abc1234-0123456789abcdeg", "", "plan-0abc1234-0123456789abcdef.json"])
def test_bad_plan_id_is_rejected_before_any_file_access(data_dir, bad):
    ex = FakeExecutor()
    with pytest.raises(ka.PlanError):
        ka.apply_plan(data_dir, bad, ex)
    assert ex.calls == []


def test_missing_plan(data_dir):
    with pytest.raises(ka.PlanError, match="not found"):
        ka.apply_plan(data_dir, PLAN_ID, FakeExecutor())


def test_corrupt_plan_runs_nothing(data_dir):
    (data_dir / "plans" / f"{PLAN_ID}.json").write_text("{not json", encoding="utf-8")
    ex = FakeExecutor()
    with pytest.raises(ka.PlanError):
        ka.apply_plan(data_dir, PLAN_ID, ex)
    assert ex.calls == []


def test_tampered_plan_runs_nothing(data_dir):
    plan = make_plan([item("a", "urgent"), item("b", "urgent", card="t_x1")])
    plan["items"][1]["card"] = "t_x1; rm -rf /"
    write_plan_file(data_dir, plan)
    ex = FakeExecutor()
    with pytest.raises(ka.PlanError):
        ka.apply_plan(data_dir, PLAN_ID, ex)
    assert ex.calls == []  # validated up front: item a is not applied either


def test_plan_id_in_file_must_match_file_name(data_dir):
    other = make_plan([item("a", "urgent")], plan_id="plan-0abc1234-ffffffffffffffff")
    (data_dir / "plans" / f"{PLAN_ID}.json").write_text(json.dumps(other), encoding="utf-8")
    with pytest.raises(ka.PlanError):
        ka.apply_plan(data_dir, PLAN_ID, FakeExecutor())


def test_concurrent_apply_of_the_same_plan_is_refused(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent")]))
    entered, release = threading.Event(), threading.Event()
    results = {}

    def slow(argv):
        entered.set()
        release.wait(5)
        return ka.ExecResult(0, json.dumps({"id": "t_slow1"}), "")

    t = threading.Thread(target=lambda: results.setdefault("first", ka.apply_plan(data_dir, PLAN_ID, slow, now=NOW)))
    t.start()
    assert entered.wait(5)
    with pytest.raises(ka.PlanError, match="another apply"):
        ka.apply_plan(data_dir, PLAN_ID, FakeExecutor())
    release.set()
    t.join(5)
    assert results["first"]["status"] == "applied"


def test_lock_file_is_a_dotfile_the_app_does_not_list(data_dir):
    write_plan_file(data_dir, make_plan([item("a", "urgent")]))
    run(data_dir, FakeExecutor())
    names = sorted(p.name for p in (data_dir / "plans").iterdir())
    assert [n for n in names if not n.startswith(".")] == [f"{PLAN_ID}.json"]
    assert not any(n.endswith(".tmp") for n in names)


def test_plan_with_a_2000_char_heading_applies_with_a_capped_title(data_dir):
    """R4 M1: one over-long cardTitle must not block the whole plan."""
    long_item = item("very-long-heading", "urgent")
    long_item["issueTitle"] = long_item["cardTitle"] = "H" * 2000
    write_plan_file(data_dir, make_plan([long_item, item("normal-issue", "urgent")]))
    ex = FakeExecutor()
    res = run(data_dir, ex)
    assert res["status"] == "applied", res
    assert ex.subcommands() == ["create", "create"]
    title = ex.calls[0][-1]
    assert len(title) == ka.MAX_TITLE and title.endswith("\u2026") and title.startswith("H" * 10)
    assert ex.calls[1][-1] == "Title of normal-issue"


def test_long_title_still_rejects_control_characters_and_empty(data_dir):
    for bad in ("H" * 2000 + "\x07", "line\nbreak", "   "):
        bad_item = item("bad", "urgent")
        bad_item["cardTitle"] = bad
        write_plan_file(data_dir, make_plan([bad_item]))
        ex = FakeExecutor()
        with pytest.raises(ka.PlanError, match="cardTitle"):
            run(data_dir, ex)
        assert ex.calls == []
