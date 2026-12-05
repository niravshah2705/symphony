"""Organization (tenant) model. Firestore: `organizations/{id}`."""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime

from app.models.base import new_uuid, to_uuid, utcnow, uuid_str

if True:  # type-only use; avoids an import cycle
    from app.models.tag import Tag


# The credit-exhaustion states, in ONE place per service: `defunct` is written by the
# billing debit job over the internal surface and consulted by the run gate; `active` is
# everything else. The JS side restates the pair as `BILLING_STATUS` in
# packages/shared-core/src/billing/gate.js (no shared import across the two runtimes), and
# `tests/unit/test_models.py` plus that module's own suite pin the same two literals.
BILLING_STATUSES = ("active", "defunct")
# Named halves of the tuple above, so a call site compares against a word rather than an
# index. `defunct` is the only value that changes an answer; `active` is the absence of a
# conclusion, not a state that anything checks for.
BILLING_STATUS_ACTIVE, BILLING_STATUS_DEFUNCT = BILLING_STATUSES


@dataclass
class Organization:
    name: str = ""
    description: str | None = None
    # Opaque, CSPRNG-derived slug (not derived from name) to avoid org enumeration.
    slug: str = ""
    id: uuid.UUID = field(default_factory=new_uuid)
    created_at: datetime = field(default_factory=utcnow)
    updated_at: datetime = field(default_factory=utcnow)
    # Cloud-Run-safe per-tenant identifier ("t" + 12 hex of the org id). Distinct
    # from `slug` (which contains `_`/uppercase and is invalid as a Cloud Run
    # resource name). Derived from `id` once and then STORED — never re-derived on
    # load — so a future scheme change cannot orphan a tenant's provisioned
    # resources. Used by the runtime provisioner to name per-tenant services and
    # as the STORE_NAMESPACE of a per-tenant gateway.
    deployment_slug: str = ""
    # Per-tenant deployment registry. Empty for any org on the shared stack — the
    # resolver then returns the shared gateway URL.
    # The runtime provisioner writes per-service URLs + a status machine here
    # (see docs plan): {status, error, gateway:{name,url,status}, planner:{…},
    # coder:{…}, worker:{name,status}, updated_at}. Kept a plain map (Firestore is
    # schemaless) so the provisioner can extend entries without a migration.
    deployments: dict = field(default_factory=dict)
    # The Substrate atespace (namespace) reserved for this organization, written by
    # the environment-init job's `org.atespace.bind` step — see
    # app/services/environment_service.py. Derived from `deployment_slug` with the
    # same formula as packages/shared-core/src/provisioning/naming.js:atespace();
    # both sides assert that literal, so a change to one must change the other.
    # Stored, not re-derived on load, so a tenant never silently moves namespace.
    substrate_atespace: str = ""
    # Tags applied to the org entity. This is the source of truth; the repository
    # hydrates it on load and to_doc persists it as an id array.
    applied_tags: list["Tag"] = field(default_factory=list, compare=False, repr=False)
    # Verified corporate email domains owned by this org (a company may own
    # more than one, e.g. acme.com and acme.io).
    domains: list[str] = field(default_factory=list)
    # Self-referential, nullable parent org id. None (the common case) means a
    # top-level org; set to enable a sub-org hierarchy. `Project.org_id` already
    # points at any `Organization` doc, so hierarchy composes for free through
    # that existing FK — no further change needed for a project to belong to a
    # sub-org.
    parent_org_id: uuid.UUID | None = None
    # The organization onboarding silently created for a user — the free tier.
    # This field, not the name and not the `default=true` tag, is the signal:
    # `OrgUpdate.name` lets any org admin rename itself, and tags are editable by
    # anyone too, so either of those as the marker is a hole in both directions —
    # a paying org renames itself to claim the free credit, a free org renames
    # itself and stops being chargeable. Set once, by onboarding; never settable
    # through a request schema.
    is_default: bool = False
    # Credit-exhaustion flag, written ONLY by the billing service over the internal
    # surface (`PATCH /internal/orgs/{id}/billing_status`) — never by a tenant, and never
    # derived from a field the customer edits, for the same reason as `is_default`.
    # `active` is the ordinary state; `defunct` means the prepaid wallet was consumed and
    # the platform will not start NEW work for this org. It is deliberately NOT a
    # restatement of the live wallet balance, which the billing gate already computes:
    # that read fails OPEN (FlexPrice outage => `unknown` => runs allowed), so a state with
    # money consequences has to be persisted somewhere that survives the outage. Login and
    # every read path ignore this field by design — only run/workspace creation consults
    # it — and buying credits clears it, so the flag can never lock out its own cure.
    billing_status: str = "active"
    # When the flag last moved, not when it was first set: an org that oscillates around
    # zero needs the timestamp of the transition an operator is asking about.
    billing_status_at: datetime | None = None

    @property
    def tags(self) -> list["Tag"]:
        return self.applied_tags

    @tags.setter
    def tags(self, value: list["Tag"]) -> None:
        self.applied_tags = value

    def __post_init__(self) -> None:
        # Derive the deployment slug once from the org id when absent. from_doc
        # passes the stored value through so an existing slug is preserved verbatim
        # even if this derivation ever changes.
        if not self.deployment_slug:
            self.deployment_slug = "t" + self.id.hex[:12]

    def to_doc(self) -> dict:
        return {
            "id": uuid_str(self.id),
            "name": self.name,
            "description": self.description,
            "slug": self.slug,
            "deployment_slug": self.deployment_slug,
            "deployments": self.deployments,
            "substrate_atespace": self.substrate_atespace,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "applied_tag_ids": [uuid_str(t.id) for t in self.applied_tags],
            "domains": self.domains,
            "parent_org_id": uuid_str(self.parent_org_id),
            "is_default": bool(self.is_default),
            "billing_status": self.billing_status,
            "billing_status_at": self.billing_status_at,
        }

    @classmethod
    def from_doc(cls, doc: dict) -> "Organization":
        # applied_tags is hydrated by the repository from doc["applied_tag_ids"].
        deployments = doc.get("deployments")
        domains = doc.get("domains")
        return cls(
            id=to_uuid(doc["id"]),
            name=doc.get("name", ""),
            description=doc.get("description"),
            slug=doc.get("slug", ""),
            deployment_slug=doc.get("deployment_slug", ""),
            deployments=deployments if isinstance(deployments, dict) else {},
            substrate_atespace=doc.get("substrate_atespace", ""),
            domains=list(domains) if isinstance(domains, list) else [],
            parent_org_id=to_uuid(doc.get("parent_org_id")),
            # A document written before this field existed reads as False, which
            # is the direction that cannot give away money: an old free-tier org
            # loses its claim on the opening credit rather than a real org
            # gaining one. Nothing derives the flag from the name or the tag.
            is_default=bool(doc.get("is_default", False)),
            # A document written before this field existed, or one whose value is not a
            # state we know, reads as `active`. Availability is the direction this can be
            # wrong in safely: the flag only ever *adds* a refusal, and the live wallet
            # balance the billing gate reads is what refuses an exhausted org on an
            # ordinary day. Inventing a third state from a typo would instead be a way to
            # lock a paying org out of its own runs.
            billing_status=doc.get("billing_status")
            if doc.get("billing_status") in BILLING_STATUSES
            else "active",
            billing_status_at=doc.get("billing_status_at"),
            created_at=doc.get("created_at") or utcnow(),
            updated_at=doc.get("updated_at") or utcnow(),
        )
