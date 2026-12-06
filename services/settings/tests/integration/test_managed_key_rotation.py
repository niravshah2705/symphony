"""Platform-managed OpenRouter key rotation (admin.archagentix.com S2S).

The two new internal routes are the ONLY browser-operator path that changes a
platform credential, so the tests fix their posture: X-Internal-Token gates
both; responses are masked (never the value, only version metadata + last4);
rotate appends a version of the COMMON secret (the resolver's fallback source),
priming this instance's cache; and an expectedVersionName that no longer
matches refuses with 409 instead of clobbering (the rotate_codex_tokens intent,
adapted to Secret Manager's read-check-append).
"""
from __future__ import annotations

import pytest

from app.core import secret_manager
from app.services import secrets_service

pytestmark = pytest.mark.asyncio

INTERNAL = {"X-Internal-Token": "test-internal-token-0123456789"}
COMMON_ID = "archagentix--common--openrouter-key"
OLD_VALUE = "sk-or-v1-old-secret-value-AAAA"
NEW_VALUE = "sk-or-v1-new-secret-value-BBBB"


@pytest.fixture(autouse=True)
def _isolate_managed_caches():
    """The rotate path primes _COMMON_TENANT in-process; never let that bleed
    into another module that expects a cold Secret Manager fake."""
    secrets_service.clear_dynamic_managed_cache()
    yield
    secrets_service.clear_dynamic_managed_cache()


def _fake_sm(monkeypatch, *, meta=None, values=None):
    """Patch the three SM touchpoints; record writes. values maps secret id->plaintext."""
    state = {"meta": meta, "values": dict(values or {}), "added": []}

    async def fake_read_latest_meta(secret_id, **_kw):
        return state["meta"]

    async def fake_access_latest(secret_id, *, version="latest", timeout=None):
        return state["values"].get(secret_id)

    async def fake_ensure(secret_id, **_kw):
        state.setdefault("ensured", []).append(secret_id)

    async def fake_add(secret_id, plaintext, **_kw):
        state["added"].append((secret_id, plaintext))
        state["values"][secret_id] = plaintext
        if state["meta"]:
            state["meta"] = dict(state["meta"])  # a new version landed
        state["meta"] = {
            "versionName": f"{secret_id}/versions/{len(state['added']) + 1}",
            "createTime": "2026-12-07T00:00:00Z",
            "state": "ENABLED",
        }

    monkeypatch.setattr(secret_manager, "read_latest_meta", fake_read_latest_meta)
    monkeypatch.setattr(secret_manager, "access_latest", fake_access_latest)
    monkeypatch.setattr(secret_manager, "ensure_secret", fake_ensure)
    monkeypatch.setattr(secret_manager, "add_version", fake_add)
    # Drop any cross-test memo so the common-tenant cache is cold here.
    secrets_service.clear_dynamic_managed_cache()
    return state


async def test_status_refused_without_internal_token(client):
    r = await client.get("/api/v1/internal/s2s/managed-secrets/openrouter/status")
    assert r.status_code == 403


async def test_rotate_refused_without_internal_token(client):
    r = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        json={"value": NEW_VALUE},
    )
    assert r.status_code == 403


async def test_status_masked_common(client, monkeypatch):
    _fake_sm(
        monkeypatch,
        meta={
            "versionName": f"{COMMON_ID}/versions/3",
            "createTime": "2026-01-02T03:04:05Z",
            "state": "ENABLED",
        },
        values={COMMON_ID: OLD_VALUE},
    )
    r = await client.get(
        "/api/v1/internal/s2s/managed-secrets/openrouter/status", headers=INTERNAL
    )
    assert r.status_code == 200
    body = r.json()
    assert body["provider"] == "openrouter"
    assert body["configured"] is True
    assert body["source"] == "common"
    assert body["versionName"] == f"{COMMON_ID}/versions/3"
    assert body["createdAt"] == "2026-01-02T03:04:05Z"
    assert body["last4"] == OLD_VALUE[-4:]
    # The value itself must not appear anywhere in the payload.
    assert OLD_VALUE not in r.text


async def test_status_none_when_unconfigured(client, monkeypatch):
    _fake_sm(monkeypatch, meta=None, values={})
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    r = await client.get(
        "/api/v1/internal/s2s/managed-secrets/openrouter/status", headers=INTERNAL
    )
    assert r.status_code == 200
    body = r.json()
    assert body["configured"] is False
    assert body["source"] == "none"


async def test_status_reports_env_fallback(client, monkeypatch):
    _fake_sm(monkeypatch, meta=None, values={})
    monkeypatch.setenv("OPENROUTER_API_KEY", OLD_VALUE)
    r = await client.get(
        "/api/v1/internal/s2s/managed-secrets/openrouter/status", headers=INTERNAL
    )
    body = r.json()
    assert body["configured"] is True
    assert body["source"] == "env"
    assert OLD_VALUE not in r.text


async def test_rotate_appends_common_version_and_primes_cache(client, monkeypatch):
    state = _fake_sm(
        monkeypatch,
        meta={
            "versionName": f"{COMMON_ID}/versions/1",
            "createTime": "2026-01-01T00:00:00Z",
            "state": "ENABLED",
        },
        values={COMMON_ID: OLD_VALUE},
    )
    r = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": NEW_VALUE},
    )
    assert r.status_code == 200, r.text
    assert state["ensured"] == [COMMON_ID]
    assert state["added"] == [(COMMON_ID, NEW_VALUE)]
    body = r.json()
    assert body["configured"] is True
    assert body["last4"] == NEW_VALUE[-4:]
    # The mask rule: only the last4 may echo the value's tail.
    assert NEW_VALUE not in r.text
    # This instance resolves the new value without another SM read.
    assert secrets_service._COMMON_TENANT["openrouter"]["value"] == NEW_VALUE


async def test_rotate_cas_conflict(client, monkeypatch):
    _fake_sm(
        monkeypatch,
        meta={
            "versionName": f"{COMMON_ID}/versions/7",
            "createTime": "2026-01-07T00:00:00Z",
            "state": "ENABLED",
        },
        values={COMMON_ID: OLD_VALUE},
    )
    r = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": NEW_VALUE, "expectedVersionName": f"{COMMON_ID}/versions/5"},
    )
    assert r.status_code == 409
    assert NEW_VALUE not in r.text


async def test_rotate_cas_match_succeeds(client, monkeypatch):
    state = _fake_sm(
        monkeypatch,
        meta={
            "versionName": f"{COMMON_ID}/versions/5",
            "createTime": "2026-01-05T00:00:00Z",
            "state": "ENABLED",
        },
        values={COMMON_ID: OLD_VALUE},
    )
    r = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": NEW_VALUE, "expectedVersionName": f"{COMMON_ID}/versions/5"},
    )
    assert r.status_code == 200
    assert state["added"] == [(COMMON_ID, NEW_VALUE)]


async def test_rotate_rejects_short_and_control_char_values(client, monkeypatch):
    _fake_sm(monkeypatch, meta=None, values={})
    short = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": "tiny"},
    )
    assert short.status_code == 422
    ctrl = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": "sk-or\ninjected"},
    )
    assert ctrl.status_code == 422
    unknown = await client.put(
        "/api/v1/internal/s2s/managed-secrets/openrouter",
        headers=INTERNAL,
        json={"value": NEW_VALUE, "extra": "nope"},
    )
    assert unknown.status_code == 422
