# Billing on FlexPrice — architecture, invoice shapes, runbook

**Status: Phase 0 design document. Nothing here is wired to a running money path.**
Phase 1 is blocked on two conditions the plan set for itself, both of which fired:

- **item 18 (AGPL)** — `docs/FLEXPRICE_AGPL_MEMO.md`. Local use is clear;
  production conveyance is not. The `internal/ee` boundary the locked decision
  assumed does not exist as a boundary.
- **item 13 (stack weight)** — Kafka and ClickHouse are load-bearing, so there is
  no light FlexPrice (`docs/FLEXPRICE_FINDINGS.md` §0.2).

The four pure modules in `packages/shared-core/src/billing/` are tested and
imported by nothing. That is deliberate: they are the semantics Phase 1 will
build against, and the deterministic test
[`money-flow.test.js`](../packages/shared-core/src/billing/money-flow.test.js) is
the executable form of this document. Read §3 and that file together.

---

## 1. What owns what

One authoritative system for money, and exactly one owner for every number. Where
a fact has two homes, that is a defect — the same rule the repo already applies to
credentials ("never a fifth place for a key").

| Fact | Owner | Never held by |
|---|---|---|
| An org's spendable balance | **FlexPrice wallet** (`real_time_credit_balance`) | a stored billing account, the gate, the UI |
| Price of a token or a model | **`deploy/billing/credit-rates.yaml`**, in INR per 1M tokens | a FlexPrice price object, `PRICE_PER_MTOK_USD`, a config map |
| The debit for a run | the same card × the token counts, in **token credits**, applied by `usage.js` | FlexPrice prices (both LLM meters are at ₹0.00 — they aggregate, they do not charge) |
| Price of an actor-hour | FlexPrice per-tier price | Prometheus, Node, a config map |
| GST rate and split | **Node** (`gst.js`) | FlexPrice's tax engine — which we do not use at all (§4) |
| Actor session duration (integer seconds) | `substrate-runner.js` `finally` block → `usage.js` → outbox | PromQL (it supplies the *live* view only) |
| Org → customer identity | FlexPrice `customer.external_id = org_id` | a mapping table |
| Whether work is allowed right now | `gate.js`, reading the FlexPrice projection | any local balance copy |
| Payment success | Cashfree, confirmed in Node `settle()` | FlexPrice webhooks (advisory only) |

The two-plane split: Node is the **collector** (Cashfree, GST, identity, the
admission decision) and FlexPrice is the **bank** (balances, draws, meters,
invoices, coupons, expiry). Nothing crosses from the bank back into the
collector's hands as a spendable number.

A rate change is therefore **a redeploy**, not a settings edit: the card is baked into
`Dockerfile.billing`, `Dockerfile.orchestrator` and `Dockerfile.substrate-actor`
(the last two because `recordUsage` runs in the orchestrator and inside the actor), and
the loader memoises it once per process with no hot reload. That is deliberate — a debit
must be computable from the same bytes that produced it, so a run's cost does not change
under a queue that is still draining.

## 2. The three billable streams

| Stream | Metered quantity | Meter type | Priced by |
|---|---|---|---|
| LiteLLM token usage | **token credits** (integer, 1/100 credit), computed from the rate card in `usage.js` | SUM on `token_credits` | the YAML card — not a FlexPrice price |
| Actor compute | **integer duration seconds** per `(org, project, user, tier)` | SUM | per-tier hourly rate |
| Platform charge | none — fixed | — | scheduled `MANUAL_BALANCE_DEBIT` |

Actor compute is duration-based, not cpu/mem-based. Consequences we accepted:
OpenCost and cAdvisor are therefore not needed for billing
(`docs/SUBSTRATE_METRICS.md` §6 records that as a decision, not an oversight), and
`substrate_tier` is a *name for a fixed shape* (`standard-1v1g` = 1000m /
1073741824B, the values hardcoded at `substrate.js:545/551` today) rather than a
field actors vary on.

The quantity FlexPrice receives for actor compute is **seconds**. For token usage it
receives the debit we already computed, so the meter is an aggregation and not a price:
both LLM prices are ₹0.00 per unit, and a live non-zero there would charge the same
usage twice (§10). No 4-decimal rupees, and no third copy of a price.

## 3. Money semantics, stated once

**Recharge.** A package, never a typed amount: ₹2000 of value → CGST ₹180 + SGST ₹180 →
**₹2,360 charged**, **3,500 credits** (2,000 prepaid + 1,500 bonus). The ₹360 is tax
collected; it is never spendable. Rounding is per-component half-up with the total
derived by addition, so the Cashfree charge cannot differ from the invoice by a paise.

`1 credit = ₹1 = 100 token credits`. The token credit is the integer ledger unit — it is
what a meter aggregates and what a usage record stores; a customer is shown whole credits
with up to two decimals. A package bonus is *not* a re-denomination: it lands as a
separate promotional credit row with an expiry. Draw order is our policy, recorded per
line item so the Usage page can show which source paid — **promotional first (earliest
expiry), then prepaid**.

**The invariant, and its guard.** Every credit is either prepaid value paid for with tax
on top, or promotional value granted for free — and the tax is *not* credit, so the
identity is across the two currencies, not inside one:

```
collectedPaise == prepaidTokenCredits + gstPaise      (promo sits outside it)
```

`money-flow.test.js` asserts that identity, and `credits.js`'s
`assertNoTaxCredited({ amountTokenCredits, quote })` guards the specific way it breaks: it
throws when the amount credited equals a quote's **tax-inclusive** total while tax
was charged. The failure is quiet — a ₹2,000 recharge that credits ₹2,360 is not an
error anywhere, the balance simply looks right, and 18% of every tax rupee has
become spendable. `topUpCrediting()` returns `instructions[]`: one `prepaid` row
and, only when a bonus exists, one `promotional` row carrying the expiry.

The suite also pins ₹500/₹90/₹590, a 10% coupon case (prepaid 50000 + promo 5000,
charged still 59000 — a coupon never reduces what the customer paid, it adds spendable
value), and an IGST case with an identical total. The two packages the card sells are
pinned in `recharge-settle.test.js`, including ₹4000 → 10,000 credits (4,000 prepaid +
6,000 bonus at `couponBps 15000`, charged ₹4,720), which is the case that needs
`gst.MAX_BONUS_BPS`.

Two verified facts that make the shape safe rather than merely plausible:

- FlexPrice's own purchased-credit path splits the same way — the invoice carries
  `credits_to_add × conversion_rate` **plus** tax while the credit carries
  `CreditAmount` (`wallet.go:984`). Their structure agrees with our arithmetic.
- `external_id` is unique per `(tenant_id, environment_id, external_id)` among
  published customers, so `org_id` is a real primary key into their customer
  table, addressable on events, wallet create, meter-usage query and invoice list.

## 4. The two invoice shapes

This is the part that has to be exact, because an invoice in a tax system is a
legal document and in FlexPrice it is also a state machine with timers attached.

### Shape A — the recharge invoice (taxable, gross)

Created by FlexPrice's native top-up path or by us with the customer's rate
attached, representing **money collected**:

| Field | Value | Why |
|---|---|---|
| `invoice_type` | `ONE_OFF` | never a subscription; nothing may cancel or downgrade |
| `subtotal` / `total` / `amount_due` | **all three = `590.00` (gross)** | `total` is copied from the sent `subtotal` and their tax adds 0, so the taxable figure has to go in the line items, not the header — measured in Phase 1, see the note below |
| GST | **two line items**, CGST ₹45.00 + SGST ₹45.00, amounts produced by `gst.js` | *not* their tax engine — see the note under Shape B |
| `payment_status` | `SUCCEEDED` after the gateway confirms | statement of fact, not a receivable |
| wallet credit | **500 credits** (`credits_to_add: "500"`) | tax excluded; never the `amount` field, which divides by the wallet's `conversion_rate` |
| `metadata.wallet_transaction_id` | set *only* if FlexPrice is the sole creditor | see the trap below |

`POST /v1/invoices` also checks the document against itself before it accepts it:
`sum(line amounts)` must equal the sent `amount_due`, or the request is a 400. So
Shape A is one number stated three ways — ₹590 in the header, ₹590 across the
lines — and a half-written invoice cannot reach the customer's Zoho.

#### Shape A as built (2026-12-05)

The card's `credits-3500` offer, settled: Cashfree collects **₹2,360.00**
(₹2,000.00 taxable + CGST ₹180.00 + SGST ₹180.00) and `recharge-settle.js` lands
**3,500 credits** as two wallet rows. The document now written for that money:

```
POST /v1/invoices      idempotency_key: recharge:<orderId>:invoice
  invoice_type: ONE_OFF · billing_reason: MANUAL · invoice_status: FINALIZED
  currency: INR · customer_id: <the org's FlexPrice customer>
  subtotal = total = amount_due = "2360.00"
  line 1  "Credits package credits-3500"  "2000.00"   metadata fleet_gst=false,
          fleet_package_id, fleet_price_lookup_key=package-credits-3500
  line 2  "CGST @ 9%"                      "180.00"   fleet_price_lookup_key=gst-cgst-9
  line 3  "SGST @ 9%"                      "180.00"   fleet_price_lookup_key=gst-sgst-9
  total_tax: 0        metadata: auto_completed=true, fleet_order_id, fleet_org_id,
            subtotal_paise/gst_paise/collected_paise, fleet_customer_gst_registered,
            fleet_supplier_name, fleet_supplier_gstin, fleet_customer_gstin,
            fleet_place_of_supply, fleet_gst_basis, fleet_gst_assumed, fleet_gst_type
```

Interstate is ONE IGST line at 18% (`gst-igst-18`), because the lines are iterated from
`gst.quote.components` — the document never computes a split of its own. The call site is
`rechargeInvoiceBody` + `ensureRechargeInvoice` in `services/billing/src/recharge-settle.js`,
run as step 6b after the credit and best-effort: an invoice that throws leaves the order
`SETTLED`, the credits untouched, and the reason on `flexprice_settlement.invoiceError`,
because a re-run of `settle()` returns early on a settled order and a document can fail
where an org's cure cannot. `metadata.wallet_transaction_id` is never sent (§4 trap above);
`payment_status: SUCCEEDED` is reached only through `auto_completed`.

### Shape B — the statement invoice (zero-tax, used for the platform charge)

Represents **money already consumed**, so GST on it would be a second charge on
the same rupee:

| Field | Value | Why |
|---|---|---|
| `invoice_type` | `ONE_OFF` | |
| `billing_reason` | `MANUAL` | |
| `invoice_status` | **`FINALIZED` at creation** | the draft-finalization cron (`auto_finalize` defaults **true**) otherwise finalizes it *and attempts a payment* |
| `metadata.auto_completed` | **`"true"`** | the only supported way to land on `SUCCEEDED` with `amount_paid = amount_due`; the `payment_status`/`amount_paid` request fields are accepted and then **silently dropped** |
| tax | **none, and none possible** — their tax engine is not used | `sum(invoice.tax) == 0` holds on every invoice by construction |
| `subscription_id` | absent | every dunning workflow is subscription-scoped |
| balance movement | separate `MANUAL_BALANCE_DEBIT`, `idempotency_key: platform-charge:<org>:<YYYY-MM>` | the API has no invoice field on a debit, so the link lives in the debit's `metadata.invoice_id` |

### Why their tax engine is off the table

FlexPrice's tax is computed from the **customer's** auto-apply rate associations
(`internal/ee/service/tax.go:1094-1155`), and the per-supply switch that looks like
the right answer — `tax_treatment: exempt` — is a **customer field**
(`api/dto/customer.go:67`, read at `api/dto/taxassociation.go:197`), not an invoice
field. It is absent from `CreateInvoiceRequest`. So a customer cannot be taxable for
its recharge and exempt for its statements, which are the same customer.

The posture that survives is: **never attach a tax rate to our customers, and put
GST on the recharge invoice as two ordinary line items whose amounts `gst.js`
produced.** Then:

- `sum(invoice.tax) == 0` is true for every invoice in the system, so the Zoho-side
  assertion cannot be violated by an omission nobody noticed.
- "Tax computed in Node so exactly one number exists" is literally true rather than
  approximately true — there is no second computation to disagree with ours.
- The invoice renders the way an Indian tax invoice is expected to render: subtotal,
  CGST, SGST, total.
- `place_of_supply` and the GSTIN on their customer record become descriptive fields
  for Zoho, not inputs to arithmetic. That removes the two-sources-for-one-fact
  problem the plan flagged.

✅ This was probed twice, and the second probe corrected the first. Phase 0 read
`total "500"` from a document whose lines summed to ₹590 and concluded that
**price-less lines do not enter `total`**. Phase 1 probe C rebuilt the same
document four ways and the rule turned out to be simpler and different: **`total`
is copied from the sent `subtotal`**, and whether a line carries a `price_id` or a
`display_name` makes no difference at all (priced and labelled invoices were
byte-identical). The ₹500 Phase 0 saw was its own `subtotal: "500.00"`, not an
exclusion.

Three things follow, and each is now a rule rather than a preference:

- The header carries the **gross**: `subtotal == total == amount_due == 590.00`.
  Sending the taxable ₹500 there produces a ₹500 invoice and a customer who was
  charged ₹590.
- `invoice.total_tax` is **always 0 on our invoices and must never be read as the
  GST**. The ₹90 exists only in the two line amounts and in our own `gst.quote`
  payload. Anything that wants the tax figure reads ours.
- The catalog's `gst-cgst-9` / `gst-sgst-9` / `gst-igst-18` price objects are
  **rate-card metadata** — the record of what the rate was on the day an invoice
  was issued — not invoice arithmetic. Changing them changes nothing already
  issued. §12 of the findings doc has the four-corner table.

**The double-credit trap.** `UpdatePaymentStatus(…, SUCCEEDED)` on an invoice
carrying `metadata.wallet_transaction_id` credits the wallet *inside FlexPrice*
(`invoice.go:2749-2766`). The plan assumed the risk lived in an unsigned webhook;
it also lives in a call we might make ourselves. One creditor, asserted in code,
never configured per-deployment.

**What cannot fire, and that is now enumerable rather than hoped for:** no
`payment_retry` key or dunning schedule exists anywhere in their cron registry;
auto-cancellation is default-off *and* subscription-scoped; the overdue workflow
needs a gated-env subscription; `invoice.payment.overdue` is emitted only as a
side-effect of a summary read we would have to perform ourselves.
(`docs/FLEXPRICE_FINDINGS.md` §6b has the table with each gate's file:line.)

## 5. The gate, and the one thing it cannot be

`gate.js:71`'s `balancePaise > 0` cannot become "read the FlexPrice balance",
because **that number does not move as usage accrues**. Debits happen at
invoice-finalize, not at ingest: an org can consume all day and still show a full
prepaid balance. The gate must read
`GET /v1/wallets/:id/balance/real-time` — a *computed projection* returning
`real_time_credit_balance`, `current_period_usage`, `unpaid_invoices_amount`,
`is_cached_fallback` ✅ measured, item 12. **`credits_available_breakdown` is not on
that list on purpose** (the field exists in the DTO, but it silently disappears from
a 200 response on any wallet holding a `PURCHASED_CREDIT_BONUS` row — findings §7d),
so nothing may branch on it.

As built (Phase 3), the view exposes the balance, the derived state, and
`unpaid_invoices_amount` — **and no usage number**. `current_period_usage` answers
`"0"` for every wallet in the stack, including one a manual debit drove to −2900:
it is anchored to the current *invoice* cycle, which does not exist until usage
invoices are finalized. Nothing was harmed by reading it; it is simply not the
accrued-usage figure it sounds like, and a field with that name on an admission
view would be read that way. Accrued usage lives where it was measured — the meter
sum the outbox drain reads back (findings §14).

Three consequences:

- B5's cache is load-bearing, not an optimisation. 8 call sites in 6 modules hit
  the gate per run; the endpoint is computed at read time. ✅ Measured (item 12):
  p50 **5 ms**, p95 **17 ms**, max 17 ms with `is_cached_fallback false` — the 30 ms
  budget holds, with under 2× headroom at p95, which is exactly why it is
  stale-while-revalidate rather than a synchronous fetch per call site.
- `CONFIG.BILLING.sweepEnabled` cannot stay the gate switch, because the sweep
  debit it names is being deleted. → explicit
  `gatePolicy: enforced | off`, where `off` is a **named, logged,
  non-default** local-dev mode replacing today's silent fail-open. The boot
  invariant is zero-credential `npm start`. As built it is two values, not the
  three planned: `stale_ok` would have been a policy about *freshness*, and
  freshness is already the `stale`/`isCachedFallback` flags on the view, so a
  policy that also carried it would have said the same thing twice. The default
  follows the money source — `enforced` when FlexPrice is configured, `off`
  otherwise — and `BILLING_GATE_POLICY` overrides it by name; `reportBoot()`
  refuses `enforced` with no FlexPrice rather than opening a door that logs as
  shut.
- A balance **can** go negative, via exactly one path: `MANUAL_BALANCE_DEBIT`
  bypasses the insufficient-balance check (`wallet.go:2438-2448`). Usage never
  overdraws; the platform charge does. So the gate needs a third state beyond
  `> 0`, and the charge job needs a deliberate policy (recommendation: pre-check
  and skip with a log line, rather than bill an org into a negative number the UI
  has no vocabulary for).

## 6. Security rules, and the one that changed

Non-negotiable, inherited from the repo's egress model:

- The FlexPrice key mounts on `services/billing` + the billing job **only**.
  FlexPrice is *not* an egress route and *not* a vault secret, so
  `egress-secret-parity.test.js` must pass unchanged and no provider-key env
  fallback may be added to the proxy. Agents/actors/workloads never see it.
- Org identity is never client-asserted; it comes from `billing-access.js`, and the
  billing endpoint now verifies the caller that presents it (§6.1).
- Webhooks are **advisory only** — the non-Svix transport adds no signature at all.
- The UI renders FlexPrice-authored strings (invoice labels, coupon codes) with
  `el()` + `textContent`. **No `innerHTML`.**
- Never a `FLEXPRICE_ALLOW_INSECURE_DEFAULTS=true` boot outside local mode: it
  disables `validateCriticalSecrets` and `validateEncryptionKey` entirely, and the
  shipped `sk_local_flexprice_test_key` is a **super_admin** config-map key.

**What changed from the plan's assumption.** The plan feared the key was an
unscopeable company-wide *write* credential. Source says something narrower and
worse in a different direction:

- **Cross-tenant access is genuinely impossible** on every money path — and ✅
  measured, not just read: a scoped key writing against a *foreign* customer is
  refused **403**, while its own customer's event is accepted. Events have no tenant
  field in their DTO, wallet top-up/debit/balance fetch by scoped-ID first, invoices
  and ClickHouse meter usage carry `tenant_id` in the predicate.
  (`docs/FLEXPRICE_FINDINGS.md` §7 has the per-endpoint table and the probe output.)
- **But read RBAC is shadow-only.** Most read routes use `observe(...)` =
  `RequirePermission(..., Shadow())`, which logs a denial and *allows the
  request*. The narrowest useful role (`event_ingestor`, `event:write` only) can
  still read every wallet balance, invoice and meter usage inside its tenant —
  ✅ measured: an `event_ingestor` key read a production wallet balance at **200**.

Therefore: **two keys, not one** — the ingest plane (B3's outbox drain) and the
money plane (B1's client) get separate credentials. Be precise about what that
buys: it limits who can **write** money-shaped state, and it shrinks the blast radius
of a leaked ingest key to *read* exposure inside one tenant. **It is not a read
boundary, and must not be described as one** in the threat model. What actually
protects financials is that a FlexPrice read is never exposed to a browser:
read-scoping is enforced at our gateway, and the only legitimately per-customer
credential is their short-lived customer-portal session token.

Both plane keys must be **DB-minted** (`POST /v1/users` with
`type:"service_account"` + roles, then `POST /v1/secrets/api/keys` with
`type:"private_key"`), never the config-map key: that one is hard-coded
`super_admin` with a caller-chosen environment and therefore cannot be confined at
all. Environment-bound keys, by contrast, ignore a foreign `X-Environment-ID` —
confinement measured.

### 6.1 The trust boundary at the billing endpoint

The sentence above — "read-scoping is enforced at our gateway" — was true only as
long as nothing else could reach the billing service. It can: the `npm start`
topology, a VPC peer, a mis-widened Cloud Run IAM binding, an operator
port-forward. So the property is now held by the endpoint itself, in three places,
each with a test that names the other tenant:

1. **Who may name an org** — `services/billing/src/trusted-caller.js`. The
   gateway's `x-ai-fleet-billing-*` headers are honored only behind a proof:
   `x-internal-token` = `INTERNAL_API_TOKEN`, a Google OIDC ID token whose audience
   is this service and whose signer is in `BILLING_TRUSTED_SERVICE_ACCOUNTS`
   (`verifyPushToken`), or the local development profile (`AUTH_MODE=disabled`,
   refused in production by `config.js:194`) reached over a **loopback socket** —
   `socket.remoteAddress`, never `X-Forwarded-For`, because the gateway writes that
   header and trusting it would let any caller claim to be loopback. With no proof
   the request is *scoped*, not rejected: `CONFIG.BILLING.orgId`, `isAdmin: false`,
   `trusted: false`, and its org header ignored. `req.billingCaller` is then the
   only input a route body may use to pick an org (`callerOf`), so a router mounted
   without the middleware answers for the deployment org rather than re-deriving one
   from headers.
2. **Which org the upstream query addresses** — `guard()` in
   `services/billing/src/flexprice-reads.js` refuses before any network call
   (`reason: 'unscoped_caller'` / `'unscoped_org_id'`, HTTP 200 with null money, per
   §3's degraded contract), and `external_customer_id` / the wallet id stay
   server-derived. `POST /v1/events/usage` without a customer selector is the whole
   tenant's total, so it is also refused at the client
   (`FlexpriceScopeError`, `flexprice-client.js` rule 4) — an unscoped money query is
   unrepresentable at both layers.
3. **Whose wallet a stored id names** — `account.flexprice.walletId` is a cache, not
   an answer. `packages/shared-core/src/billing/wallet-scope.js` proves it against
   the org's own customer (`getCustomerByExternalId` → `listWalletsByCustomer` →
   membership) before any balance or ledger read, keyed by the *claim* so the first
   org to verify a wallet id never vouches for a second org holding the same id. A
   mismatch reads as `wallet_org_mismatch` and **suppresses the last-known-view
   fallback** — serving cached numbers there would print another tenant's money under
   this org's name. A 5xx or timeout is rethrown unchanged: FlexPrice being
   unreachable is not evidence of a cross-tenant record.

Cache partitions are `sha256(orgId)` prefixes rather than concatenated org ids, for
the same reason: the org id is the isolation key and `|` was the separator.

**Deploy consequence (fail-closed by design).** `INTERNAL_API_TOKEN` must be set on
both gateway and billing, and `BILLING_TRUSTED_CALLER_AUDIENCE` +
`BILLING_TRUSTED_SERVICE_ACCOUNTS` on billing in pubsub mode. Unset, every proxied
request loses trust and the Usage page degrades to `unscoped_caller` — which is the
correct failure, and `reportBoot` says so at startup (`billing_caller_trust_unconfigured`).
The gate's own policy line (`billing_gate_policy`) is unaffected.

Proof of the property, not of the code: `flexprice-reads-isolation.test.js` (an
unproven caller names another org and records **zero** FlexPrice calls; a proven one
has its selector on every call, including the N-call breakdown fan-out; two orgs on
one router never observe each other's figures) and `trusted-caller.test.js` (each
proof accepted, each forgery pinned).

**Measured against the local stack, not only the fake client.** Two provisioned orgs
(100 and 250 credits) and a third, unprovisioned UUID; the billing service run with
`AUTH_MODE=firebase`, because `AUTH_MODE=disabled` is the default and its loopback
proof would trust the very `curl` used to attack it:

| Request | Answer |
|---|---|
| no proof, naming org A | `degraded`, `unscoped_caller`, null money |
| wrong `x-internal-token`, naming org A | `degraded`, `unscoped_caller`, null money |
| proof, org A / proof, org B | 100.00 / 250.00 — each its own, `orgId` echoed |
| proof, unprovisioned UUID | `wallet_missing`, null money |
| proof, org id `A\|overview` | pinned to the deployment org, `unscoped_caller` (the id fails `ORG_ID_RE` before it can reach a cache key) |
| browser header `x-ai-fleet-billing-org-id: B` through the gateway | ignored — the gateway rebuilds its header object from `{}`, so the answer stayed A's |

`deploy/flexprice/.env` is read by the `scripts/flexprice-*` tools only; `npm start`
does not load it, so a local run that should talk to the kind install has to export
`FLEXPRICE_ENABLED`, `FLEXPRICE_BASE_URL`, `FLEXPRICE_ENVIRONMENT_ID`, the two plane
keys and `FLEXPRICE_SUPPLIER_STATE_CODE` (and `INTERNAL_API_TOKEN`, matching the
gateway, once `AUTH_MODE` is not `disabled`).


## 7. What Phase 1 deletes

No active users ⇒ deletion, not migration. No dual-write, no shadow gate, no kill
switch. The compensating control for losing the second ledger is the deterministic
money test — fixed events in, hand-computed paise out, zero tolerance.

`sweep.js:57-63` (the only debit path today) · `ledger.js`'s
`postEntry`/`refreshBalance`/`balanceFromLedger` money semantics and its ₹500 local
seed → FlexPrice promo grant · `gate.js`'s `balancePaise > 0` predicate and its
`sweepEnabled` coupling · `billingAccounts.balancePaise` as a *readable* balance ·
the `type:'recharge'` path in `billing-api.js:513-525` ·
`DEFAULT_ALERT_THRESHOLDS_PAISE` as local truth · `cost.js`'s local-balance
rendering.

`usageRecords` stays (outbox source + retention prune). `ledgerEntries` survives
only as a write-only developer journal — **nothing may read a money number from
it**.

These deletions are **explicitly blocked** pending the AGPL memo. Removing the
working money path while the replacement may be undeployable would leave the
product unable to bill at all.

**Status after Phase 2.** The `type:'recharge'` path in `verify-order` is gone —
every one-time credit now runs through `settle()` and the wallet, and nothing it
does touches `ledgerEntries`. Two items are still standing, on purpose:
`ledger.js`'s ₹500 local opening seed, because `gate.js` still reads
`balancePaise` and deleting the seed without moving the gate would lock everyone
out of a run (it goes in Phase 3 with the gate, which is the phase that replaces
it — the FlexPrice-side `FREE_CREDIT_GRANT` from Phase 1's provisioner already
exists, so no second funding source is being created); and the
`SUBSCRIPTION_PAYMENT_SUCCESS` mandate path, which is a *cashfree subscription*
credit with no quote and therefore no intent — the plan assigns the mandate spine
to Phase 6. The mandate path did get the two cheap fixes it was holding: replayed
events no longer double-credit, and its rupee conversion no longer goes through a
float.

**Status after Phase 3 — the list above is executed, and the grep gate holds it.**
`sweep.js` aggregates and prunes only (its balance debit is gone); `ledger.js`'s
money semantics went with its ₹500 local opening seed; `gate.js` reads the wallet
projection and no longer predicates on anything the store holds; and
`billingAccounts` carries no readable balance — the live proof is an account whose
keys are `createdAt, updatedAt, flexprice, id, orgId`. `ledgerEntries` is now what
the paragraph above says it must be: write-only.

The enforcement is `services/billing/src/balance-authority.test.js`, which scans the
tree and fails on any of: reading `account.balanceTokenCredits` (or any of its aliases),
calling `postEntry`/`refreshBalance`/`balanceFromLedger`/`currentBalanceTokenCredits`/
`maybeAutoRecharge`, calling `listLedgerEntries(` outside `store.js`, moving credits
outside the files allowed to (`flexprice-client.js`, `recharge-settle.js`,
`platform-charge-job.js`, `usage-debit-job.js`, and the four provisioning/spike scripts), a
`balancePaise`/`balanceTokenCredits` anywhere under `public/`, naming an event's
provenance tuple (`provider_cost`, `fx_rate_to_inr`, `inr_cost`) outside the files that
author or audit it, a credit surface declaring a second currency formatter or wrapping a
credit figure in `inr()`, or a reference to the deleted
`/api/billing/ledger` route. It covers `packages`,
`services`, `public`, `scripts`, `e2e` and `e2e-live` — the last two because a test
fixture that still claims the old money model teaches it to the next reader.

The allowlist carries **two debit authorities**, deliberately, and they are not the same
act. `platform-charge-job.js` debits one monthly **statement**, keyed on the billing period,
from an invoice total. `usage-debit-job.js` debits one **time window**, keyed on
`llm-usage:<org>:<start>--<end>`, from the `ai-llm-token-credits` meter sum the gateway
callback feeds. Both are idempotent on their own key, so a replayed tick cannot double-move
either. What makes the pair safe is not the list but the price: the credit line is provisioned
at ₹0, so exactly one of the two carries money at any moment — see §12's cutover note.

Still standing, on purpose: the Cashfree `SUBSCRIPTION_PAYMENT_SUCCESS` mandate
spine (Phase 6). It is the one credit path with no quote and therefore no intent,
and the compensating control is that it **charges nothing** — `auto-recharge-job.js`
answers "the mandate is not settled into the FlexPrice wallet" and alerts the org
instead of capturing a payment that would leave the tenant paid and still blocked.

## 8. Independent of all of this

> ✅ **Closed in Phase 2**, as planned. `verify-order` and both webhooks now go
> through `settle()`, which refuses an order that is not the caller's (403
> `order_not_mine`) and takes the amount from the persisted intent rather than from
> whatever the gateway reports. §11 has the live transcript of the refusal.

`verify-order` (`billing-api.js:488-536`) **was** a live cross-tenant credit-theft
hole: it took an arbitrary `orderId`, fetched it from Cashfree, and credited
**the caller's own org** with `order.order_amount`, with no ownership check; the
dedupe then scanned only the caller's ledger, so it could not even detect the
duplicate. The fix did not depend on FlexPrice and did not wait — `settle()`'s
ownership and amount assertions are ~10 lines, and they are what the replay and
cross-org checks in §11 exercise.

---

## 9. Runbook — local

**How to test the token-credit path specifically — the gate map, the live order of commands and
what each output proves — is [`BILLING_TEST_PLAN.md`](./BILLING_TEST_PLAN.md).** This section is
the operational runbook; that one is the verification checklist.

Everything below runs against Docker + the `kind-kind` cluster on this machine.
Nothing deploys to cloud in either phase.

### What exists today

```bash
npm run billing:flexprice:bootstrap  # A1 — checkout → secrets → build → up → verify
npm run billing:flexprice:spike      # A3 — 14 probes (pipeline-health first), prints + writes results.json
npm run billing:flexprice:inspect    # read back a wallet / balance / transactions / meter
npm run billing:flexprice:provision  # keys, meters, prices, GST prices, per-org customer+wallet
#   add the flags by hand: `--dry-run` projects without writing, `--org <id>` provisions a
#   tenant, and `--retire-rate-rows` parks the pre-2026-11 rate prices (§10) on a stack that
#   still carries them. It reads both plane keys from deploy/flexprice/.env — `npm start`
#   does not load that file, so `set -a; . deploy/flexprice/.env; set +a` first.
npm run billing:recharge:verify      # §11 — the recharge spine end to end, 53 checks
npm run billing:flexprice:down       # compose down -v (the -v matters: see §0.6)
npm run billing:metrics:check   # bash scripts/kind-metrics-install.sh
npm run billing:metrics:probe   # bash scripts/kind-otel-roundtrip.sh
npm test                        # includes the 4 unwired modules + money-flow.test.js
```

`billing:flexprice:bootstrap` is the one command the plan asked for: it generates
`deploy/flexprice/.env` (hex secrets, mode 600, nothing echoed), builds the image
from the pinned checkout, brings the stack up in the order the boot contract
requires, and ends with 11 assertions against the live API. It is idempotent, and
`--dry-run` rehearses without pretending. Topology: postgres + kafka + clickhouse +
temporal + redis + api/consumer/worker, plus `migrate` and `seed` one-shots;
**no** `full`/`minimal` profiles, because item 13 says Kafka and ClickHouse are
load-bearing (item 13's measured answer: 1.39 GiB, see §0.2).

`billing:metrics:check` is the guard for the two contracts billing depends on in
`otel-system`: the collector's `count` connectors still emit `substrate_*`, and
Prometheus's `keep` regex still admits them. It diffs the in-tree ConfigMap
snapshots against the cluster and **fails on drift** — silently counting nothing
is the failure mode this whole area has, and a silent failure deserves a check that
fails loudly. Modes: `--dry-run`, `--apply` (includes the rollout a mounted
ConfigMap needs), `--snapshot` (regenerate the in-tree copies from the cluster,
self-validating), `--report`.

`billing:metrics:probe` is the OTLP→collector→Prometheus→PromQL round trip. Run it
after `--apply`, and after any change to a metric name. The measured verdict worth
remembering: `agent_substrate_*` is **accepted** (HTTP 200, increments
`substrate_datapoints_total`) and then **dropped at scrape** by the `keep` regex —
accept ≠ ingest ≠ queryable, and that is the trap in this system.

### What Phase 0 still owes

Nothing in the stack: it comes up with one command and the four modules are tested.
What is owed is *decisions* — §13 — and the Phase 1 work itself, which the item-18
gate blocks.

Phase 1 has since been built and measured: the catalog is in §10, and the four
contract probes (A/B/C/D) are in `docs/FLEXPRICE_FINDINGS.md` §12. One Phase 0
reading did not survive probe C — the mechanism, not the outcome, changed; see §4.

Two compose traps found in source and easy to re-introduce:
`redis.cluster_mode` defaults to **true** (must be false against `redis:7-alpine`),
and `FLEXPRICE_DEPLOYMENT_MODE=local` **skips all config validation**, so a
successful local boot proves nothing about the api/consumer env you'd deploy.
Upstream's compose also volume-mounts `./internal/config`, so its containers read a
config *directory*; ours mounts nothing, which is why
`FLEXPRICE_RBAC_ROLES_CONFIG_PATH` has to be set explicitly — see §0.6.

Prometheus is deliberately **not** in that compose file: the cluster already runs
one, and Phase 0 extends its scrape config instead of standing up a second, so what
we validate locally is the thing that will run.

### Verifying a claim before repeating it

| Claim | How to check |
|---|---|
| a metric reaches Prometheus | `npm run billing:metrics:probe` — never trust the 200 |
| a name is still emitted | `npm run billing:metrics:check` |
| money math | `node --test packages/shared-core/src/billing/` |
| **the recharge spine, end to end** | `npm run billing:recharge:verify` — §11. The unit suites can only prove the refusals (`CONFIG` is a require-time snapshot), so this is the command that proves the ₹590 → 500-credit half against a live wallet |
| **the ingest pipeline actually works** | `npm run billing:flexprice:spike -- --only pipeline-health` — posts one event and requires it back through the meter. If this fails, every usage number below is a property of the compose stack, not of FlexPrice |
| a FlexPrice behaviour | the graded table in `docs/FLEXPRICE_FINDINGS.md` §9 (measured: ✅ / 🔴 / ◻, each citing its probe). If a claim is marked ◻ it was **not** probed and source reading is not evidence; re-run the spike rather than reasoning harder |

### Upgrade / ops posture (their side)

Forward-only in practice: dbmate requires a `-- migrate:down` section even when it
only explains why reversal is unsafe, no auto-rollback exists, and migrations run
*before* the new code rolls, so they must be additive and backward-compatible.
Code rollback is "a values flip, not an image rebuild"; schema stays migrated.
`lock_timeout=3s -c statement_timeout=0` in the apply wrapper is a deliberate fix
for a documented DDL-lock incident. Concurrency safety is deploy orchestration, not
in-repo advisory locks — which means **two app pods migrating at once is our
problem to avoid**, and the compose file must run migration as a one-shot.

### On GKE, from Terraform

The same stack, reconciled from state instead of from a workstation script:
`deploy/gcp/terraform-flexprice/` installs the identical upstream chart (same
pinned commit, same in-cluster Kafka/ClickHouse/Redis/Temporal, same
object names) into the existing `substrate-multitenant` cluster, and the
`flexprice_reconcile` job in `.github/workflows/deploy.yml` stages the chart and
builds the image from `deploy/flexprice/VERSION` — the latter only when an artifact
input moved, since a module-only reconcile plans against the image already running.
Postgres is the one store it does
**not** render: it dials `shared-stores/fleet-postgres`, the single metadata database
owned by `deploy/gcp/terraform-litellm` and shared with the LiteLLM proxy, which is
why that root applies first (its APPLY.md §1).

Two things about it are worth knowing before reading that module:

- **It is not the cutover.** `FLEXPRICE_ENABLED` on the billing service is
  `flexprice_enabled && flexprice_billing_cutover_enabled`, and the second one
  defaults to `false` (`deploy/gcp/terraform/variables.tf`). The stack can be
  built, probed and even published on a hostname while every deployment still
  bills the way it always did — §5's gate is unchanged by it, and
  `docs/FLEXPRICE_AGPL_MEMO.md` is still NOT CLEARED.
- **The chart we ship is patched**, in three documented ways (dependencies
  stripped, infra probe timings widened, global placement injected), because the
  probe timings have no values key and the node pool is tainted. The patched
  tree's sha256 and version are recorded in `deploy/flexprice/VERSION`, so
  "which templates ran" is a fact rather than a reconstruction.

Nothing here replaces the local path. `npm run billing:flexprice:bootstrap`
(compose) and `npm run billing:flexprice:helm` (kind) remain how the probes in
`docs/FLEXPRICE_FINDINGS.md` and the spike's `results.json` were produced, and
how they should be re-produced: they need no project, no credentials and no
state, and a finding that can only be demonstrated on cloud infrastructure is a
finding nobody can re-check.

Provisioning the catalog is still an operator command on either path:
`scripts/flexprice-provision.js` reads and writes
`deploy/flexprice/.env`, so it runs from a checkout and not from CI. The
`flexprice_reconcile` job therefore stops at `/health` plus the authenticated /
unauthenticated pair on `/v1/meters`, and says so in its summary rather than
minting keys nobody reviewed.

## 10. The catalog as provisioned

`npm run billing:flexprice:provision` is what created this, and re-running it is
what keeps it true: it reports `created / existing / failed` per resource and is
safe to run against a live stack (the dry run above wrote nothing and found 27
existing). Ids are not secret and are not stable across a teardown — after
`billing:flexprice:down` everything below is re-minted, so read them from the
provisioner or `billing:flexprice:inspect` rather than copying them into code.

**Two keys, two planes.** `FLEXPRICE_API_KEY_INGEST` (service account
`fleet ingest plane`, role `event_ingestor`) and `FLEXPRICE_API_KEY_MONEY`
(`fleet money plane`, `super_admin`). Both live in `deploy/flexprice/.env`, which
is not committed. What the split is proven to do (probe D) and what it is not
proven to do are different sentences — see §6 before describing it as a boundary.

**Meters** — all `SUM`, all `reset_usage: DAILY`, and **three of them share two event
names** because a deployed meter's aggregation cannot be repointed:

| Meter | event_name | aggregation field | Emitted by |
|---|---|---|---|
| `ai-llm-token-credits` | `ai.usage` | `token_credits` | **the live feed**: the LiteLLM cost callback, one event per gateway call (`fleet-local/deploy/litellm/flexprice_callback.py`, priced from `deploy/billing/credit-rates.yaml`) |
| `llm-token-credits` | `fleet.llm_cost` | `token_credits` | the outbox (`billing-outbox.js`) — still written, no longer what the money reads answer from |
| `llm-cost` | `fleet.llm_cost` | `cost_paise` | **nothing** — retired, kept published so the history it holds stays readable |
| `actor-compute` | `fleet.actor_compute` | `duration_seconds` | Phase 4 runner STOP |
| `deployment-minutes` | `fleet.deployment_minutes` | `minutes` | **nothing** (D8 — meter defined, no emitter; the UI renders it inert, not zero) |

The rename of the subunit (`paise` → token credits) therefore needed a NEW meter rather
than an edit, and so did the move of the writer (orchestrator outbox → gateway callback):
a window that straddles either boundary must be read from both. The integers are identical
across all three — nothing was rescaled — so a before/after comparison still means
something. `services/billing/src/flexprice-reads.js` resolves `AI_USAGE` (`billing-outbox.js`)
by NAME, so `fleet-local/deploy/flexprice/meters.json` and this provisioner publish the
identical string; a stack missing it reports the credit meter as unavailable rather than
showing a healthy customer with zero usage. On a fresh stack `llm-cost` is never created
(there is no history to preserve), and the provisioner says `retired / not created` rather
than inventing an empty meter.

**Prices** — attached to the `fleet-catalog` plan, all INR:

- `recharge-principal` — the package's taxable line (₹2,000 or ₹4,000 of value).
- `gst-cgst-9` / `gst-sgst-9` / `gst-igst-18` — rate-card metadata only. Probe C
  settled that the invoice total comes from the header, not from these
  (`§4`), so nothing may treat their presence as the reason a GST line was
  charged; and nothing may read `invoice.total_tax` as the GST amount, because it
  is always `0` on our invoices.
- `meter-ai-llm-token-credits` / `meter-llm-token-credits` / `meter-llm-cost` /
  `meter-actor-compute` / `meter-deployment-minutes` — usage prices, `USAGE`/`ARREAR`,
  **all at ₹0.00**.
  `actor-compute` is 0 per D4; the three LLM lines are 0 because the debit for a run is
  made from the usage record, priced by the YAML card (§1), so a non-zero per-unit price
  on any of them would bill the same usage a second time to any tenant attached to a
  subscription — and moving `meter-ai-llm-token-credits` off ₹0 IS the cutover decision,
  which has to be taken together with (or instead of) the per-run debit job, never beside it. `ensurePrice` converges the amount rather than reporting `existing`, which
  is what takes a stack that was minted at ₹0.01 down to ₹0.00; its metadata is merged,
  not replaced, so `fleet_meter` survives the PUT.
- `package-<card id>` — one `FIXED` line per purchasable package in
  `deploy/billing/credit-rates.yaml`, at the **taxable subtotal** (₹2,000 for `credits-3500`,
  not the ₹2,360 Cashfree collects; the `gst-*` rows stay the tax statement). Its metadata
  mirrors the card's offer (`fleet_package_credits`, `fleet_package_base_credits`,
  `fleet_package_bonus_credits`, `fleet_bonus_valid_days`, `fleet_coupon_bps`), so an invoice
  or an analytics query can name what was sold; a package retired in the card
  (`enabled: false`) is stamped `fleet_retired=true` rather than deleted. **This is a record,
  never the author** — the card is read to write it, and `settle()` prices a recharge from the
  frozen intent, so a stale or missing catalog line cannot change what a customer is charged
  (probe C is the reason: `price_id` on a line is decoration and the total comes from the
  header). **A recharge now also writes its Shape A invoice** (§4, "Shape A as built"):
  `settle()` step 6b posts one document per settled order at the collected gross, and it names
  the catalog by **lookup key in line metadata** — `fleet_price_lookup_key: package-credits-3500`,
  `gst-cgst-9`, `gst-sgst-9` or `gst-igst-18` — never by a resolved `priceId`. That is deliberate:
  reading the stack at settle time to find a price id would make an outage on their side a failure
  on our money path, and probe C measured the id changes nothing about the amount. Two `fleet_*`
  keys therefore join the reconciliation instead of being replaced by it: the per-recharge objects
  FlexPrice has are now the invoice, the customer row, and the two wallet credit rows, and
  `recharge-settle.js` stamps those with `fleet_package_id` too — `fleet_package_base_credits` on
  the `PURCHASED_CREDIT_DIRECT` row, `fleet_package_bonus_credits` on the expiring
  `FREE_CREDIT_GRANT` row. Group a recharge by the id, sum the two rows for the landed credits,
  and read the rupee from the intent or from the invoice header: a row states only the credit it
  granted, never the advertised total.
- `rate-<provider>-input` / `rate-<provider>-output` × 7 providers — **no longer
  created.** They were a copy of `pricing.js` × `USD_TO_INR` that nothing read, and their
  own comment said they were a record rather than the money path. The card at
  `deploy/billing/credit-rates.yaml` IS the money path now, so publishing a second copy of
  it into the one place an auditor looks is worse than publishing none. A stack
  provisioned before that move still carries them: `--retire-rate-rows` sets
  `metadata.fleet_retired=true`, drops the stale `fx_usd_inr`/`fx_captured_on` pair and
  **keeps the row** — the façade exposes no price delete, no probe established what one
  does to a price a subscription may still point at, and retiring is reversible when
  assuming is not. `scripts/flexprice-provision.test.js` runs a whole provisioning against
  a stub stack to hold that: the PUT bodies converge, and no request is a DELETE.

**Per-org** — `POST /v1/customers` with **flat** `address_*` fields (nested
`address` is accepted and dropped) then a `PRE_PAID` INR wallet with
`conversion_rate:'1'`. The local org `ota` exists so the gate has something to
read: `cust_01M77WCFMW6T54FYP70EMPZ7HA` / `wallet_01M77WCFN8WCQ8H1DKARS1DFD1`,
seeded with **500 free credits** as `FREE_CREDIT_GRANT` — never
`bonus_credits_to_add`, which silently breaks the credit-row breakdown.
`--org <id>` provisions another org; `FLEET_ORG_ID` does the same non-interactively.

The opening grant is the replacement for `ledger.js`'s deleted ₹500 local seed, so
it is the only way an org gets money without paying:

```bash
node scripts/flexprice-provision.js --org <orgId> --free-credit
node scripts/flexprice-inspect.js balance <walletId>     # → real_time_credit_balance 500
```

It reads the wallet before it writes one: a non-zero balance means **no grant**
(`openingCreditDecision`), so a second run cannot stack a second ₹500. The same
grant happens on its own for an org the org service reports as the free tier — the
`is_default` flag, never the name or a tag — and `--free-credit` is the deliberate
exception for when that answer is unavailable (no org service, id not a tenant
UUID, or the call failed). An org that needs money after that recharges (`§11`):
nothing in the app can hand an org credits any more, because `settle()` is the only
credit site and it requires a quoted, paid intent.

Two known pieces of litter, both intentional: probe B creates a dedicated meter
per run (`phase1-<run> probe-b`) because measuring float behaviour needs an
aggregation field nothing else uses, and probe D mints and **revokes** a key to
prove the money key cannot. Neither is part of the catalog; delete the meters if
the list bothers you, they are not referenced.

### The disabled tier ladder (`npm run billing:flexprice:tiers`)

`deploy/flexprice/plans-tiers.json` is a four-rung subscription ladder — Starter
₹999/1000 credits, Standard ₹1999/2000, Plus ₹4999/6000, Max ₹14999/20000, each with
a first-purchase bonus, a monthly renewal bonus, and a day-30 check-in grant — and
**nothing in the product reads it**. Production stays on
`Software Factory Usage - Payg`: `FLEXPRICE_PLAN_NAME` is unchanged, onboarding is
unchanged, and `scripts/flexprice-seed-tiers.js` creates no customer, no subscription
and no wallet, so a seeded tier has nobody to bill.

```bash
npm run billing:flexprice:tiers                     # dry run: prints the 35 rows it would write
npm run billing:flexprice:tiers -- --apply          # create them, all stamped fleet_disabled=true
npm run billing:flexprice:tiers -- --apply --tiers=plus
npm run billing:flexprice:tiers -- --apply --enable plus   # the only way the stamp comes off
```

Three things about it are worth knowing before reading the script:

- **`POST /v1/plans` has no status field** (verified against
  `docs.flexprice.io/api-reference/openapi.json`), so "disabled" is a metadata stamp
  plus the absence of a subscriber — not a flag FlexPrice enforces. `--enable <tier>`
  is the deliberate change, and it PUTs the whole metadata map because a PUT replaces
  it (`fleet_tier_monthly_inr` and friends would otherwise be dropped). A plain re-run after that
  never re-disables the tier: the row is found by `lookup_key` and reported `existing`, so the
  stack keeps whatever stamp it last was given and this file stays the catalog, not the state.
- **The two USAGE overage rows are not restated in the tier file.** The script reads
  them out of `fleet-local/deploy/flexprice/prices-plan.json` at run time and re-homes
  them under each plan, so a tier cannot drift to a different overage rate than PAYG
  charges. `scripts/flexprice-seed-tiers.test.js` asserts that equality; a meter the
  stack does not have aborts the run before it writes anything, because a USAGE row
  bound to nothing reads as zero usage forever.
- **The intro offer is a credit grant, not a discount**, and the feature ladder rides
  in plan metadata (`fleet_tier_limits`) unenforced — FlexPrice
  features/entitlements are created by no code in this repository, so gating on them
  belongs to the day a tier is switched on.

The same script publishes the COGS costsheet: `--apply-costs` requires **both**
`--cost-ai-inr-per-credit` and `--cost-actor-compute-inr-per-credit`, and either one missing
aborts the stage rather than publishing a half-costsheet. The rates are the operator's decision
and the script never defaults them. Nothing has to be deployed for the rows to count — the
Analytics cost figure is computed at read time over `meter_usage` by the newest published
costsheet, so it appears on the next reload (after a 5 minute cache) and covers usage already
recorded. `docs/FLEXPRICE_FINDINGS.md` §17 is the finding, including why the
`costsheetUsageTracking` Helm pair is not the lever.

## 11. The recharge spine — as built (Phase 2)

Four pieces, and one rule: **`services/billing/src/recharge-settle.js` is the only
code in this repository that adds spendable credit.**

```
POST /recharge            → quote only. Returns ₹500 + CGST ₹45 + SGST ₹45 = ₹590,
                            500 credits. Persists nothing, credits nothing.
POST /recharge/create-order  (also /cashfree/…, /razorpay/…)
                          → re-quotes, writes the `rechargeIntents` row (status
                            QUOTED), then asks the chosen gateway for an order.
POST /cashfree/verify-order · /razorpay/verify-order · /recharge/settle
POST /cashfree/webhook · /razorpay/webhook
                          → all five delegate to settle(), in that order:
                            intent exists → belongs to the caller's org → not
                            already settled → the GST recomputes to the intent's
                            own totals → the provider confirms the intent's
                            amount → credit `paiseToCredits(subtotalPaise)` →
                            read the wallet back → **6b the Shape A invoice for the
                            gross collected** → only then status SETTLED.
                            6b is best-effort and runs after the credit: a document
                            that fails is recorded on `flexprice_settlement.invoiceError`
                            and the order still settles, because the org's cure cannot
                            wait on an invoice and a re-run returns early on SETTLED.
```

**The GST registration is a declaration, not an empty string.** `paymentInfo.gstRegistered`
is `true` / `false` / `null`, and the PATCH refuses `true` without a GSTIN (`gstin_required`)
because a GSTIN's first two digits ARE the place of supply. The answer freezes onto the intent
(`gstRegistered`, `customerGstin`, `customerStateCode`), reaches both credit rows as
`fleet_customer_gst_registered` / `fleet_place_of_supply` / `fleet_gst_basis`, and is converged
onto the FlexPrice customer row by `updateCustomer` at settle — written from the same
`paymentInfo`, never read back into a price, and a failed convergence is a warn
(`flexprice_customer_not_converged`), never a refused settlement. `asked-and-declined` and
`never-asked` therefore stay different statements on the document: the UI asks on the recharge
panel (`public/js/views/cost.js`) and in Organization → Billing
(`public/js/views/organization.js`), and `gst.quote` reports which basis priced the order
(`placeOfSupply.basis`: `customer-gstin` or `supplier-state-default`, the latter always with
`assumed: true`).

`payment-providers.js` is the two adapters behind that seam (Cashfree takes rupees
as a decimal string, Razorpay takes integer paise; both are verified, neither is
allowed to define the price). `BILLING_ALLOW_MOCK_PAYMENTS` is read in exactly two
places — `settle()` and the create-order gate — and both read the same helper, so
a deployment cannot create mock orders in one place and refuse them in the other.

**Both live holes in §8 are closed by it.** `verify-order` credited the *caller's*
org for any `order_<org>_` id it could fetch; it now refuses with 403
`order_not_mine` before touching a wallet, and the org comes from the gateway's
`x-ai-fleet-billing-org-id` header, never from the request body. The webhook
credited any PAID order with no server-side amount check; it now settles the
*intent*, so the amount is the one this server quoted.

### Running it

```bash
npm run billing:recharge:verify        # 72 checks against the live stack, incl. §4b the invoice
npm run billing:recharge:verify -- --keep
```

It boots the real `services/billing/src/app.js` on an ephemeral loopback port with
a throwaway org id, drives the routes exactly as a browser and the gateway would,
and reads the money back out of FlexPrice rather than trusting its own responses.
It needs the stack up and provisioned (`billing:flexprice:bootstrap`,
`billing:flexprice:provision`) and reads both plane keys from
`deploy/flexprice/.env` — it never echoes one. No Cashfree or Razorpay credentials
are involved: the payment is the local mock (decision D1), so **what this proves is
the arithmetic, the ownership and the idempotency — not a real ₹590 capture**,
which stays Phase 7 item 5.

### Transcript (2026-11-12, FlexPrice v2.1.48, org `org-recharge-verify-mwdpe7v1`)

```
1. quote ₹500 (POST /recharge — quote only)
  [ok] settled:false — a quote credits nothing
  [ok] subtotal 50000p + gst 9000p = total 59000p
  [ok] total rendered as the decimal string "590.00"
  [ok] CGST 9% 4500p + SGST 9% 4500p
  [ok] credits = 500 = subtotal/100, never total/100   (total/100 would be 590)
  [ok] place of supply assumed from the supplier state (no GSTIN saved) — state=24 assumed=true

2. place of supply from the saved GSTIN (24=Gujarat supplier)
  [ok] intra-state GSTIN 24 → CGST+SGST, assumed:false, total still 59000p
  [ok] inter-state GSTIN 27 → one IGST 9000p, total unchanged at 59000p, credits=500
  [ok] a malformed GSTIN is refused at the write, not stored — 400 invalid_gstin
  [ok] a rejected GSTIN changes nothing — the previously saved 27 still prices the quote

3. Cashfree — create-order persists, verify-order settles
  [ok] create-order returns the mock checkout for an unconfigured gateway
  [ok] provider recorded as cashfree (org default) with environment named — env=sandbox
  [ok] create-order echoes the gross as "590.00", never a provider number
  [ok] intent persisted — QUOTED 50000/9000/59000/500 gstin=24AAACR1296F1Z5
  [ok] settlement reports 500 credits added, ₹590.00 collected
  [ok] collected == gst + prepaid×100 + promo×100  →  59000 = 9000 + 500×100 + 0×100
  [ok] wallet real_time_credit_balance is EXACTLY 500

4. replay the same order
  [ok] replay is accepted as already-processed, not re-charged
  [ok] balance still EXACTLY 500 after the replay
  [ok] exactly one credit row for the settled order

5. ownership and provenance refusals
  [ok] another org cannot settle my order — 403 order_not_mine
  [ok] an order id with no intent is refused — 404 intent_not_found
  [ok] a missing order id is refused — 400 missing_order_id
  [ok] a caller context with no admin role cannot mutate billing — 403 access_denied
  [ok] none of the refusals moved the balance

6. 10% coupon bonus on a ₹500 recharge
  [ok] coupon settle reports 500 paid + 50 bonus credits
  [ok] charged unchanged at ₹590.00 (the bonus is not a discount)
  [ok] balance is now 1,050   [ok] the bonus is a FREE_CREDIT_GRANT row, not a bonus field

7. Razorpay — second gateway, same settle()
  [ok] quote ₹1,000 → 18,000p GST → 118,000p total
  [ok] a bad Razorpay signature is refused before any credit — payment_signature_invalid
  [ok] the refused signature left the intent QUOTED
  [ok] razorpay verify-order settles — wallet balance is now 2,050 credits

8. credit-row proof
  [ok] three purchase rows totalling 2,000 credits — never 2,270 (₹590+₹590+₹1,180)
  [ok] every purchase row carries priority 1 and reason PURCHASED_CREDIT_DIRECT
  [ok] each row's idempotency key is the recharge order
  [ok] GST metadata on the row is the ₹90, recorded but never credited

9. the mock refusal (BILLING_ALLOW_MOCK_PAYMENTS=false)
  [ok] create-order with no gateway and no mock flag is refused — provider_not_configured
  [ok] the refusal wrote no intent   [ok] and left the balance at 2,050
```

The headline invariant, in one line of that output: `59000 = 9000 + 500×100`. ₹590
is collected, ₹90 of it is tax, 500 credits become spendable, and the identity
`collected = gst + prepaid×100 + promo×100` is asserted from the settled intent —
so a future change that credits the gross shows up as a failure here, not as an
invoice that quietly over-funds someone.

### Measured while proving it

* 🔴 **`GET /v1/customers/:id/wallets` answers a bare JSON array** — not the
  `{items}` envelope every search route uses. And it reports `currency: "inr"`
  lower-case. The first live run caught the consequence: `ensureWallet()` looked
  for `items`, found none, re-created the wallet, took the `409 already_exists`
  echo as the created resource, and then asked for the balance of wallet
  `undefined`. That is not a first-recharge bug — **every second recharge for the
  same org would fail.** Fixed at the client boundary (`flexprice-client.js`
  `rowsOf()`), with the casing fixed in `recharge-settle.js` and
  `scripts/flexprice-provision.js` too, and a refusal (`flexprice_wallet_unresolved`)
  for a wallet that still cannot be resolved, so the failure is a 502 with a
  sentence rather than a credit to `undefined`. Regression tests: the client's
  three-shape read, and `recharge-settle.test.js`'s "a second recharge for the
  same org reuses its wallet".
* A credit row is `type: "credit"` with `transaction_reason:
  "PURCHASED_CREDIT_DIRECT"`; the credited amount is `credit_amount` (string) and
  the remaining amount is `credits_available`. `idempotency_key` round-trips on
  the row, which is what makes a replay provably one row.
* `metadata` on the row carries `subtotal_paise`, `gst_paise`, `collected_paise`,
  `provider`, `fleet_order_id` — the GST is *recorded* next to the credit and is
  never part of it.
* `placeOfSupply` in a quote response is `{type, stateCode, supplierStateCode,
  assumed, basis}`. Nothing in the tree reads a nested `code` key.

### What Phase 2 deliberately did not finish

Recorded as deviations in `docs/BILLING_IMPLEMENTATION_PLAN.md` §Phase 2 outcome —
the unknown-location GST rule (supplier-state default + `assumed`, not IGST), the
`ledger.js` opening ₹500 seed left in place one phase longer (it is gone now: Phase 3
deleted the stored balance and the FlexPrice wallet is the only readable figure, and the
`FREE_CREDIT_GRANT` side of it was always there), and the Razorpay checkout-signature
check being conditional on the browser presenting one.

### Refunds: no code path, and a package makes the arithmetic wrong

There is no refund anywhere in this repo — the only mention is a comment at
`billing-api.js`, and Cashfree's own refund API is never called. That was a gap in
₹-denominated thinking; with fixed packages it is a gap with a specific wrong number in
it, so it is recorded here rather than left for the first support ticket to discover.

`credits-3500` charges ₹2,360 (₹2,000 of value + ₹360 GST) and lands 3,500 credits as two
rows: 2,000 prepaid, which is the taxable value, and 1,500 promotional with a 30-day
expiry. A refund of the gross ₹2,360 that removes only the prepaid row — the intuitive
reading, since that is "what they paid for" — leaves **1,500 free credits spendable on a
cancelled payment**. Removing all 3,500 is the other wrong answer: the customer paid
₹2,000 of value, so taking back the bonus they were granted on money they are being
refunded in full charges them for a gift. Neither is a decision to make under pressure.

What a refund has to be settled before it is written, in this order:

1. **Who decides.** Customer support operates refunds today (an out-of-band action
   against the Cashfree dashboard), so nothing here is wrong *yet* — but nothing here is
   audited either, and the credit removal is not currently anyone's step.
2. **Tax.** The ₹360 was collected and filed against the recharge's GSTIN. Refunding the
   gross without a credit note leaves the return stating tax on a supply that was undone
   (`§4`, and the Zoho invoice shape).
3. **Which rows.** Prepaid and promotional are separate credit rows with separate expiry;
   FlexPrice's own debit (`MANUAL_BALANCE_DEBIT`) draws by our policy order, not by row
   provenance, so a partial clawback cannot be expressed as one wallet call.
4. **Spend already made.** Credits are consumable, and 3,500 credits are frequently fewer
   than 3,500 by refund time. A negative balance is representable here — `debitWallet` is
   the one route that can push below zero, and the gate's `negative` state exists for
   exactly that — so a clawback larger than the remainder is possible and would pause the
   org's runners rather than fail.

## 12. The usage pipeline — as built (Phase 3)

Four pieces, and one rule: **a run never waits for billing, and billing never
believes a 202.**

```
recordUsage()  (usage.js)        writes the usage record AND one `billingOutbox`
                                 row. No network call on this path, ever.
        ↓  on the 5-minute billing tick
drainOnce()    (outbox-drain.js)  POST /v1/events/bulk ≤1000 rows, keyed
                                 ev:{org}:{run|recordId}:{meter} → rows go `sent`
        ↓  next pass
verify()       (outbox-drain.js)  POST /v1/events/usage/meter per org+meter over the
                                 window; equal ⇒ `verified`, else WARN + stay `sent`
        ↓  continuously, on demand
gate.js                           GET /v1/wallets/:id/balance/real-time behind a
                                 single-flight SWR cache (15 s TTL)
```

The three rules that make the pipeline honest, each measured rather than assumed:

- **`sent` is not `verified`.** A 202 from `eventsBulk` means Kafka took the batch;
  findings §3 shows it does not mean ClickHouse aggregated it, and an event whose
  `event_name` matches no meter — or whose property is spelled wrong — is stored,
  acknowledged, and contributes nothing *silently*. So the drain reads the number
  back out of the meter and only then marks the row, and the row that stays `sent`
  past 30 minutes is the standing alarm (`staleSent()`).
- **The window is the event's clock, not the drain's.** `occurredAt` is stamped at
  enqueue, so a backlog drained an hour late still meters into the hour it happened
  — otherwise the read-back disagrees with what was sent, which is exactly the drift
  the alarm is supposed to be able to see.
- **The gate reports money and nothing else.** `current_period_usage` is `"0"` on
  every wallet in the stack (findings §14), so the view carries the balance, the
  derived state (`available` / `exhausted` / `negative` / `unknown`),
  `unpaid_invoices_amount` and `gatePolicy`. Accrued usage lives on the meter.

`npm run billing:usage:verify` — 40 checks, `scripts/flexprice-usage-verify.js` —
proves the above end to end against the live stack: four runs → three rows (a BYOK
run queues nothing) → ₹35.50 hand-computed → meter reads exactly `3550` → the credit
balance has *not* moved → a blind double re-send does not move the meter → a typo'd
`event_name` complains and the row stays `sent` → a closed port leaves every row
`pending` with `attempts` at 1 and the usage records untouched → and with every
`FLEXPRICE_*` unset the fleet still boots, logging `gatePolicy=off`. Full read-back
transcript: `docs/FLEXPRICE_FINDINGS.md` §14.

**The first-party money paths are gone.** `sweep.js` no longer touches balances,
`ledger.js` keeps no money semantics and its ₹500 local opening seed is deleted (the
FlexPrice-side `FREE_CREDIT_GRANT` from §10 replaced it), `billingAccounts` holds no
readable balance, `USD_TO_INR` moved *into* the ingest path and its float arithmetic
replaced with the BigInt boundary, and `cost.js` renders only what the server
derived. What enforces that is §7's grep gate — `services/billing/src/balance-authority.test.js`,
7 checks over `packages`, `services`, `public`, `scripts`, `e2e` and `e2e-live`.

### What Phase 3 deliberately did differently

Recorded as deviations in `docs/BILLING_IMPLEMENTATION_PLAN.md` §Phase 3 outcome:
the drain lives at `packages/shared-core/src/billing/outbox-drain.js` rather than
`services/billing/src/` (the gateway and planner import it), the exit criterion is
the **meter sum** rather than the wallet balance (findings §2 — consumption does not
debit at ingest), the ingest outage is a **closed port** rather than a container
restart, `gate.js` carries no usage field, and `pricing.js usdToPaise` is decimal
arithmetic rather than the display-only helper D9 assumed it was.

### The per-window usage debit, and its cutover

`services/billing/src/usage-debit-job.js` is what makes a wallet actually fall on gateway
traffic, and therefore what makes the gate's `exhausted`/`negative` answer mean something.
Per org per tick it reads the `ai-llm-token-credits` meter for `(cursor, now − 5min]`,
converts token credits to wallet credits at 100:1, and posts one `debitWallet` keyed on that
window. The remainder below one credit is **carried**, not rounded away; an unreadable meter
skips the tick rather than billing zero; a 409 closes the window and carries the whole amount,
because the gate — not the job — is what stops an org earning more debt. The cursor, the carry
and the debit commit together, and `commitCursor` rewrites the whole `flexprice` subdoc because
`upsertBillingAccount` shallow-merges.

| Flag | Default | Meaning |
|---|---|---|
| `USAGE_DEBIT_ENABLED` | `false` | Shadow: compute and log `usage_debit_shadow`, never call the wallet. |
| `USAGE_DEBIT_LAG_MS` | `300000` | How far behind now a window ends, so batched event ingestion is not lost. |
| `USAGE_DEBIT_MAX_WINDOW_MS` | `604800000` | Largest single window; longer backlogs are walked in bounded steps. |
| `BILLING_JOB_DRY_RUN` / `--validate` | off | No wallet call **and** no cursor write, so the real run reads the same window. |

**The cutover is one decision, not two.** Under markup pricing the money carrier is
`ai-llm-token-credits`: one unit is one token credit, 100 of them are a credit (₹1), and the
figure comes from the gateway's own `cost_margin_config` spend or the rate card. The
₹83-per-USD `LLM Passthrough Cost (INR)` line that used to invoice the same tokens has been
retired from the seed (`scripts/seed-flexprice.sh`, `deploy/flexprice/meters.json`,
`prices-plan.json`), because at ₹83 per *credit* it would charge 8,300× what the tokens cost.
A stack that still has it live must retire it in the same release that enables
`USAGE_DEBIT_ENABLED` — that is the whole reason the job is shadow by default, and why
`meter-ai-llm-token-credits` is provisioned at ₹0: the shadow log lines are what you diff
against the invoice you are about to replace. `scripts/flexprice-usage-verify.js` step 9 holds
that mechanically — the dry-run derivation must reproduce the rate card's figure, no
`llm-usage:` transaction may exist while the pass is a shadow, exactly one meter sums
`token_credits`, and no meter prices `gateway_spend_credits` or the retired `reported_cost`.
Taking the cutover means both halves: move `meter-ai-llm-token-credits` off ₹0, and set
`usage_debit_enabled = true` — then re-run the verifier and watch the wallet fall.

**The passthrough line was not the only double-charge.** Measured live on the local stack,
eight meters aggregate `ai.usage`, and six of the seven legacy ones carry a non-zero price:
`LLM Input/Output Tokens (untagged)` and `LLM Passthrough Cost (untagged)` (filter
`tagged=false`), plus `MCP Tokens`, `Skill Tokens`, `Planning Input/Output Tokens`
(`tag_mcp` / `tag_skill` / `tag_planning`). An untagged run is therefore priced by the
passthrough line *and* the untagged token pair today, and would be priced a third time by the
credit debit; a tagged run would be priced by its tag meters *and* the credit debit. Because
`meter-ai-llm-token-credits` carries no `filters`, it sums every `ai.usage` event — so the
retire list at cutover is **all** priced `ai.usage` meters, not the one ₹83 row. Step 9
enumerates them from `GET /v1/meters` rather than trusting the passthrough name alone, and
fails the check if the credit debit is live while any of them is still priced.

Until an org is enabled, its first tick only **seeds** the cursor, so no historical window is
ever retro-billed.

### Phase 5 operating runbook

**Monthly platform statement.** Run `npm run billing:platform:charge -- --validate`
first, then run without `--validate`. Each organization uses two deterministic keys:
`platform-charge-invoice:<org>:<YYYY-MM>` and
`platform-charge:<org>:<YYYY-MM>`. The job requires at least 3000 credits before it
creates anything, recovers a finalized statement by exact invoice-key search, reads
the balance again, then debits exactly 3000 credits. A retry recovers the same invoice
and FlexPrice's duplicate debit is success. It never calls an invoice-payment route,
so the statement cannot credit the wallet back.

**Expiry assertion.** `npm run billing:expiry:check` searches positive credit rows
whose expiry is before now. Rows older than `CREDIT_EXPIRY_GRACE_MS` are reported as
unresolved Temporal materialization; the job does not expire, debit, or repair them.
`npm run billing:phase5:verify` is the local destructive fixture: because FlexPrice
rejects grants whose expiry is already in the past, it grants a near-future promo,
waits past expiry, proves prepaid supplies the debit, then waits for
`CREDIT_EXPIRED`. v2.1.48 intentionally has a two-hour settlement grace plus a
15-minute schedule; the default verifier bound is therefore 140 minutes and the
assertion job's default observation grace is three hours. A missing or stalled
Temporal is a failed check, never fabricated as success.

**Standing reconciliation.** Every billing tick runs actor settlement, drains the
outbox, then emits one report per organization. `delta` compares LiteLLM with
`managedPaise + customerNotionalPaise`; `flexprice_delta` compares the `llm-cost`
meter with `costPaise`, because BYOK events are zero-valued in FlexPrice. Each side
has its own availability and verdict. `platform_unavailable` or
`flexprice_unavailable` means unknown, never zero; no reconciliation path writes a
correction or touches wallet money.

**Zoho contract.** `npm run billing:zoho:contract` validates recorded Probe C and
runs `TestFleetGrossGSTInvoiceContract` in a temporary detached worktree at the exact
`deploy/flexprice/VERSION` commit. It proves that the native connector maps three
lines (₹500 + ₹45 + ₹45), total ₹590, and adds no line-level tax override without any
OAuth credential or network request. It does **not** prove Zoho-side item setup or
acceptance. Before launch, an operator must configure the native connector and verify
a real Zoho invoice remains ₹590 with no extra tax.

**Upgrade and key rotation.** Keep the FlexPrice ref and full commit in
`deploy/flexprice/VERSION` together; upgrades must rerun Phase 1 probes, the Phase 5
live verifier, and the fake Zoho contract before changing the pin. Rotate the ingest
and money credentials independently: stop the affected writer, mint a replacement
with the same plane role, update only `FLEXPRICE_API_KEY_INGEST` or
`FLEXPRICE_API_KEY_MONEY`, verify that plane, then revoke the old key. Never merge the
two credentials, print them, or commit `deploy/flexprice/.env`; the split limits write
capability and is not a read boundary.

### The credit-exhaustion flag on the organization row

A debit that the wallet refuses (`409 overdrawn`) writes a fact nobody can re-derive
from a balance read: `Organization.billing_status = 'defunct'`. The org row is the
single authority for it — the two literals live in
`services/org/app/models/organization.py:BILLING_STATUSES`, and
`packages/shared-core/src/billing/org-status.js` is asserted equal to that tuple by
test rather than restated. `active` and `defunct` are not a fund state:
`fundState` is what the wallet says right now, the flag is the money decision that was
taken and must survive the wallet read failing.

| Concern | Where it is enforced | Reads |
|---|---|---|
| New workspace, personal project, environment retry | org service `require_solvent_org` → `402 funds_unavailable` | the row, in-process |
| Sandbox creation | provisioner `handler.js` via the gate | flag + balance (it mounts `INTERNAL_API_TOKEN`) |
| Scheduled ticks | gate `scheduledCallsDisabled` | flag + balance |
| Runs enqueued/submitted | orchestrator `agent.js` `refuseUnfunded`, gateway admission | balance; the flag only where a token exists |
| Login, reads, the billing page, **refill** | never gated | — |

The run-gate row is deliberately partial: `deploy/gcp/pipeline-infra.test.js` requires
that the orchestrator's *app* container mounts no secret value, so `INTERNAL_API_TOKEN`
lives on its egress-proxy sidecar only, and `org-status` reports "unconfigured" there —
one warning, no request, no flag. A defunct org whose balance also reads exhausted is
refused by the balance; what the flag adds at those two sites is the machine-readable
`code: 'org_defunct'` telling an operator the refusal is persisted rather than transient.
Enforcement of the flag itself stays with the two processes that can read the row.

Failure directions are asymmetric on purpose:

- **Flag unreadable** (no token, timeout, 5xx) → the previous cached value is kept and
  marked stale, and a never-read flag is *not* defunct. An org-service outage must not
  stop every solvent customer's runs.
- **Unknown literal, missing row, `404`** → `active`. The writer can only send the two
  literals; a value from an older deployment is not a reason to refuse.
- **Fresh solvent balance with the flag still set** → runs are allowed, and the gate
  logs `billing_org_status_flag_conflict` once. A flag that outranked its own cure would
  be a lockout: only a settled recharge (`recharge-settle.js` →
  `PATCH /internal/orgs/{id}/billing_status`) clears it, so a top-up that arrives by any
  other path leaves `defunct` on the row while the money is already there.

### Cloud deployment and rollout

FlexPrice is an external HTTPS endpoint. Terraform creates the secret containers
`flexprice-api-key-ingest` and `flexprice-api-key-money` (readable by `billing-sa`
only) and never their values. The billing service and five Cloud Run Jobs share one
FlexPrice env map (`BILLING_GATE_POLICY=enforced`, `FLEXPRICE_DEPLOYMENT_MODE=production`):

| Job | Entrypoint | Default schedule |
|---|---|---|
| `billing-auto-recharge` | `auto-recharge-job.js` | `0 * * * *` |
| `billing-platform-charge` | `platform-charge-job.js` | `0 2 1 * *` |
| `billing-credit-expiry` | `credit-expiry-job.js` | `15 * * * *` |
| `billing-usage-debit` | `usage-debit-job.js` | `*/30 * * * *` |
| `billing-reconcile` | `reconcile-gateway-spend.js` | `30 3 * * *` |

Cloud Scheduler calls `jobs/<name>:run` directly as `billing-scheduler-sa`
(`run.invoker` on each Job only). `/pubsub/billing-tick` now runs only the usage
sweep, actor-session sweep and outbox drain — it moves no money, and the debit is a Job
precisely so its cadence is an operator variable rather than a tick. Locally, run a Job with
`npm run job:<recharge|platform-charge|credit-expiry|usage-debit|reconcile> -w @software-factory/billing`.

1. Add each key: `printf '%s' "$KEY" | gcloud secrets versions add flexprice-api-key-ingest --data-file=-`
   (same for `-money`). The deploy fails closed until both have an enabled version.
2. Set the repository variables `FLEXPRICE_BASE_URL` (https), `FLEXPRICE_ENVIRONMENT_ID`
   (UUID) and `FLEXPRICE_SUPPLIER_STATE_CODE` (01–37).
3. Merge; the workflow runs fmt, validate, `plan -out`, then applies that plan.
4. Execute each Job once: `gcloud run jobs execute <name> --region <region> --wait`
   (platform charge first with `--args=services/billing/src/platform-charge-job.js,--validate`),
   then watch one cycle of each schedule in the logs.

**Rollback:** pause the schedulers (`gcloud scheduler jobs pause <name>-tick`) or
redeploy the previous revision. Never weaken the gate policy and never delete the
secret containers.

## 13. Decisions still needed from you

1. **AGPL** — the memo's five options with a recommendation. Nothing else here is
   actionable until this is chosen; I am not treating "probably fine" as an answer.
   The self-hosted platform now has a real staging deployment path
   (`deploy/gcp/terraform-flexprice`, reconciled by the `flexprice_reconcile` job),
   which changes what "waiting" costs — an environment can be built, probed and
   broken without anyone's money moving, because
   `flexprice_billing_cutover_enabled` is a separate switch and it is off. The
   decision above is still the one that moves a tenant.
2. **Negative balances** — pre-check and skip the platform charge for an org with
   no credits, or bill it and let the balance go negative (§5)?
3. **Where the low-balance alert lives** — their `wallet.credit_balance.dropped`
   event could retire `DEFAULT_ALERT_THRESHOLDS_PAISE`, and the precondition is met:
   ✅ the threshold is set **per wallet by us** at creation (`api/dto/wallet.go:64`),
   not gated by an `internal/ee` entitlement. ◻ What is still unknown is *when* they
   fire it — no alert consumer was minted by the spike. So the decision is only
   "do we let FlexPrice notify, or keep our own threshold-and-mail" — and keeping ours
   is the safe default until that is measured.
4. ~~GST as line items depends on price-less invoice lines.~~ ✅ **Settled twice —
   and the second settling reversed the first.** Phase 0 measured that an invoice
   whose lines sum to ₹590 reports `total "590"` and concluded *priced* lines were
   what made that true. Phase 1 probe C re-ran it with the header held constant and
   found the truth is elsewhere: `total` is **copied from the sent `subtotal`**, and
   `price_id` on a line is decoration (priced and labelled lines came out identical).
   So the ₹500-taxable header comes back ₹500 no matter how the lines are built.
   The conclusion for us is unchanged and now better founded: the ₹590 is ours to
   compute and render (`gst.js`), no UI may label a FlexPrice `total` as "amount
   charged", and Phase 2 sends `subtotal == total == amount_due ==` the **gross**.
   What did change is that the GST lines' ₹45 each are a disclosure for Zoho rather
   than the source of the total. §12 of the findings doc has the probe.
5. **Do you want pod-level infra visibility at all.** Billing does not need it
   (duration model). If you want it in the same panel for capacity conversations,
   kube-state-metrics + node-exporter is the OpenCost-shaped addition this plan
   declined, and §6 of `docs/SUBSTRATE_METRICS.md` is where it would stop being a
   skip.
6. **The ₹/hour for `standard-1v1g`** (plan item 27) — the tier name is decided and
   the price lives in FlexPrice, but the number is yours. Nothing else in Phase 0
   waits on it; the `compute-pricing.js` fixture's expected paise does.
7. **The drawn-source column on the Usage page** — 🔴 FlexPrice reports **no**
   per-line-item source attribution (a 700 draw across two credit rows wrote a single
   debit row). Either we derive the column from the credit rows' remaining-balance
   deltas, or we drop it and show promo/prepaid balances separately. Deriving is
   honest but is arithmetic on someone else's rows; dropping loses a column the plan
   promised.
8. **Auto-recharge on a Cashfree mandate — charge it, or keep refusing.** Since
   Phase 3 the job **does not charge**: a mandate payment has no quote and therefore
   no `rechargeIntents` row, and `settle()` — the only code that may credit — refuses
   an order it never quoted. Charging anyway would take money and leave the org
   blocked, which is the worst available outcome, so the job alerts the org instead
   (`rechargeIsNotChargeable`: "the mandate is not settled into the FlexPrice
   wallet"). The decision is the shape of the replacement: mint an intent at
   mandate-charge time (the org's saved amount + GST + place of supply, quoted by the
   same `gst.quote` as a manual recharge) and let `settle()` credit it, or retire the
   mandate and keep recharges manual. The first is Phase 6's assignment; the second
   is a product decision nothing in the code can make.
9. **Who is the price author for the credit card.** The debit now comes from the
   gateway's marked-up cost map (`cost_margin_config`), while
   `deploy/billing/credit-rates.yaml` still carries hand-written model rows that were
   measured against an *un*marked map and have since drifted from it (−91% to +283%
   across the priced models). Two ways out, and only one price author at the end:
   (a) re-base every card row to `map × 100` and keep the card as the published
   catalog only, or (b) debit the cloud from the gateway's `response_cost` and let the
   card rows stand as marketing prices with no money attached. (a) is recommended — it
   is what makes "one credit price author" true instead of aspirational. Until it is
   chosen, the ±25% card↔map parity assertion is *not* written: it belongs in
   `fleet-local/scripts/verify-e2e.sh` against the running `/model/info` (the cost map
   lives inside the digest-pinned image, so a CI check would be comparing a file to a
   copy of itself), and a gate that fails on a decision nobody took is noise.
10. **A webhook receiver, eventually.** This release has none: `usage-debit` pulls the
    meter on a schedule and `reconcile-gateway-spend` compares the two series, so a
    FlexPrice `wallet.*` event is advisory only, per §5. Nothing may move an amount off
    a webhook until a receiver exists with signature verification, an idempotency key,
    and a store of what it already applied. That is a phase of its own, not a flag.
    - ◻ **A receiver is not merely unwritten — a destination cannot currently be
      configured.** `flexprice/infrastructure/helm/flexprice/values.yaml` carries
      `webhook.tenants: {}`, and `templates/app/configmap.yaml` renders the `webhook:`
      block **without `tenants`**. That ConfigMap is itself gated on
      `{{- if not .Values.env }}`, and both deployments set `.Values.env`, so it never
      renders at all: config comes from the image's baked `config.yaml` plus explicit
      `FLEXPRICE_*` env vars, and no `FLEXPRICE_WEBHOOK*` key exists anywhere in the
      repo. `GET /v1/webhooks` 404s (`docs/FLEXPRICE_FINDINGS.md`), so there is no CRUD
      path either. Building the enforcement service before this is settled buys a
      receiver nothing can reach.
    - ◻ **The signature half of the requirement above cannot be met at this pin.**
      The non-Svix transport is a plain POST carrying static configured headers and no
      HMAC, and `svixConfig.enabled` is `false` — so "signature verification" has no
      implementation to write. Any receiver would have to authenticate on a shared
      secret in the destination's static headers plus a NetworkPolicy, and must not
      claim HMAC in its docs.
    - ◻ **`wallet.alert` is not an event name this build emits.** The confirmed names
      are `wallet.transaction.created`, `wallet.credit_balance.dropped|recovered`,
      `wallet.ongoing_balance.dropped` and `feature.wallet_balance.alert`; whether a
      wallet crossing zero emits anything was never probed, and
      `walletAlertPushEnabled` is `false`. The spend alert the upstream integration
      notes actually name is `subscription.spend.threshold_reached`
      (`SpendAlertEvent`, `internal/webhook/dto/alert.go`), driven by `alert_settings`
      on the plan — an *invoice-spend* threshold, not a wallet balance, so it fires on
      the period's accrued cost rather than on the number this gate blocks.
    - ◻ **Both enforcement shapes already exist as upstream examples, and the pull half is now
      built.** `flexprice/docs/litellm/enforce-receiver.py` (webhook → `/key/update` /
      `/key/block`) and `flexprice/docs/litellm/sync-budgets.sh` (cron pull-sync →
      `/key/update`) are the push and pull halves of the same design. The pull half is the one
      that survives the destination blocker above — enforcement lag equals the run interval, no
      receiver, no signature, no always-on service.
      **Two claims this bullet made were wrong, corrected here rather than quietly kept.**
      (a) *"this fleet has no workload that holds `LITELLM_MASTER_KEY`"* — it does: the fleet-local
      control plane reads it (`fleet-local/apps/control-plane/src/config.ts:187`, via
      `Secret/fleet-bff-env`) and already spends it on `/key/delete`, `/key/update` and
      `/team/delete`, and the proxy's own `Secret/litellm-masterkey` is the chart's copy of the
      same value. The credential was never the blocker. A second consumer of that one Secret adds
      no new key home and no second rotation path — the standing rule is about *agent* containers,
      and no agent or actor environment receives it. (b) *"A `max_budget` writer would be a second
      author"* — true of `sync-budgets.sh`'s `/key/update`, and the reason this design does not use
      it: `/team/block` flips its own `blocked` boolean and leaves `max_budget` untouched, so
      `defaultProjectBudgetCredits` remains the sole author of budgets and "what do we restore on
      recharge" is a question with no answer to invent. What the pre-call gate below still buys is
      the fast path: a refusal inside the routed call, which no scheduled reconcile can replace.
    - ◻ **A pre-call gate now exists and needs none of the above.**
      `fleet-local/deploy/litellm/usage_guardrail.py` reads the org's wallet state from
      `GET /internal/usage-gate/:orgId` on the in-cluster control-plane leg before the
      request is routed, and blocks an `exhausted` or `negative` org without a provider
      call. It ships `USAGE_GUARDRAIL_ENABLED=false` / `MODE=shadow`, defaults to
      failing **open** on an unreadable balance, and blocks on the org taken from the
      **virtual key**, never from a request header — a caller-supplied
      `x-fleet-org-id` would otherwise let an exhausted tenant present a funded org.
      It does not consult `Organization.billing_status`: `fleet-local` has no client
      for `services/org`'s billing-context route, so a `defunct` org is not yet folded
      into this gate the way `gate.js` folds it in. It is also org-scoped rather than
      team-scoped, because the wallet is: FlexPrice bills the organisation as the only
      customer, so `project_id` rides in the decision record for attribution and plays no
      part in the verdict. Per-team limits remain LiteLLM's native `max_budget`, which
      `onboarding/steps/{limits,key,project}.ts` already set on org, team and key.
11. **The recharge invoice is built and has two open dependencies** (§4 "Shape A as built").
    Neither is a code decision, and both are why the document is written but not yet *proven*:
    - ◻ **The supplier block is unset on any deployment that has not set it.** Terraform now
      plumbs `FLEXPRICE_SUPPLIER_GSTIN` / `FLEXPRICE_SUPPLIER_NAME` beside
      `FLEXPRICE_SUPPLIER_STATE_CODE` (`deploy.yml` passes both to plan and apply, and the
      GSTIN's first two digits MUST equal the state code — `validateForBoot` refuses the
      service at boot otherwise). For this product the pair is **27 · `27ABGCA7851D1ZN` ·
      Archagentix Private Limited**, and `FLEXPRICE_SUPPLIER_STATE_CODE` is still `""` in the
      repository variables, so every invoice is written with `fleet_supplier_gstin` absent and
      the place of supply assumed. Setting the three variables is the operator step; nothing
      in the code guesses the supplier.
    - ◻ **`auto_completed` on a gross, multi-line document has never been observed live.**
      It is proven for the zero-tax single-line statement (`docs/FLEXPRICE_FINDINGS.md` item
      14, `platform-charge-job.js`); probe C recorded `payment_status` without asserting it.
      `scripts/flexprice-recharge-verify.js` §4b is that first assertion. If it reports
      `invoiceUnpaid`, the document is PENDING and honest — the fix is *not*
      `PUT /v1/invoices/:id/payment`, which credits the wallet a second time (rule 3 in
      `packages/shared-core/src/billing/flexprice-client.js`). A recharge whose invoice could
      not be written stays unwritten: `settle()` returns early on a SETTLED order, so the gap
      is visible in `flexprice_settlement.invoiceError` and closed by a backfill script, not
      by a retry.
    - **Zoho is out of scope for this change.** No sync, no new push: the earlier push to
      FlexPrice plus this invoice is the record. The GST lines' rupees remain a disclosure for
      whoever reads the document, never a figure FlexPrice computed (§4, and item 4 above).
12. **Enforcement: do we write the block onto LiteLLM, and when?** The mechanism is now built as
    its own service — `services/flexprice-litellm-sync` (in-cluster install:
    `fleet-local/scripts/60-flexprice-litellm-sync.sh`; hosted: the `flexprice_sync_*` variables in
    `deploy/gcp/terraform/flexprice_sync_service.tf`). It is a reconcile, not a webhook: each pass
    asks Flexprice which orgs are out of money, asks LiteLLM which teams *it* blocked, and moves
    `/team/block` / `/team/unblock` on the project teams (team_id = project_id, verbatim). What is
    left to decide is only the mode, and the mode is a business statement about cutting a paying
    customer off.

    **Why it holds no state of its own** — no table, no column, no mirrored id — is the design, not
    an omission. Every fact is read from the system that already owns it: the balance from
    Flexprice's `real_time_credit_balance`, org→projects from the control plane's existing
    `projects` rows, org lifecycle from `orgs.status`, and *"is this blocked, and did we block it"*
    from LiteLLM's own team row (`blocked` + a `metadata.fleet_block_reason` marker). That is what
    makes an event-less system recoverable: LiteLLM's team list **is** the index of what the service
    did, so a recharge needs no observer and a crashed pass needs no repair. A shadow table would
    have been a third copy of a fact that can go stale in exactly one way that matters — saying
    "we blocked this" after a human unblocked it.

    Three consequences the operator has to live with, all of them why this item is open:
    - ◻ **`metadata` becomes load-bearing state in a system this repo does not own.** An operator
      editing a team in the LiteLLM UI can erase the marker, and then a future block looks
      foreign (never lifted) or a foreign block looks ours. `GET /admin/state` surfaces
      `blocked_teams` vs `foreign_blocked` for exactly this reason; it is a reconciliation tool,
      not a guarantee.
    - ◻ **There is no self-service recharge on fleet-local** (verified: no recharge route, no UI,
      no `billing_status` column, no balance poller). A blocked org exits only when a human credits
      Flexprice and a later pass reads positive — so `enforce` should ship alongside a top-up path,
      not ahead of one.
    - ◻ **Two independent answers to "may this org spend" now exist**: this service and
      `fleet-local/deploy/litellm/usage_guardrail.py`, with no shared code — the thing
      `fleet-local/apps/control-plane/src/routes/internal.ts:96-103` warns about. They share the
      four-state vocabulary, the same authoritative number, and the same
      "a failed read writes nothing" rule, so they can disagree about *timing* (the guardrail is
      instant, the block is one tick away) but not about *meaning*. Keeping that true is the
      maintenance contract; the day one of them starts caching a verdict, it stops holding.
