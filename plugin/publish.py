"""design_publish: POST a Markdown design to the app's /api/publish (SPEC section 6)."""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,80}$")
BOARD_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
MAX_MARKDOWN_BYTES = 512 * 1024
MAX_TITLE = 200
DEFAULT_APP_URL = "http://127.0.0.1:3100"  # F6: loopback; ports 3100-3199 are reserved for this app
TIMEOUT_S = 30


class PublishError(Exception):
    pass


def app_url(env: Mapping[str, str] | None = None) -> str:
    env = os.environ if env is None else env
    raw = (env.get("DESIGN_APP_URL") or "").strip() or DEFAULT_APP_URL
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
        raise PublishError("DESIGN_APP_URL must be a plain http(s) URL")
    return raw.rstrip("/")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never replay the body elsewhere
        return None


def default_opener() -> Callable[..., Any]:
    # No env proxies: the app is normally on loopback.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect()).open


def build_payload(slug: Any, markdown: Any, title: Any = None, board: Any = None) -> dict:
    if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
        raise PublishError("slug must match ^[a-z0-9][a-z0-9-]{0,80}$")
    if not isinstance(markdown, str) or not markdown.strip():
        raise PublishError("markdown is required")
    if len(markdown.encode("utf-8")) > MAX_MARKDOWN_BYTES:
        raise PublishError("markdown exceeds 512 KB")
    payload: dict = {"slug": slug, "markdown": markdown}
    if title is not None and title != "":
        if not isinstance(title, str) or len(title) > MAX_TITLE:
            raise PublishError("title must be a string of at most 200 characters")
        payload["title"] = title
    if board is not None and board != "":
        if not isinstance(board, str) or not BOARD_RE.fullmatch(board):
            raise PublishError("board must match ^[a-z0-9][a-z0-9_-]{0,63}$")
        payload["board"] = board
    return payload


def publish(slug, markdown, title=None, board=None, *, env: Mapping[str, str] | None = None, opener: Callable | None = None) -> dict:
    """Returns the app's `{slug, url, issues}`. Raises PublishError with a short message."""
    payload = build_payload(slug, markdown, title, board)
    url = app_url(env) + "/api/publish"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"content-type": "application/json", "accept": "application/json"},
    )
    open_ = opener or default_opener()
    try:
        with open_(req, timeout=TIMEOUT_S) as resp:
            status = getattr(resp, "status", 200)
            raw = resp.read(1024 * 1024)
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = json.loads(e.read(65536)).get("error", "")
        except (ValueError, AttributeError, OSError):
            pass
        message = f"app answered HTTP {e.code}" + (f": {detail}" if detail else "")
        retry_after = (e.headers.get("retry-after") or "").strip() if getattr(e, "headers", None) else ""
        if e.code == 503 and retry_after.isdigit():
            # Budget overrun or busy: the document may be fine, the host is loaded. Say so, so the agent retries.
            message += f" (temporary; retry in {retry_after} s)"
        raise PublishError(message) from None
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        raise PublishError(f"cannot reach the design app at {app_url(env)}: {getattr(e, 'reason', e)}") from None
    if status != 201:
        raise PublishError(f"unexpected HTTP {status} from the app")
    try:
        data = json.loads(raw)
        return {"slug": data["slug"], "url": data["url"], "issues": data["issues"]}
    except (ValueError, KeyError, TypeError):
        raise PublishError("the app returned an unreadable response") from None
