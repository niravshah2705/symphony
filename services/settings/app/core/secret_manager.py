"""Read a Google Secret Manager secret version over REST, using ADC.

The settings service must NOT pin a rotating platform credential into its
process environment: Cloud Run injects env vars only at container start, so an
hourly-rotated credential mounted that way would be served stale (and rejected
as expired) for days. For those keys we read the *latest* secret version on
demand and let the caller memoise it briefly (see
``app.services.secrets_service``).

Authentication reuses Application Default Credentials — the same ``google-auth``
library this service already depends on and uses for Cloud Run ID tokens in
``app.auth.org_context`` — so the container's own service account is used with
no new SDK. The ``google-cloud-secret-manager`` client (and its gRPC stack) is
deliberately not added for a single read; the plain REST endpoint over the
already-present ``requests`` transport is enough.
"""
from __future__ import annotations

import asyncio
import base64
import os
import re

from app.core.config import get_settings

_ACCESS_URL = (
    "https://secretmanager.googleapis.com/v1"
    "/projects/{project}/secrets/{secret}/versions/{version}:access"
)
# Secret Manager REST write endpoints (POST against the collection / resource).
# cloud-platform is the scope Secret Manager's REST API accepts for an ADC-
# authenticated service account holding secretmanager.secretAccessor.
_SCOPES = ("https://www.googleapis.com/auth/cloud-platform",)
DEFAULT_TIMEOUT_SECONDS = 5.0


class SecretManagerError(RuntimeError):
    """A Secret Manager read failed: no project, bad credentials, HTTP error or
    malformed payload. The message never carries the secret value."""


def _access_sync(
    project_id: str, secret_id: str, version: str, timeout: float
) -> str:
    # Imported lazily so the test suite (which fakes ``access_latest``) needs no
    # GCP libraries, mirroring the lazy google.cloud imports in crypto/kms.py.
    import google.auth
    from google.auth.transport.requests import AuthorizedSession

    try:
        credentials, _ = google.auth.default(scopes=_SCOPES)
    except Exception as exc:  # never surface the underlying exception text
        raise SecretManagerError(
            "could not load application default credentials"
        ) from exc

    session = AuthorizedSession(credentials)
    url = _ACCESS_URL.format(project=project_id, secret=secret_id, version=version)
    try:
        response = session.get(url, timeout=timeout)
        response.raise_for_status()
        payload = response.json()
    except Exception as exc:
        # Do NOT include response text/body: it holds the secret payload.
        raise SecretManagerError("secret version access failed") from exc

    # Secret Manager returns the payload base64-encoded under payload.data.
    data = ((payload or {}).get("payload") or {}).get("data") or ""
    try:
        return base64.b64decode(data).decode("utf-8").strip()
    except Exception as exc:
        raise SecretManagerError("secret payload was not valid base64 text") from exc


async def access_latest(
    secret_id: str,
    *,
    version: str = "latest",
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> str:
    """Return the plaintext of a secret's ``latest`` version.

    Raises ``SecretManagerError`` on any failure; callers decide whether to fail
    closed or degrade. Runs the blocking requests call off the event loop.
    """
    project_id = get_settings().gcp_project_id
    if not project_id:
        raise SecretManagerError("GCP_PROJECT_ID is not configured")
    return await asyncio.to_thread(_access_sync, project_id, secret_id, version, timeout)


# Metadata-only read: GET on the version resource (NOT the :access verb) returns
# the version name/createTime/state without the payload, so the plaintext never
# crosses this path. The admin console's rotate-CAS needs exactly that.
_META_URL = (
    "https://secretmanager.googleapis.com/v1"
    "/projects/{project}/secrets/{secret}/versions/latest"
)


def _read_latest_meta_sync(
    project_id: str, secret_id: str, timeout: float
) -> dict | None:
    session = _authorized_session()
    url = _META_URL.format(project=project_id, secret=secret_id)
    try:
        response = session.get(url, timeout=timeout)
        # Absent secret/version => no metadata, not an error.
        if response.status_code == 404:
            return None
        response.raise_for_status()
        payload = response.json() or {}
    except Exception as exc:
        raise SecretManagerError("secret version metadata read failed") from exc
    return {
        "versionName": str(payload.get("name") or ""),
        "createTime": str(payload.get("createTime") or ""),
        "state": str(payload.get("state") or ""),
    }


async def read_latest_meta(
    secret_id: str, *, timeout: float = DEFAULT_TIMEOUT_SECONDS
) -> dict | None:
    """Name/time/state of a secret's latest version, WITHOUT its payload.

    Returns ``None`` when the secret or version does not exist; raises
    ``SecretManagerError`` on any other failure (never carrying the value).
    """
    project_id = get_settings().gcp_project_id
    if not project_id:
        raise SecretManagerError("GCP_PROJECT_ID is not configured")
    return await asyncio.to_thread(_read_latest_meta_sync, project_id, secret_id, timeout)


# ---------------------------------------------------------------------------
# Write path (secure-token collection) — creates/updates a tenant or common
# Secret Manager secret. These are the ONLY writers; the settings service reads
# every credential over ``access_latest`` above. Never log the plaintext.
# ---------------------------------------------------------------------------
_CREATE_URL = (
    "https://secretmanager.googleapis.com/v1"
    "/projects/{project}/secrets/{secret}"
)
_ADD_VERSION_URL = (
    "https://secretmanager.googleapis.com/v1"
    "/projects/{project}/secrets/{secret}/versions/:addVersion"
)
# Secret Manager id grammar: lowercase letters, digits, hyphens or underscores,
# 3..255 chars. We keep it narrower ([a-z0-9-]) so a value derived from an org id
# is always safe.
_SECRET_ID_RE = re.compile(r"^[a-z0-9_-]{3,255}$")
_PROVIDER_SLUGS = {"qoder": "qoder-token", "openrouter": "openrouter-key"}
_COMMON_SECRET_ENV = {
    "qoder": "QODER_COMMON_SECRET_ID",
    "openrouter": "OPENROUTER_COMMON_SECRET_ID",
}


def _sanitize_org(org_id: object) -> str:
    """Coerce an org id to the [a-z0-9-] alphabet the SM id allows, capped so the
    full id stays within 255 chars. A uuid str has no disallowed chars; anything
    else is stripped defensively rather than passed through unvalidated."""
    raw = str(org_id).strip().lower()
    cleaned = re.sub(r"[^a-z0-9-]", "-", raw).strip("-")
    return cleaned[:120] or "unknown"


def tenant_secret_id(provider: str, org_id: object) -> str:
    """The per-tenant SM secret holding an org's BYOK value for ``provider``."""
    slug = _PROVIDER_SLUGS[provider]
    secret_id = f"archagentix--{slug}--{_sanitize_org(org_id)}"
    if not _SECRET_ID_RE.match(secret_id):  # pragma: no cover - defensive
        raise SecretManagerError("derived secret id is invalid")
    return secret_id


def common_secret_id(provider: str) -> str:
    """The fixed 'common tenant' SM secret used when an org has no BYOK value.

    Overridable per provider via ``QODER_COMMON_SECRET_ID`` /
    ``OPENROUTER_COMMON_SECRET_ID`` so an operator can repoint the fallback
    without a code change; default is the ``archagentix--common--<slug>`` name.
    """
    override = os.environ.get(_COMMON_SECRET_ENV[provider], "").strip()
    secret_id = override or f"archagentix--common--{_PROVIDER_SLUGS[provider]}"
    if not _SECRET_ID_RE.match(secret_id):  # pragma: no cover - defensive
        raise SecretManagerError("configured common secret id is invalid")
    return secret_id


def _authorized_session():  # type: ignore[no-untyped-def]
    import google.auth
    from google.auth.transport.requests import AuthorizedSession

    try:
        credentials, _ = google.auth.default(scopes=_SCOPES)
    except Exception as exc:
        raise SecretManagerError(
            "could not load application default credentials"
        ) from exc
    return AuthorizedSession(credentials)


def _ensure_secret_sync(project_id: str, secret_id: str, timeout: float) -> None:
    session = _authorized_session()
    url = _CREATE_URL.format(project=project_id, secret=secret_id)
    try:
        # A 409 "already exists" is the normal steady state — treat as success.
        response = session.post(url, json={}, timeout=timeout)
        if response.status_code == 409:
            return
        response.raise_for_status()
    except SecretManagerError:
        raise
    except Exception as exc:
        raise SecretManagerError("secret create failed") from exc


def _add_version_sync(
    project_id: str, secret_id: str, plaintext: str, timeout: float
) -> None:
    session = _authorized_session()
    url = _ADD_VERSION_URL.format(project=project_id, secret=secret_id)
    payload = base64.b64encode(plaintext.encode("utf-8")).decode("ascii")
    try:
        response = session.post(
            url, json={"payload": {"data": payload}}, timeout=timeout
        )
        response.raise_for_status()
    except Exception as exc:
        # Do NOT include response text: an error payload can echo request data.
        raise SecretManagerError("secret version add failed") from exc


async def ensure_secret(
    secret_id: str, *, timeout: float = DEFAULT_TIMEOUT_SECONDS
) -> None:
    """Create the secret (container) if absent; ignore ``already exists``."""
    project_id = get_settings().gcp_project_id
    if not project_id:
        raise SecretManagerError("GCP_PROJECT_ID is not configured")
    await asyncio.to_thread(_ensure_secret_sync, project_id, secret_id, timeout)


async def add_version(
    secret_id: str, plaintext: str, *, timeout: float = DEFAULT_TIMEOUT_SECONDS
) -> None:
    """Add a new version carrying ``plaintext`` as the secret payload.

    Edge whitespace is stripped here — the single choke point every stored value
    passes: a pasted credential with a trailing newline is rejected upstream
    verbatim (a padded Qoder PAT answers 403 "Signature invalid"), and an
    operator's paste is not reliably clean at any caller above this module.
    """
    project_id = get_settings().gcp_project_id
    if not project_id:
        raise SecretManagerError("GCP_PROJECT_ID is not configured")
    await asyncio.to_thread(
        _add_version_sync, project_id, secret_id, plaintext.strip(), timeout
    )


def _destroy_secret_sync(project_id: str, secret_id: str, timeout: float) -> None:
    session = _authorized_session()
    url = _CREATE_URL.format(project=project_id, secret=secret_id)
    try:
        response = session.delete(url, timeout=timeout)
        # 404 => already gone: idempotent clear.
        if response.status_code == 404:
            return
        response.raise_for_status()
    except SecretManagerError:
        raise
    except Exception as exc:
        raise SecretManagerError("secret destroy failed") from exc


async def destroy_secret(
    secret_id: str, *, timeout: float = DEFAULT_TIMEOUT_SECONDS
) -> None:
    """Soft-delete the whole secret so the org falls back to the common-tenant value.
    Idempotent: an already-absent secret is not an error."""
    project_id = get_settings().gcp_project_id
    if not project_id:
        raise SecretManagerError("GCP_PROJECT_ID is not configured")
    await asyncio.to_thread(_destroy_secret_sync, project_id, secret_id, timeout)
