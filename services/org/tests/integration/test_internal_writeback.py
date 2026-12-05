"""PATCH /api/v1/internal/orgs/{id}/deployments — the provisioner's S2S write-back.

Guarded by a shared X-Internal-Token (fail closed when unset). It is reachable
without a user principal (the internal prefix bypasses user authn), so the token
IS the authorization.

The `billing_status` half covers the credit-exhaustion flag the billing debit job
writes: same guard, same org-addressed shape, and the assertions that matter are
that a TENANT cannot set or clear it and that the flag does not reach the money
path it must not touch — login, reads, and its own refill.
"""
from __future__ import annotations

import uuid

import pytest

from app.core.config import get_settings
from tests.helpers import auth, register_org_admin

TOKEN = "internal-secret-token-value"


async def _org_id(client, admin_token: str) -> str:
    me = await client.get("/api/v1/me", headers=auth(admin_token))
    return me.json()["org_id"]


@pytest.mark.asyncio
async def test_refused_without_token_even_when_configured(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    r = await client.patch(
        f"/api/v1/internal/orgs/{uuid.uuid4()}/deployments",
        json={"deployments": {"status": "provisioned"}},
    )
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_refused_when_token_unconfigured_fail_closed(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", "")
    r = await client.patch(
        f"/api/v1/internal/orgs/{uuid.uuid4()}/deployments",
        json={"deployments": {"status": "provisioned"}},
        headers={"X-Internal-Token": "anything"},
    )
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_writes_deployments_and_resolver_reflects_it(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)

    r = await client.patch(
        f"/api/v1/internal/orgs/{org_id}/deployments",
        json={"deployments": {"status": "provisioned", "gateway": {"url": "https://gw-tabc.run.app", "status": "provisioned"}}},
        headers={"X-Internal-Token": TOKEN},
    )
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "ok"

    # The deployment resolver now reports the per-tenant gateway.
    d = await client.get("/api/v1/me/deployment", headers=auth(admin))
    assert d.json()["status"] == "provisioned"
    assert d.json()["gateway_url"] == "https://gw-tabc.run.app"


@pytest.mark.asyncio
async def test_unknown_org_is_404(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    r = await client.patch(
        f"/api/v1/internal/orgs/{uuid.uuid4()}/deployments",
        json={"deployments": {"status": "provisioned"}},
        headers={"X-Internal-Token": TOKEN},
    )
    assert r.status_code == 404


# --- billing_status: the credit-exhaustion flag --------------------------------


@pytest.mark.asyncio
async def test_billing_status_refused_without_token(client, monkeypatch):
    """The flag refuses runs, so it is exactly as guarded as the deployments write."""
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    r = await client.patch(
        f"/api/v1/internal/orgs/{uuid.uuid4()}/billing_status",
        json={"billing_status": "defunct"},
    )
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_billing_status_sets_and_clears_with_a_timestamp(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)

    before = await client.get("/api/v1/organizations/current", headers=auth(admin))
    assert before.json()["billing_status"] == "active", "an org starts unsettled-but-open"
    assert before.json()["billing_status_at"] is None

    r = await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers={"X-Internal-Token": TOKEN},
    )
    assert r.status_code == 200, r.text
    assert r.json()["changed"] is True
    assert r.json()["billing_status_at"], "the transition is dated, or an audit cannot order it"

    after = await client.get("/api/v1/organizations/current", headers=auth(admin))
    assert after.json()["billing_status"] == "defunct"

    clear = await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "active"},
        headers={"X-Internal-Token": TOKEN},
    )
    assert clear.json()["changed"] is True
    resumed = await client.get("/api/v1/organizations/current", headers=auth(admin))
    assert resumed.json()["billing_status"] == "active"


@pytest.mark.asyncio
async def test_a_repeat_write_does_not_redate_the_state(client, monkeypatch):
    # The debit job runs every 30 minutes, and an org that is still broke stays broke.
    # Re-stamping `billing_status_at` on every no-op would make the field mean "last tick"
    # — which is what an operator reads as "when did this org run out".
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)

    first = await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers={"X-Internal-Token": TOKEN},
    )
    again = await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers={"X-Internal-Token": TOKEN},
    )
    assert again.json()["changed"] is False
    assert again.json()["billing_status_at"] == first.json()["billing_status_at"]


@pytest.mark.asyncio
async def test_an_unknown_billing_status_is_refused_at_the_door(client, monkeypatch):
    """A typo must not become a third state the run gate reads as neither."""
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)
    for body in ({"billing_status": "defunct "}, {"billing_status": "suspended"}, {"status": "defunct"}):
        r = await client.patch(
            f"/api/v1/internal/orgs/{org_id}/billing_status",
            json=body,
            headers={"X-Internal-Token": TOKEN},
        )
        assert r.status_code == 422, body


@pytest.mark.asyncio
async def test_a_tenant_cannot_set_or_clear_its_own_flag(client, monkeypatch):
    # The cure is buyable but the disease is not self-administrable: OrgUpdate carries no
    # billing_status, so a PATCH on the tenant's own route must ignore or refuse it — and
    # must never let a defunct org write itself back to active.
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)
    await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers={"X-Internal-Token": TOKEN},
    )

    r = await client.patch(
        "/api/v1/organizations/current",
        json={"name": "Acme", "billing_status": "active"},
        headers=auth(admin),
    )
    assert r.status_code in (200, 422), r.text
    if r.status_code == 200:
        assert r.json()["billing_status"] == "defunct", "the tenant patch must not lift the flag"
    me = await client.get("/api/v1/organizations/current", headers=auth(admin))
    assert me.json()["billing_status"] == "defunct"


@pytest.mark.asyncio
async def test_billing_context_carries_the_flag_for_the_debit_job(client, monkeypatch):
    """The writer reads its own conclusion back on the call it already makes."""
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)
    headers = {"X-Internal-Token": TOKEN}

    fresh = await client.get(f"/api/v1/internal/orgs/{org_id}/billing-context", headers=headers)
    assert fresh.json()["billing_status"] == "active"

    await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers=headers,
    )
    marked = await client.get(f"/api/v1/internal/orgs/{org_id}/billing-context", headers=headers)
    assert marked.json()["billing_status"] == "defunct"


@pytest.mark.asyncio
async def test_login_and_reads_ignore_the_flag(client, monkeypatch):
    """Defunct is a gate on new work, never a lockout: the org still signs in and reads.

    Asserted rather than assumed, because the cheapest way to implement `defunct` is an
    auth-time check — and that would hide the balance the customer needs to see in order
    to refill it.
    """
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = await _org_id(client, admin)
    await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": "defunct"},
        headers={"X-Internal-Token": TOKEN},
    )

    again = await client.post(
        "/api/v1/auth/login",
        json={"email": "admin@acme.com", "password": "password123"},
    )
    assert again.status_code == 200, again.text
    token = again.json()["access_token"]
    assert (await client.get("/api/v1/me", headers=auth(token))).status_code == 200
    assert (await client.get("/api/v1/organizations/current", headers=auth(token))).status_code == 200

