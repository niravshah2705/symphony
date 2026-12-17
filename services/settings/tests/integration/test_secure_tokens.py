"""Secure-token collection (secrets.archagentix.com) + Secret Manager resolution.

Covers both providers (qoder, openrouter): the org-admin gate, the consume→write→
burn happy path, the malformed/passphrase/replay rejections, and the resolver
precedence (per-tenant BYOK → common-tenant fallback → missing). The Secret Manager
read/write calls are faked by patching ``secret_manager`` attributes (the same
pattern as the dynamic-managed unit tests); the encrypted share document is the
real vector from secrets/crypto.mjs, so the server decrypt path is exercised too.
"""
from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest

from app.api.v1.routes_internal import derive_org_internal_token
from app.core import secret_manager
from app.core.firestore import get_db
from app.models.enums import OrgRole
from app.services import secret_share
from tests.helpers import auth, make_user

pytestmark = pytest.mark.asyncio

INTERNAL_TOKEN = "test-internal-token-0123456789"

# Real browser-encrypted share (raw KDF, link-only), matching the crypto unit test.
KEY_MATERIAL = "98yCUwt4BFRJnAR_VvnTjBcAFOxniuvVNqbyfCOBrrI"
SHARE_DOC = {
    "iv": "ERqqsC97cWEdCaP3",
    "keyCheck": "dO1lujYgecwRtIHFg9MHDsXHiLF4Zskdlc4B_ij5TSLMutk",
    "ciphertext": "Zesrg2cjedBIrZic3nXNqV5yBdmewfvcpk0NXgK4K_3q-SpYwZ_GecA",
    "kdf": "raw",
    "salt": None,
}
PLAINTEXT = "pt-Q0der-pat.äöü\nline2"
SHARE_ID = "a" * 32  # valid id shape; the crypto vector is id-agnostic


def _s2s(org_id):
    return (
        f"/api/v1/internal/s2s/orgs/{org_id}/secrets",
        {"X-Org-Internal-Token": derive_org_internal_token(org_id)},
    )


def _fake_sm(values: dict[str, str | None]):
    """An access_latest fake returning values[secret_id] (None = absent)."""
    calls: list[str] = []

    async def access_latest(secret_id, *, version="latest", timeout=None):
        calls.append(secret_id)
        return values.get(secret_id)

    access_latest.calls = calls  # type: ignore[attr-defined]
    return access_latest


async def _seed_share(share_id: str, doc: dict) -> None:
    await get_db().set("secret_shares", share_id, doc)


async def test_non_admin_is_forbidden(client):
    org = uuid.uuid4()
    _u, member = await make_user(email="m@a.com", org_id=org, org_role=OrgRole.MEMBER)
    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(member),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert resp.status_code == 403


@pytest.mark.parametrize("provider,secret_slug", [("qoder", "qoder-token"), ("openrouter", "openrouter-key")])
async def test_admin_collects_and_burns(client, monkeypatch, provider, secret_slug):
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    await _seed_share(SHARE_ID, SHARE_DOC)

    captured: dict[str, object] = {}

    async def fake_ensure(secret_id, **_kw):
        captured["ensured"] = secret_id

    async def fake_add(secret_id, plaintext, **_kw):
        captured["added"] = (secret_id, plaintext)

    monkeypatch.setattr(secret_manager, "ensure_secret", fake_ensure)
    monkeypatch.setattr(secret_manager, "add_version", fake_add)

    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": provider, "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body == {
        "provider": provider,
        "configured": True,
        "source": "tenant",
        "updated_at": body["updated_at"],
    }
    expected_id = f"archagentix--{secret_slug}--{str(org).lower()}"
    assert captured["ensured"] == expected_id
    assert captured["added"] == (expected_id, PLAINTEXT)
    # The share is single-use: burned after a successful consume.
    assert await get_db().get_raw("secret_shares", SHARE_ID) is None


async def test_replay_of_a_burned_share_is_rejected(client, monkeypatch):
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    await _seed_share(SHARE_ID, SHARE_DOC)
    monkeypatch.setattr(secret_manager, "ensure_secret", lambda *a, **k: _noop())
    monkeypatch.setattr(secret_manager, "add_version", lambda *a, **k: _noop())

    first = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert first.status_code == 200
    second = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert second.status_code == 422


async def test_passphrase_share_is_rejected(client, monkeypatch):
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    await _seed_share(SHARE_ID, {**SHARE_DOC, "kdf": "pbkdf2", "salt": "Qo6fAzYmnv4Me3OMu3Gz7Q"})
    added: list = []

    async def fake_add(secret_id, plaintext, **_kw):
        added.append(plaintext)

    monkeypatch.setattr(secret_manager, "ensure_secret", lambda *a, **k: _noop())
    monkeypatch.setattr(secret_manager, "add_version", fake_add)

    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert resp.status_code == 422
    assert added == []  # nothing written
    # A rejected share is NOT burned (the human can still open the link).
    assert await get_db().get_raw("secret_shares", SHARE_ID) is not None


async def test_wrong_key_material_is_rejected(client, monkeypatch):
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    await _seed_share(SHARE_ID, SHARE_DOC)
    monkeypatch.setattr(secret_manager, "ensure_secret", lambda *a, **k: _noop())
    monkeypatch.setattr(secret_manager, "add_version", lambda *a, **k: _noop())

    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": "0" * 43},
    )
    assert resp.status_code == 422


async def test_resolver_prefers_tenant_byok_over_common(client, monkeypatch):
    org = uuid.uuid4()
    tenant_id = secret_manager.tenant_secret_id("qoder", org)
    common_id = secret_manager.common_secret_id("qoder")
    monkeypatch.setattr(
        secret_manager,
        "access_latest",
        _fake_sm({tenant_id: "byok-value", common_id: "common-value"}),
    )
    url, headers = _s2s(org)
    resolved = await client.get(url, headers=headers)
    entry = resolved.json()["secrets"]["qoderAccessToken"]
    assert entry["value"] == "byok-value"
    assert entry["source"] == "customer"  # BYOK maps to the customer wire source


async def test_resolver_falls_back_to_common_tenant(client, monkeypatch):
    org = uuid.uuid4()
    common_id = secret_manager.common_secret_id("openrouter")
    monkeypatch.setattr(secret_manager, "access_latest", _fake_sm({common_id: "common-or"}))
    url, headers = _s2s(org)
    resolved = await client.get(url, headers=headers)
    entry = resolved.json()["secrets"]["openrouterApiKey"]
    assert entry["value"] == "common-or"
    assert entry["source"] == "managed"  # platform fallback maps to managed


async def test_resolver_missing_when_no_tenant_and_no_common(client, monkeypatch):
    org = uuid.uuid4()
    monkeypatch.setattr(secret_manager, "access_latest", _fake_sm({}))
    url, headers = _s2s(org)
    resolved = await client.get(url, headers=headers)
    entry = resolved.json()["secrets"]["qoderAccessToken"]
    assert entry["value"] is None
    assert entry["error"] == "missing"


async def test_delete_clears_tenant_and_reverts_to_common(client, monkeypatch):
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    common_id = secret_manager.common_secret_id("qoder")
    tenant_id = secret_manager.tenant_secret_id("qoder", org)
    destroyed: list[str] = []

    async def fake_destroy(secret_id, **_kw):
        destroyed.append(secret_id)

    monkeypatch.setattr(secret_manager, "destroy_secret", fake_destroy)
    monkeypatch.setattr(
        secret_manager, "access_latest", _fake_sm({common_id: "common-value"})
    )

    resp = await client.delete(
        "/api/v1/settings/org/secure-token", headers=auth(token), params={"provider": "qoder"}
    )
    assert resp.status_code == 200
    assert destroyed == [tenant_id]
    # Status after delete reflects the remaining common fallback.
    assert resp.json() == {
        "provider": "qoder",
        "configured": True,
        "source": "common",
        "updated_at": None,
    }


async def _noop(*_a, **_k):
    return None


async def test_padded_share_value_is_trimmed_before_secret_manager_write(
    client, monkeypatch
):
    """A pasted credential carrying a trailing newline must not be stored verbatim:
    upstreams reject the padding (a padded Qoder PAT answers 403 "Signature
    invalid"). The trim lives in ``add_version`` itself, so this drives the real
    function with only its sync writer faked."""
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    stored: list[tuple[str, str]] = []

    async def fake_consume(db, share_id, key_material):
        return "  jt-padded-pat-123\n\n"

    def fake_sync(project_id, secret_id, plaintext, timeout):
        stored.append((secret_id, plaintext))

    monkeypatch.setattr(secret_share, "consume", fake_consume)
    monkeypatch.setattr(secret_manager, "ensure_secret", lambda *a, **k: _noop())
    monkeypatch.setattr(
        secret_manager, "get_settings", lambda: SimpleNamespace(gcp_project_id="proj")
    )
    monkeypatch.setattr(secret_manager, "_add_version_sync", fake_sync)

    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert resp.status_code == 200, resp.text
    assert stored == [(f"archagentix--qoder-token--{str(org).lower()}", "jt-padded-pat-123")]


async def test_blank_share_value_is_rejected(client, monkeypatch):
    """Whitespace-only decrypts as a valid share but is not a credential; the write
    gate reads the same stripped value the resolver will later hand the proxy."""
    org = uuid.uuid4()
    _u, token = await make_user(email="admin@a.com", org_id=org, org_role=OrgRole.ORG_ADMIN)
    stored: list[str] = []

    async def fake_consume(db, share_id, key_material):
        return " \n\t "

    async def fake_add(secret_id, plaintext, **_kw):
        stored.append(secret_id)

    monkeypatch.setattr(secret_share, "consume", fake_consume)
    monkeypatch.setattr(secret_manager, "ensure_secret", lambda *a, **k: _noop())
    monkeypatch.setattr(secret_manager, "add_version", fake_add)

    resp = await client.post(
        "/api/v1/settings/org/secure-token",
        headers=auth(token),
        json={"provider": "qoder", "shareId": SHARE_ID, "keyMaterial": KEY_MATERIAL},
    )
    assert resp.status_code == 422
    assert stored == []
