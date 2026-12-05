"""What `billing_status: defunct` refuses, and what it must never touch.

The rule the flag exists to encode: an org that ran out of prepaid credit gets no NEW
billable work — no workspace, no provisioning retry — while everything that lets it fix
the problem keeps working. So the assertions come in pairs: each refusal here is matched
by a read or a refill that still answers, because the cheapest way to implement
`defunct` is an auth-time check, and that would hide the balance the customer needs in
order to top it up.

Marking goes through the internal surface (billing's S2S write), never through a tenant
route — see `test_internal_writeback.py` for the guard itself.
"""
from __future__ import annotations

import uuid

import pytest

from app.core.config import get_settings
from tests.helpers import auth, register_org_admin

TOKEN = "internal-secret-token-value"


async def _mark(client, org_id, status):
    return await client.patch(
        f"/api/v1/internal/orgs/{org_id}/billing_status",
        json={"billing_status": status},
        headers={"X-Internal-Token": TOKEN},
    )


@pytest.fixture(autouse=True)
def _internal_token(monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)


@pytest.mark.asyncio
async def test_a_defunct_org_creates_no_workspace(client):
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = (await client.get("/api/v1/me", headers=auth(admin))).json()["org_id"]

    ok = await client.post("/api/v1/projects", headers=auth(admin), json={"name": "Before"})
    assert ok.status_code == 201, ok.text
    await _mark(client, org_id, "defunct")

    refused = await client.post("/api/v1/projects", headers=auth(admin), json={"name": "After"})
    assert refused.status_code == 402, refused.text
    assert refused.json()["error"]["code"] == "funds_unavailable"

    personal = await client.post("/api/v1/me/projects", headers=auth(admin), json={"name": "Personal"})
    assert personal.status_code == 402, personal.text

    # A provisioning retry stands up runners, so it is new spend too. It answers 402
    # rather than the 404 it returns when there is no run: the money rule is checked
    # before the question of whether there is anything to retry.
    retry = await client.post("/api/v1/me/environment/retry", headers=auth(admin), json={})
    assert retry.status_code == 402, retry.text


@pytest.mark.asyncio
async def test_a_defunct_org_still_sees_and_spends_what_it_has(client):
    """View services, keep existing work, and buy the way out — all unchanged.

    402 is a refusal of NEW work. If reads or the refill went with it, the flag would be
    a lockout, and the only cure would be a support ticket.
    """
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    org_id = (await client.get("/api/v1/me", headers=auth(admin))).json()["org_id"]
    created = await client.post("/api/v1/projects", headers=auth(admin), json={"name": "Kept"})
    project_id = created.json()["id"]
    await _mark(client, org_id, "defunct")

    assert (await client.get("/api/v1/projects", headers=auth(admin))).status_code == 200
    assert (await client.get(f"/api/v1/projects/{project_id}", headers=auth(admin))).status_code == 200
    assert (await client.get("/api/v1/me", headers=auth(admin))).status_code == 200
    assert (await client.get("/api/v1/organizations/current", headers=auth(admin))).status_code == 200
    assert (await client.get("/api/v1/me/context", headers=auth(admin))).status_code == 200

    signed_in = await client.post(
        "/api/v1/auth/login", json={"email": "admin@acme.com", "password": "password123"}
    )
    assert signed_in.status_code == 200, signed_in.text

    # And the cure works: a settled top-up clears the flag, after which the same POST
    # that was refused is accepted. Nothing here needs an operator.
    cleared = await _mark(client, org_id, "active")
    assert cleared.json()["changed"] is True
    again = await client.post("/api/v1/projects", headers=auth(admin), json={"name": "After Refill"})
    assert again.status_code == 201, again.text


@pytest.mark.asyncio
async def test_an_org_with_no_row_is_not_treated_as_defunct(client, monkeypatch):
    """Fail-open direction: the guard adds a refusal, so an unread row must not be one.

    A super-admin acting with no org scope has no billing row to consult at all, and is
    not this org's money problem.
    """
    admin = await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    # An org id that billing marked but that does not exist: the write is a 404, so no
    # tenant can be locked out by a stale billing account.
    assert (await _mark(client, uuid.uuid4(), "defunct")).status_code == 404
    assert (await client.post("/api/v1/projects", headers=auth(admin), json={"name": "P"})).status_code == 201
