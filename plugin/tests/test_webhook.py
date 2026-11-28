"""Webhook signature check (SPEC F7 / section 9)."""

from __future__ import annotations

import json

import pytest

from plugin import webhook as wh

SECRET = "s3cret-é"
BODY = '{"event":"plan.confirmed","planId":"plan-0abc1234-0123456789abcdef"}'
TS = "1795853000"
# Produced by app/src/lib/webhook.ts signWebhook(SECRET, TS, BODY) (node, real app code), not by this module:
TS_APP_SIGNATURE = "8dfabca575a5047da37c29db90a0d8b894f772ed3c4931338e561d3fed892a3c"


def headers(sig=TS_APP_SIGNATURE, ts=TS):
    return {"Content-Type": "application/json", "X-Webhook-Timestamp": ts, "X-Webhook-Signature-V2": sig}


def test_signature_matches_the_apps_typescript_signer():
    assert wh.sign(SECRET, TS, BODY) == TS_APP_SIGNATURE


def test_valid_signature_inside_the_window_is_accepted():
    assert wh.verify_signature(SECRET, headers(), BODY, now=1795853000)
    assert wh.verify_signature(SECRET, headers(), BODY.encode(), now=1795853000 + 300)
    assert wh.verify_signature(SECRET, headers(), BODY, now=1795853000 - 300)


def test_header_names_are_case_insensitive():
    h = {"x-webhook-timestamp": TS, "X-WEBHOOK-SIGNATURE-V2": TS_APP_SIGNATURE.upper()}
    assert wh.verify_signature(SECRET, h, BODY, now=1795853000)


def test_wrong_secret_is_rejected():
    assert not wh.verify_signature("other", headers(), BODY, now=1795853000)


def test_tampered_body_is_rejected():
    assert not wh.verify_signature(SECRET, headers(), BODY.replace("0123", "0124"), now=1795853000)


def test_tampered_timestamp_is_rejected_because_it_is_signed():
    assert not wh.verify_signature(SECRET, headers(ts="1795853001"), BODY, now=1795853000)


def test_stale_or_future_timestamp_is_rejected_replay_window():
    assert not wh.verify_signature(SECRET, headers(), BODY, now=1795853000 + 301)
    assert not wh.verify_signature(SECRET, headers(), BODY, now=1795853000 - 301)


@pytest.mark.parametrize("missing", ["X-Webhook-Timestamp", "X-Webhook-Signature-V2"])
def test_missing_header_is_rejected(missing):
    h = headers()
    del h[missing]
    assert not wh.verify_signature(SECRET, h, BODY, now=1795853000)


def test_body_only_v1_signature_is_not_accepted():
    import hashlib
    import hmac

    v1 = hmac.new(SECRET.encode(), BODY.encode(), hashlib.sha256).hexdigest()
    assert not wh.verify_signature(SECRET, {"X-Webhook-Signature": v1}, BODY, now=1795853000)
    assert not wh.verify_signature(SECRET, headers(sig=v1), BODY, now=1795853000)


@pytest.mark.parametrize("secret", [None, "", "   "])
def test_no_secret_means_nothing_verifies(secret):
    assert not wh.verify_signature(secret, headers(), BODY, now=1795853000)
    # even a "signature" computed with an empty key must not pass
    assert not wh.verify_signature(secret, headers(sig=wh.sign("", TS, BODY)), BODY, now=1795853000)


@pytest.mark.parametrize("ts", ["", "abc", "-5", "1.5", "17958530000000000"])
def test_malformed_timestamp_is_rejected(ts):
    assert not wh.verify_signature(SECRET, headers(ts=ts), BODY, now=1795853000)


def test_plan_id_from_payload():
    assert wh.plan_id_from_payload(BODY) == "plan-0abc1234-0123456789abcdef"
    full = {"event": "plan.confirmed", "planId": "plan-0abc1234-0123456789abcdef", "slug": "x", "applied": 2}
    assert wh.plan_id_from_payload(json.dumps(full).encode()) == "plan-0abc1234-0123456789abcdef"


@pytest.mark.parametrize(
    "body",
    [
        "not json",
        "[]",
        '{"event":"other","planId":"plan-0abc1234-0123456789abcdef"}',
        '{"event":"plan.confirmed"}',
        '{"event":"plan.confirmed","planId":"../../etc/passwd"}',
        '{"event":"plan.confirmed","planId":["plan-0abc1234-0123456789abcdef"]}',
    ],
)
def test_plan_id_from_bad_payload_is_none(body):
    assert wh.plan_id_from_payload(body) is None
