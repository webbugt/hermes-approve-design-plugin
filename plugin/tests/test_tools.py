"""Plugin registration, design_publish (fake HTTP opener) and design_apply_plan handlers."""

from __future__ import annotations

import io
import json
from http.client import HTTPMessage
import urllib.error

import pytest
from conftest import PLAN_ID, FakeExecutor, item, make_plan, write_plan_file

import plugin
from plugin import publish as pub
from plugin import tools


class Ctx:
    def __init__(self):
        self.tools = {}

    def register_tool(self, name, toolset, schema, handler, **kw):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, **kw}


def test_register_adds_both_tools_with_valid_schemas():
    ctx = Ctx()
    plugin.register(ctx)
    assert set(ctx.tools) == {"design_publish", "design_apply_plan"}
    for name, t in ctx.tools.items():
        assert t["toolset"] == "design_approve"
        assert t["schema"]["name"] == name
        params = t["schema"]["parameters"]
        assert params["type"] == "object" and set(params["required"]) <= set(params["properties"])
        assert callable(t["handler"])
    assert ctx.tools["design_publish"]["schema"]["parameters"]["required"] == ["slug", "markdown"]
    assert set(ctx.tools["design_publish"]["schema"]["parameters"]["properties"]) == {"slug", "markdown", "title", "board"}
    assert ctx.tools["design_apply_plan"]["schema"]["parameters"]["required"] == ["plan_id"]


def test_manifest_lists_the_tools():
    text = (tools.Path(__file__).resolve().parents[1] / "plugin.yaml").read_text(encoding="utf-8")
    assert "name: design_approve" in text and "- design_publish" in text and "- design_apply_plan" in text


class FakeResp:
    def __init__(self, status, body):
        self.status, self._body = status, body

    def read(self, n=-1):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_publish_posts_json_to_the_app(monkeypatch):
    seen = {}

    def opener(req, timeout=None):
        seen["url"], seen["method"], seen["headers"] = req.full_url, req.get_method(), dict(req.header_items())
        seen["body"] = json.loads(req.data)
        return FakeResp(201, b'{"slug":"my-doc","url":"http://127.0.0.1:3100/docs/my-doc","issues":3}')

    out = pub.publish("my-doc", "# T\n## One\nx", title="T", board="b1", env={"DESIGN_APP_URL": "http://127.0.0.1:3105/"}, opener=opener)
    assert out == {"slug": "my-doc", "url": "http://127.0.0.1:3100/docs/my-doc", "issues": 3}
    assert seen["url"] == "http://127.0.0.1:3105/api/publish" and seen["method"] == "POST"
    assert seen["headers"]["Content-type"] == "application/json"
    assert seen["body"] == {"slug": "my-doc", "markdown": "# T\n## One\nx", "title": "T", "board": "b1"}


def test_publish_defaults_to_loopback_3100():
    assert pub.app_url({}) == "http://127.0.0.1:3100"


@pytest.mark.parametrize("url", ["ftp://x", "javascript:1", "http://u:p@h", "nonsense"])
def test_publish_rejects_odd_app_urls(url):
    with pytest.raises(pub.PublishError):
        pub.app_url({"DESIGN_APP_URL": url})


@pytest.mark.parametrize(
    "kwargs",
    [
        {"slug": "../x", "markdown": "m"},
        {"slug": "Up", "markdown": "m"},
        {"slug": "a" * 82, "markdown": "m"},
        {"slug": "ok", "markdown": ""},
        {"slug": "ok", "markdown": "x" * (512 * 1024 + 1)},
        {"slug": "ok", "markdown": "m", "board": "Bad Board"},
        {"slug": "ok", "markdown": "m", "title": "t" * 201},
    ],
)
def test_publish_validates_before_any_request(kwargs):
    def opener(*a, **k):
        raise AssertionError("must not be called")

    with pytest.raises(pub.PublishError):
        pub.publish(opener=opener, **kwargs)


def test_publish_surfaces_app_errors_and_unreachable():
    def http_400(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 400, "bad", {}, io.BytesIO(b'{"error":"no issues found"}'))

    with pytest.raises(pub.PublishError, match="HTTP 400: no issues found"):
        pub.publish("ok", "m", opener=http_400)

    def down(req, timeout=None):
        raise urllib.error.URLError("connection refused")

    with pytest.raises(pub.PublishError, match="cannot reach the design app"):
        pub.publish("ok", "m", opener=down)


def test_tool_handlers_return_json_strings(monkeypatch, tmp_path):
    monkeypatch.setattr(pub, "default_opener", lambda: (lambda req, timeout=None: FakeResp(201, b'{"slug":"s","url":"u","issues":1}')))
    ok = json.loads(tools.handle_design_publish({"slug": "s", "markdown": "m"}))
    assert ok == {"ok": True, "slug": "s", "url": "u", "issues": 1}
    bad = json.loads(tools.handle_design_publish({"slug": "NO", "markdown": "m"}))
    assert bad["ok"] is False and "slug" in bad["error"]

    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    (tmp_path / "plans").mkdir()
    write_plan_file(tmp_path, make_plan([item("a", "urgent")]))
    ex = FakeExecutor()
    res = json.loads(tools.handle_design_apply_plan({"plan_id": PLAN_ID}, executor=ex))
    assert res["ok"] is True and res["status"] == "applied" and res["cards"] == {"a": "t_new0001"}
    again = json.loads(tools.handle_design_apply_plan({"plan_id": PLAN_ID}, executor=FakeExecutor()))
    assert again["already_done"] == 1 and again["applied"] == 0


def test_apply_handler_reports_errors_instead_of_raising(monkeypatch, tmp_path):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    assert json.loads(tools.handle_design_apply_plan({"plan_id": "../x"}))["ok"] is False
    assert json.loads(tools.handle_design_apply_plan({}))["ok"] is False
    assert "not found" in json.loads(tools.handle_design_apply_plan({"plan_id": PLAN_ID}))["error"]


def test_data_dir_defaults_to_the_app_data_folder(monkeypatch):
    monkeypatch.delenv("DATA_DIR", raising=False)
    assert tools.data_dir().parts[-2:] == ("app", "data")


def _headers(**kv):
    # Real HTTPError.headers is an http.client.HTTPMessage (case-insensitive), not a dict.
    msg = HTTPMessage()
    for k, v in kv.items():
        msg[k.replace("_", "-")] = v
    return msg


def test_publish_marks_503_as_temporary_with_retry_after():
    # App-side budget overrun / busy: HTTP 503 + Retry-After. The document is not at fault.
    def http_503(req, timeout=None):
        hdrs = _headers(Retry_After="5")
        raise urllib.error.HTTPError(req.full_url, 503, "busy", hdrs, io.BytesIO(b'{"error":"document is too complex: budget"}'))

    with pytest.raises(pub.PublishError, match=r"HTTP 503: document is too complex: budget \(temporary; retry in 5 s\)"):
        pub.publish("ok", "## a\nx\n", opener=http_503)

    def http_400(req, timeout=None):  # a 400 is never described as temporary
        raise urllib.error.HTTPError(req.full_url, 400, "bad", _headers(Retry_After="5"), io.BytesIO(b'{"error":"no issues found"}'))

    with pytest.raises(pub.PublishError) as exc:
        pub.publish("ok", "m", opener=http_400)
    assert "temporary" not in str(exc.value)
