"""Pure helpers for lifting fleet identity (org/project/user/session UUIDs) out
of a LiteLLM request, shared by the flexprice callback and the metadata hook.

Why this reads preserved headers instead of relying on a pre-call hook mutating
`data`: this LiteLLM version snapshots `requester_metadata` (the original body
metadata + full request headers) at ingestion, BEFORE async_pre_call_hook runs,
and builds the standard logging payload from that snapshot plus the key auth.
Mutating data["metadata"]/data["user"] in the hook therefore never reaches the
logging object. The original headers survive at:
    slp["metadata"]["requester_metadata"]["headers"]   (full, incl. baggage)
    slp["metadata"]["requester_custom_headers"]        (subset)
so identity is recovered from there. The virtual key's own metadata
(`slp["metadata"]["user_api_key_auth_metadata"]`, written by control-plane key generate)
outranks everything else for org/project: it is the one source that is per-org by
construction, and it is what keeps a LiteLLM team id from being read as a billing entity.
"""

from urllib.parse import unquote

# baggage member -> canonical field
_BAGGAGE_KEYS = {
    "fleet_org_id": "org",
    "fleet_project_id": "project",
    "fleet_user_id": "user",
    "gen_ai.conversation.id": "session",
}


def headers_dict(raw) -> dict:
    out = {}
    if not raw:
        return out
    items = raw.items() if isinstance(raw, dict) else raw
    for k, v in items:
        out[str(k).lower()] = v
    return out


def parse_baggage(header: str) -> dict:
    out = {}
    for member in (header or "").split(","):
        member = member.strip()
        if not member or "=" not in member:
            continue
        key, _, val = member.partition("=")
        key = key.strip()
        val = val.split(";", 1)[0].strip()  # drop baggage properties
        field = _BAGGAGE_KEYS.get(key)
        if field and val:
            try:
                out[field] = unquote(val)
            except Exception:  # noqa: BLE001
                out[field] = val
    return out


def identity_from_headers(headers: dict) -> dict:
    bag = parse_baggage(headers.get("baggage", ""))
    return {
        "org": bag.get("org") or headers.get("x-fleet-org-id") or "",
        "project": bag.get("project") or headers.get("x-fleet-project-id") or "",
        "user": bag.get("user") or headers.get("x-fleet-user-id") or "",
        "session": bag.get("session") or "",
    }


def key_metadata(meta: dict) -> dict:
    """The virtual key's own `metadata` map, as it reaches the logging payload.

    The field is `user_api_key_auth_metadata`, not the `user_api_key_metadata` the proxy
    puts on the request: `slp["metadata"]` is a whitelisted `StandardLoggingMetadata`
    (litellm_logging.py:6260 copies only keys in `_STANDARD_LOGGING_METADATA_KEYS`, built
    from the TypedDict annotations at litellm_logging.py:302), and
    `user_api_key_auth_metadata` is the declared slot for key config
    (types/utils.py:2996). It is filled from `strip_callback_config(user_api_key_dict.metadata)`
    (litellm_pre_call_utils.py:1766, :1789), which drops only callback-credential slots, so the
    `fleet_org`/`fleet_project` written by control-plane key generate survive here.

    The second spelling is tried because it is what the request-side dict is called; it is
    simply not a field the logging payload carries in this version.
    """
    for slot in ("user_api_key_auth_metadata", "user_api_key_metadata"):
        value = meta.get(slot)
        if isinstance(value, dict) and value:
            return value
    return {}


def identity_from_slp(slp: dict) -> dict:
    meta = slp.get("metadata") or {}
    rm = meta.get("requester_metadata") or {}
    headers = {}
    if isinstance(rm, dict):
        headers.update(headers_dict(rm.get("headers")))
    headers.update(headers_dict(meta.get("requester_custom_headers")))
    ident = identity_from_headers(headers)
    kmeta = key_metadata(meta)

    # The key's own fleet identity is first, and that order is the whole point of this
    # function. `user_api_key_team_id` is a LiteLLM *team*, which fleet-local provisions per
    # PROJECT, while FlexPrice customers are keyed by ORG uuid — so a team id used as the
    # billing entity attributes 87% of a tenant's spend to a uuid no customer row has.
    # `user_api_key_org_id` is LiteLLM's organization, which is Enterprise-only and empty on
    # this build; it stays above the baggage as the vendor's own answer.
    org = kmeta.get("fleet_org") or meta.get("user_api_key_org_id") or ident["org"] or meta.get("fleet_org_id") or ""
    project = (
        kmeta.get("fleet_project") or meta.get("user_api_key_team_id")
        or ident["project"] or meta.get("fleet_project_id") or ""
    )
    key_user = meta.get("user_api_key_user_id") or ""
    if key_user == "default_user_id":
        key_user = ""
    user = ident["user"] or key_user or meta.get("fleet_user_id") or ""
    if not user:
        # `end_user` is the SLp's declared slot for the same thing (types/utils.py:3798);
        # `slp["user"]` is what the SDK body carried, which kagent never sets.
        end_user = slp.get("end_user") or ""
        slp_user = end_user or slp.get("user") or ""
        user = "" if slp_user == "default_user_id" else slp_user
    session = ident["session"] or slp.get("session_id") or meta.get("session_id") or ""
    return {"org": str(org), "project": str(project), "user": str(user), "session": str(session)}