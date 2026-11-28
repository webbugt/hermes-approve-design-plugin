"""Receiving-side helpers for the app's `plan.confirmed` webhook (SPEC F7, section 9).

The app signs like the Hermes gateway "generic V2" scheme (see
app/src/lib/webhook.ts and the Hermes webhook docs):

    X-Webhook-Timestamp:    integer unix seconds
    X-Webhook-Signature-V2: hex HMAC-SHA256(secret, "<timestamp>.<raw body>")

The Hermes gateway webhook adapter already performs this check for a route
configured with the same secret. `verify_signature` repeats it (constant-time,
+-300 s window) for any other receiver and is what the tests pin down.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from typing import Mapping

TOLERANCE_S = 300
PLAN_ID_RE = re.compile(r"^plan-[0-9a-z]{8,12}-[0-9a-f]{16}$")
EVENT = "plan.confirmed"


def sign(secret: str, timestamp: str, body: bytes | str) -> str:
    raw = body.encode("utf-8") if isinstance(body, str) else body
    return hmac.new(secret.encode("utf-8"), timestamp.encode("ascii") + b"." + raw, hashlib.sha256).hexdigest()


def _header(headers: Mapping[str, str], name: str) -> str | None:
    for k, v in headers.items():
        if k.lower() == name:
            return v
    return None


def verify_signature(
    secret: str | None,
    headers: Mapping[str, str],
    body: bytes | str,
    now: float | None = None,
    tolerance: int = TOLERANCE_S,
) -> bool:
    """True only for a correctly signed, fresh request. No secret means nothing verifies."""
    if not secret or not secret.strip():
        return False
    ts = _header(headers, "x-webhook-timestamp")
    sig = _header(headers, "x-webhook-signature-v2")
    if not ts or not sig or not re.fullmatch(r"\d{1,12}", ts):
        return False
    current = time.time() if now is None else now
    if abs(current - int(ts)) > tolerance:
        return False
    return hmac.compare_digest(sign(secret, ts, body), sig.strip().lower())


def plan_id_from_payload(body: bytes | str) -> str | None:
    """planId of a `plan.confirmed` payload, or None when it is not one (or the id is malformed)."""
    try:
        data = json.loads(body)
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict) or data.get("event") != EVENT:
        return None
    pid = data.get("planId")
    return pid if isinstance(pid, str) and PLAN_ID_RE.fullmatch(pid) else None
