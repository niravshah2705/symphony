"""Organization/project encrypted secret vault endpoints.

Operates on the caller's OWN org (org id derived from the token — no {org_id} in
the path, so no cross-org IDOR surface), identical to the org-policy routes.
Secrets are write-only: responses mask to ``{set, source}``. The UNMASKED
plaintext is served only by the internal S2S endpoint in routes_internal.py.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.authz.guards import ProjectContext, require_org_admin, require_project_admin
from app.authz.principal import Principal
from app.core.database import Uow, get_session
from app.schemas.qoder_tokens import SecureTokenProvider, SecureTokenRequest, SecureTokenStatus
from app.schemas.secrets import SecretsResponse, SecretsUpdate, SelectionUpdate
from app.services import secrets_service

router = APIRouter(prefix="/settings/org/secrets", tags=["secrets"])
project_router = APIRouter(
    prefix="/settings/project/{project_id}/secrets", tags=["secrets"]
)
# Secure-token collection (secrets.archagentix.com) for qoder + openrouter. Its own
# prefix so it stays a /settings/... path — the browser gateway 404s /operator/ and
# /internal/ (services/gateway/src/settings-internal-guard.js). Org-admin gated.
secure_token_router = APIRouter(prefix="/settings/org/secure-token", tags=["secrets"])


@secure_token_router.get("", response_model=SecureTokenStatus)
async def get_secure_token_status(
    provider: SecureTokenProvider,
    principal: Principal = Depends(require_org_admin),
):
    return await secrets_service.secure_token_status(principal.org_id, provider)


@secure_token_router.post("", response_model=SecureTokenStatus)
async def put_secure_token(
    body: SecureTokenRequest,
    principal: Principal = Depends(require_org_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.put_secure_token(session, principal, body)


@secure_token_router.delete("", response_model=SecureTokenStatus)
async def delete_secure_token(
    provider: SecureTokenProvider,
    principal: Principal = Depends(require_org_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.delete_secure_token(session, principal, provider)


@router.get("", response_model=SecretsResponse)
async def get_org_secrets(
    principal: Principal = Depends(require_org_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.get_org_secrets(session, principal)


@router.put("", response_model=SecretsResponse)
async def put_org_secrets(
    body: SecretsUpdate,
    principal: Principal = Depends(require_org_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.set_org_secrets(session, principal, body)


@router.put("/selection", response_model=SecretsResponse)
async def put_org_secrets_selection(
    body: SelectionUpdate,
    principal: Principal = Depends(require_org_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.set_selection(session, principal, body)


@project_router.get("", response_model=SecretsResponse)
async def get_project_secrets(
    ctx: ProjectContext = Depends(require_project_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.get_project_secrets(session, ctx)


@project_router.put("", response_model=SecretsResponse)
async def put_project_secrets(
    body: SecretsUpdate,
    ctx: ProjectContext = Depends(require_project_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.set_project_secrets(session, ctx, body)


@project_router.put("/selection", response_model=SecretsResponse)
async def put_project_secrets_selection(
    body: SelectionUpdate,
    ctx: ProjectContext = Depends(require_project_admin),
    session: Uow = Depends(get_session),
):
    return await secrets_service.set_project_selection(session, ctx, body)
