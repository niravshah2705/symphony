"""GET /api/v1/internal/orgs — the admin console's S2S org roster.

Same X-Internal-Token guard as the billing-context read, plus the shape the
admin split depends on: `is_default` (stamped only by onboarding) distinguishes
free-tier default orgs from normal ones, and the row stays narrow (no
description/tags). The default org is seeded directly through the repository
here because the HTTP path that mints one (login with no memberships) is not
reachable for a registered user, which already has one.
"""
from __future__ import annotations

import pytest

from app.core.config import get_settings
from app.core.database import new_uow
from app.models.organization import Organization
from app.repositories.org_repo import OrgRepository
from app.services.common import allocate_org_slug
from tests.helpers import register_org_admin

TOKEN = "internal-secret-token-value"


async def _seed_org(*, name: str, is_default: bool) -> str:
    session = new_uow()
    org = Organization(
        name=name, slug=await allocate_org_slug(session), is_default=is_default
    )
    await OrgRepository(session).add(org)
    await session.commit()
    return str(org.id)


@pytest.mark.asyncio
async def test_refused_without_token(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    r = await client.get("/api/v1/internal/orgs")
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_refused_with_wrong_token(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    r = await client.get(
        "/api/v1/internal/orgs", headers={"X-Internal-Token": "wrong-token"}
    )
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_refused_when_token_unconfigured_fail_closed(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", "")
    r = await client.get(
        "/api/v1/internal/orgs", headers={"X-Internal-Token": "anything"}
    )
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_lists_orgs_with_default_split(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    await register_org_admin(client, org_name="Acme", email="admin@acme.com")
    default_id = await _seed_org(name="default", is_default=True)

    r = await client.get(
        "/api/v1/internal/orgs?limit=100", headers={"X-Internal-Token": TOKEN}
    )
    assert r.status_code == 200
    body = r.json()
    defaults = [row for row in body["data"] if row["is_default"]]
    normals = [row for row in body["data"] if not row["is_default"]]
    assert [row["id"] for row in defaults] == [default_id]
    assert "Acme" in [row["name"] for row in normals]
    assert body["meta"]["total"] == len(body["data"])


@pytest.mark.asyncio
async def test_row_shape_is_narrow(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    await register_org_admin(client, org_name="Acme", email="admin@acme.com")

    r = await client.get(
        "/api/v1/internal/orgs?limit=100", headers={"X-Internal-Token": TOKEN}
    )
    row = r.json()["data"][0]
    assert set(row) == {
        "id",
        "name",
        "slug",
        "is_default",
        "billing_status",
        "billing_status_at",
        "substrate_atespace",
        "created_at",
    }


@pytest.mark.asyncio
async def test_pagination_walks_all_rows(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "internal_api_token", TOKEN)
    await _seed_org(name="one", is_default=False)
    await _seed_org(name="two", is_default=False)
    await _seed_org(name="three", is_default=True)

    seen: list[str] = []
    page = 1
    while True:
        r = await client.get(
            f"/api/v1/internal/orgs?page={page}&limit=2",
            headers={"X-Internal-Token": TOKEN},
        )
        assert r.status_code == 200
        body = r.json()
        seen.extend(row["id"] for row in body["data"])
        if page * 2 >= body["meta"]["total"]:
            break
        page += 1
    assert len(seen) == 3
    assert len(set(seen)) == 3
