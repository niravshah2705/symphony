"""Typed contract for the secure-token (secrets.archagentix.com) collection route.

The browser never sends a raw credential. It sends the ``{shareId, keyMaterial}``
that secrets.archagentix.com hands back after the user deposits the value there;
the settings service consumes+decrypts the share and writes the plaintext to that
org's Secret Manager secret. Responses are masked — the value is never returned.

Covers BOTH providers: ``qoder`` (Qoder personal access token → vault key
``qoderAccessToken`` → env ``QODER_PERSONAL_ACCESS_TOKEN``) and ``openrouter``
(BYOK → vault key ``openrouterApiKey`` → env ``OPENROUTER_API_KEY``).
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.policy import _CONTROL_CHARS_RE

# share_id and key_material are b64url fragments; bound them to the codec's own
# limits (the route rejects anything longer before it reaches Firestore).
MAX_SHARE_ID_LENGTH = 64
MAX_KEY_MATERIAL_LENGTH = 128

SecureTokenProvider = Literal["qoder", "openrouter"]


def _camel(name: str) -> str:
    head, *tail = name.split("_")
    return head + "".join(part.capitalize() for part in tail)


class SecureTokenRequest(BaseModel):
    """POST body: the handoff payload from the secrets.archagentix.com consume flow."""

    model_config = ConfigDict(populate_by_name=True, alias_generator=_camel)

    provider: SecureTokenProvider
    share_id: str = Field(min_length=20, max_length=MAX_SHARE_ID_LENGTH)
    key_material: str = Field(min_length=20, max_length=MAX_KEY_MATERIAL_LENGTH)

    @field_validator("share_id", "key_material")
    @classmethod
    def _url_safe(cls, value: str) -> str:
        text = str(value).strip()
        if _CONTROL_CHARS_RE.search(text):
            raise ValueError("handoff field contains control characters")
        if not text.replace("-", "").replace("_", "").isalnum():
            raise ValueError("handoff field must be url-safe base64")
        return text


class SecureTokenStatus(BaseModel):
    """Masked response: which provider, whether it is configured, and whether the
    effective value comes from this org's BYOK or the platform common fallback."""

    provider: SecureTokenProvider
    configured: bool
    source: Literal["tenant", "common"] | None = None
    updated_at: str | None = None


MAX_MANAGED_KEY_LENGTH = 4096


class ManagedKeyStatus(BaseModel):
    """Masked status of a platform-managed (common-tenant) provider key.

    The value itself never appears: only whether one exists, where the effective
    value comes from (Secret Manager ``common`` vs the container-env mount
    ``env``), the SM version name/creation time, and the last 4 characters as a
    human-match hint. ``version_name`` is the CAS token a rotate call sends back
    as ``expectedVersionName``.
    """

    model_config = ConfigDict(populate_by_name=True, alias_generator=_camel)

    provider: SecureTokenProvider
    configured: bool
    source: Literal["common", "env", "none"]
    version_name: str | None = None
    created_at: str | None = None
    last4: str | None = None


class ManagedKeyRotateRequest(BaseModel):
    """PUT body: the new platform key value, optionally CAS-guarded.

    ``expected_version_name`` is the ``versionName`` from the last status read;
    when supplied and it no longer matches the live version, the rotate is
    refused with 409 instead of silently overwriting another operator's
    rotation. Omitting it forces the write (break-glass).
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True, alias_generator=_camel)

    value: str = Field(min_length=8, max_length=MAX_MANAGED_KEY_LENGTH)
    expected_version_name: str | None = Field(default=None, max_length=255)

    @field_validator("value")
    @classmethod
    def _printable(cls, value: str) -> str:
        text = value.strip()
        if _CONTROL_CHARS_RE.search(text):
            raise ValueError("key value must not contain control characters")
        if len(text) < 8:
            raise ValueError("key value is too short")
        return text

