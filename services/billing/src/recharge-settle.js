'use strict';

/**
 * The recharge settlement path — the only code in this repository that may add
 * spendable credit.
 *
 * Every earlier path failed the same way: the number to credit was taken from
 * whatever the caller presented (a browser-quoted order id, a webhook amount), so
 * one org could credit itself and one forged payload could set its own price.
 * `settle()` inverts that. The intent, written at quote time, is the authority;
 * the provider is asked to confirm the intent, never to define it; and FlexPrice
 * is asked to confirm the credit it applied. In order:
 *
 *   1. the intent exists;
 *   2. it belongs to the caller's org (the org comes from the gateway header, so
 *      it is never a value the client chose);
 *   3. it has not been settled — `QUOTED → SETTLED` happens once;
 *   4. the GST recomputes to the totals the intent carries — a quote that cannot
 *      be reproduced from its own inputs is not a quote we agreed to;
 *   5. the provider says PAID for exactly `totalPaise` (₹2,360 for a ₹2,000 package);
 *   6. the wallet is credited `tokenCreditsToCredits(subtotalPaise)` — the *subtotal*,
 *      so the ₹360 GST never becomes spendable — plus the package's bonus as a
 *      separate expiring promotional row unless its window has already closed, and
 *      the read-back agrees;
 *   7. the collected gross is stated once as a Shape A invoice (`docs/BILLING_FLEXPRICE.md`
 *      §4) so FlexPrice's invoices/analytics name the package, the price and the supplier.
 *      Best-effort, after the credit: a document can fail, the org's cure cannot.
 *
 * Nothing here reads `deploy/billing/credit-rates.yaml`. The card is what a customer
 * is SHOWN; the intent is what they AGREED to. Consulting the card at settlement
 * would let an operator edit or retire a package mid-flight and either reprice a
 * payment already collected or strand a paid order with no credit. That is why
 * `packageId`, `couponBps` and `bonusValidDays` are frozen onto the intent, and why
 * `bonus_drift` re-derives from those inputs instead of re-resolving the offer.
 *
 * Two gates are deliberately here rather than in the adapters:
 *
 *   - `BILLING_ALLOW_MOCK_PAYMENTS` is read ONLY in this file. An unconfigured
 *     Cashfree client answers `getOrder` with a fabricated PAID/₹100
 *     (`cashfree-client.js:246-254`); that is a dev affordance, not a payment, so
 *     without the flag it is refused with `mock_payment_not_accepted`. With it,
 *     the *intent* is still the amount authority — the mock's ₹100 is never used.
 *   - `FLEXPRICE_ENABLED` must be on. There is no dual-write fallback (decision
 *     D5): a settlement that could not reach the wallet is a failure to settle,
 *     not a reason to credit the old first-party balance.
 */

const { CONFIG } = require('@software-factory/shared-core/config');
const store = require('@software-factory/shared-core/store');
const log = require('@software-factory/shared-core/logger');
const gst = require('@software-factory/shared-core/billing/gst');
const credits = require('@software-factory/shared-core/billing/credits');
const moneyWire = require('@software-factory/shared-core/billing/money-wire');
const { createFlexpriceClient } = require('@software-factory/shared-core/billing/flexprice-client');
const providers = require('./payment-providers');

const CURRENCY = 'INR';
// Credit rows FlexPrice draws on by `priority`: promotional (0) before purchased (1).
const PRIORITY_PURCHASED = 1;

class SettleError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'SettleError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function allowsMockPayments(env = process.env) {
  return String(env.BILLING_ALLOW_MOCK_PAYMENTS || '').trim().toLowerCase() === 'true';
}

/**
 * Re-derive the quote from the intent's own inputs. The intent's `gstPaise` /
 * `totalPaise` are what the customer was shown; this recomputes them from
 * subtotal + coupon + place of supply, and a disagreement is a bug or tampering,
 * not a rounding difference.
 */
function requote(intent, flexpriceConfig) {
  const supplierStateCode = intent.supplierStateCode || (flexpriceConfig && flexpriceConfig.supplierStateCode) || '';
  if (!supplierStateCode) {
    throw new SettleError(503, 'supplier_state_not_configured',
      'FLEXPRICE_SUPPLIER_STATE_CODE is not set, so the GST on this recharge cannot be recomputed.');
  }
  const inputs = { subtotalPaise: intent.subtotalPaise, supplierStateCode };
  if (intent.couponBps) inputs.couponBps = intent.couponBps;
  if (intent.customerGstin) inputs.customerGstin = intent.customerGstin;
  if (intent.customerStateCode) inputs.customerStateCode = intent.customerStateCode;
  try {
    return gst.quote(inputs);
  } catch (err) {
    throw new SettleError(400, 'quote_invalid', `This recharge can no longer be quoted: ${err.message}`);
  }
}

function wholeCredits(tokenCredits, label) {
  try {
    return moneyWire.tokenCreditsToCredits(tokenCredits);
  } catch (err) {
    throw new SettleError(400, 'not_whole_credit',
      `${label} must be a whole number of credits (1 credit = ₹1 = 100 token credits): ${err.message}`);
  }
}

async function readCredits(client, walletId) {
  let balance;
  try {
    balance = await client.walletRealTimeBalance(walletId);
  } catch (err) {
    throw new SettleError(502, 'flexprice_balance_unreadable',
      `FlexPrice did not return the wallet balance: ${err.message}`);
  }
  const creditBalance = Number(balance && balance.realTimeCreditBalance);
  if (!Number.isFinite(creditBalance)) {
    throw new SettleError(502, 'flexprice_balance_unreadable',
      `FlexPrice returned no realTimeCreditBalance for wallet ${walletId}.`);
  }
  return { credits: creditBalance, raw: balance };
}

/**
 * Flat `address*` fields, never the nested `billing_address` — the nested form is
 * accepted at 201 and silently drops every field, and the state in it is what
 * decides CGST/SGST vs IGST on the invoice FlexPrice later renders. `metadata`
 * keys stay snake_case because that map is FlexPrice's pass-through store, not a
 * modeled object.
 */
function customerBody(orgId, paymentInfo = {}) {
  const address = paymentInfo.address || {};
  const body = {
    externalId: orgId,
    name: paymentInfo.billingName || orgId,
    addressLine1: String(address.line1 || 'Not provided').slice(0, 120),
    addressCity: String(address.city || 'Not provided').slice(0, 60),
    addressState: String(address.state || 'Not provided').slice(0, 60),
    addressPostalCode: String(address.postalCode || '').slice(0, 20),
    addressCountry: String(address.country || 'IN').slice(0, 10),
    metadata: {
      fleet_org_id: orgId,
      gstin: String(paymentInfo.taxId || ''),
      // The customer row has to carry the declaration, not just the number: an empty
      // `gstin` cannot distinguish "we asked and they are not registered" from "nobody
      // asked", and their own tax associations read this record.
      gstin_registered: gstRegistered({
        customerGstin: paymentInfo.taxId,
        gstRegistered: paymentInfo.gstRegistered,
      }),
    },
  };
  return body;
}

/**
 * The update projection of `customerBody`: the same fields, less the create-only
 * identity. Derived rather than restated, so a row cannot say one thing after a create
 * and another after an update.
 */
function customerUpdateBody(orgId, paymentInfo = {}) {
  const body = customerBody(orgId, paymentInfo);
  delete body.externalId;
  return body;
}

/**
 * The fields of `customerBody` the stored row disagrees with, or `[]` when it agrees.
 *
 * `name` is compared because `customerBody` falls back to the bare org id when Billing
 * Information was never filled in, and the revenue report renders that row as "Unknown".
 * A metadata-only diff could see a row it had written itself and still call it converged,
 * so the placeholder stuck forever. An empty `billingName` is deliberately NOT drift: the
 * row already carries the placeholder, and writing it back would PUT a customer on every
 * recharge for no change.
 *
 * The address fields are absent from the *detection* on purpose. They default to
 * 'Not provided', so a row written before those defaults existed can never match one, and
 * any difference the read model normalises (a trimmed city, a null postal code) would
 * report stale forever. They still converge, because the write below sends the full
 * `customerUpdateBody` whenever anything else disagrees.
 */
function staleCustomerFields(customer, orgId, paymentInfo = {}) {
  const stale = [];
  const wantName = String(paymentInfo.billingName || '').trim();
  if (wantName && wantName !== String(customer.name ?? '').trim()) stale.push('name');
  if (customer.metadata && typeof customer.metadata === 'object') {
    const want = customerBody(orgId, paymentInfo).metadata;
    for (const key of Object.keys(want)) {
      if (String(customer.metadata[key] ?? '') !== want[key]) stale.push(key);
    }
  }
  return stale;
}

/**
 * The org's INR prepaid wallet, creating the customer and wallet if the cache on
 * the billing account has been lost. `conversionRate` is asserted rather than
 * assumed: probe A measured that `credits_to_add` is denominated in credits, so a
 * rate other than 1 would silently change what those credits are *worth*.
 */
async function ensureWallet({ client, orgId, account, storeImpl, now, logImpl = log }) {
  const paymentInfo = (account && account.paymentInfo) || {};
  const cached = (account && account.flexprice) || {};
  const found = await (async () => {
    let customer = null;
    try {
      customer = await client.getCustomerByExternalId(orgId);
    } catch (err) {
      if (err.status !== 404) {
        throw new SettleError(502, 'flexprice_customer_unreadable', `FlexPrice customer lookup failed: ${err.message}`);
      }
    }
    if (!customer || !customer.id) {
      // `|| {}` and not the default parameter: an org that has never opened the
      // billing page has no account document at all, and `account && account.paymentInfo`
      // is then `null` — which a `= {}` default does not replace.
      customer = await client.createCustomer(customerBody(orgId, paymentInfo));
      if (!customer || !customer.id) {
        throw new SettleError(502, 'flexprice_customer_uncreated', 'FlexPrice accepted no customer for this org.');
      }
    } else {
      // The customer row is what their tax associations and any later document read, so a
      // declaration made after the first settle has to reach it. Written FROM paymentInfo,
      // never the reverse — and only when the row actually disagrees, so a settle does not
      // PUT a customer on every recharge. Best-effort: this is the money path, and a stale
      // description on the customer row must not refuse the credit that pays for it.
      const stale = staleCustomerFields(customer, orgId, paymentInfo);
      if (stale.length) {
        try {
          await client.updateCustomer(orgId, customerUpdateBody(orgId, paymentInfo));
        } catch (err) {
          logImpl.warn('flexprice_customer_not_converged', {
            orgId, stale: stale.join(','), error: String(err && err.message ? err.message : err).slice(0, 200),
          });
        }
      }
    }
    const listed = await client.listWalletsByCustomer(customer.id);
    // `currency` comes back lowercase ('inr') from the route, so the comparison
    // is case-insensitive by necessity, not by taste.
    let wallet = (listed.items || []).find(
      (w) => String(w.currency || '').toUpperCase() === CURRENCY
        && String(w.walletType || '').toUpperCase() === 'PRE_PAID',
    );
    if (!wallet) {
      wallet = await client.createWallet({
        externalCustomerId: orgId,
        currency: CURRENCY,
        walletType: 'PRE_PAID',
        description: `${(account && account.paymentInfo && account.paymentInfo.billingName) || orgId} wallet`,
        conversionRate: '1',
      });
    }
    if (!wallet || !wallet.id) {
      // Never carry an absent id into the credit call: a wallet we did not resolve
      // means the money has nowhere to go, and the 404 from
      // `/v1/wallets/undefined/...` would read as a FlexPrice outage.
      throw new SettleError(502, 'flexprice_wallet_unresolved',
        `FlexPrice gave no INR prepaid wallet for ${orgId}, so this recharge has nowhere to be credited.`);
    }
    return { customerId: customer.id, wallet };
  })();

  const rate = String(found.wallet.conversionRate == null ? '1' : found.wallet.conversionRate);
  if (Number(rate) !== 1) {
    throw new SettleError(500, 'wallet_conversion_rate',
      `Wallet ${found.wallet.id} has conversionRate ${rate}, not 1: 1 credit is not ₹1 here, so this recharge would credit the wrong value.`);
  }
  // The ids are cached, not invented: the next recharge (and the Phase 3 gate)
  // reads them from the account instead of walking the customer API again.
  storeImpl.upsertBillingAccount(orgId, {
    flexprice: { customerId: found.customerId, walletId: found.wallet.id, conversionRate: rate, cachedAt: now() },
  });
  return { customerId: found.customerId, walletId: found.wallet.id };
}

/**
 * The three-state answer to "is this customer registered for GST", as one rule.
 *
 * A saved GSTIN is the proof (it was shape-validated when it was written), an explicit
 * `false` is the org's own declaration that it is not registered, and anything else is
 * "nobody asked" — which on a tax document is NOT the same statement as "not
 * registered". Today the two collapse into `metadata.gstin = ''` on the customer row, so
 * an invoice cannot say which of the three it assumed.
 */
function gstRegistered(intent) {
  if (intent.customerGstin) return 'true';
  return intent.gstRegistered === false ? 'false' : 'unknown';
}

/**
 * The Shape A recharge invoice: one number stated four ways
 * (`docs/BILLING_FLEXPRICE.md` §4, measured by probe C).
 *
 * `subtotal == total == amountDue == gross`, and the gross also equals the sum of the
 * line amounts — FlexPrice validates that against itself and 400s otherwise. The header
 * carries the GROSS because `total` is copied from the sent `subtotal` and their tax
 * engine adds nothing: sending the taxable ₹2,000 there would issue a ₹2,000 invoice for
 * ₹2,360 collected. So the GST travels as ordinary line items from `gst.quote.components`
 * (never their tax associations, never a hardcoded CGST+SGST pair — an interstate order is
 * ONE IGST line), and `invoice.total_tax` is always 0 on our documents and must never be
 * read as the tax figure.
 *
 * `auto_completed: "true"` is the only supported route to `payment_status: SUCCEEDED`.
 * `wallet_transaction_id` is absent on purpose: FlexPrice credits a wallet carrying it
 * (`invoice.go:2749-2766`), and the credit already came from `topUpWallet` — that pair is
 * the double-credit loop. The package is named by `fleet_price_lookup_key`, not a resolved
 * `priceId`, because probe C measured priced and labelled lines as byte-identical documents
 * and `settle()` must not read the stack to learn what a customer bought.
 *
 * Every metadata value is a string, and an unknown is omitted rather than written `null`:
 * `CreateInvoiceRequest$outboundSchema` types metadata as `record<string,string>`, so a null
 * is refused locally and the whole document fails.
 */
function rechargeInvoiceBody({ key, intent, quote, customerId, supplier = {} } = {}) {
  const gross = moneyWire.decimalFromPaise(intent.totalPaise);
  const pos = quote.placeOfSupply || {};
  const packageId = intent.packageId || null;

  const metadata = {
    auto_completed: 'true',
    fleet_order_id: key,
    fleet_org_id: intent.orgId,
    // Same three paise figures the credit rows carry, so a wallet row and its document
    // reconcile without a second arithmetic path.
    subtotal_paise: String(intent.subtotalPaise),
    gst_paise: String(intent.gstPaise),
    collected_paise: String(intent.totalPaise),
    fleet_customer_gst_registered: gstRegistered(intent),
    fleet_supplier_state_code: supplier.stateCode || '',
  };
  if (intent.provider) metadata.fleet_provider = String(intent.provider);
  if (packageId) {
    metadata.fleet_package_id = packageId;
    metadata.fleet_price_lookup_key = `package-${packageId}`;
  }
  if (supplier.name) metadata.fleet_supplier_name = supplier.name;
  if (supplier.gstin) metadata.fleet_supplier_gstin = supplier.gstin;
  if (intent.customerGstin) metadata.fleet_customer_gstin = String(intent.customerGstin);
  if (pos.stateCode) metadata.fleet_place_of_supply = String(pos.stateCode);
  if (pos.basis) metadata.fleet_gst_basis = String(pos.basis);
  if (pos.assumed != null) metadata.fleet_gst_assumed = String(Boolean(pos.assumed));
  // An empty string here would be a lie by omission: the header states a split whose
  // reason is not in the document.
  if (pos.type) metadata.fleet_gst_type = String(pos.type);

  const baseLine = {
    displayName: packageId ? `Credits package ${packageId}` : 'Software Factory wallet credits',
    quantity: '1',
    amount: moneyWire.decimalFromPaise(intent.subtotalPaise),
    metadata: { fleet_gst: 'false' },
  };
  if (packageId) {
    baseLine.metadata.fleet_package_id = packageId;
    baseLine.metadata.fleet_price_lookup_key = `package-${packageId}`;
  }
  // `rateBps / 100` is the percent: 900 → 9, 1800 → 18. The catalog rows this key points
  // at are named the same way, and they are a rate card (what the rate was the day the
  // invoice issued), not arithmetic — changing them changes nothing already issued.
  const taxLines = (quote.components || []).map((c) => ({
    displayName: `${c.name} @ ${c.rateBps / 100}%`,
    quantity: '1',
    amount: moneyWire.decimalFromPaise(c.paise),
    metadata: {
      fleet_gst: 'true',
      fleet_gst_rate_bps: String(c.rateBps),
      fleet_price_lookup_key: `gst-${String(c.name).toLowerCase()}-${c.rateBps / 100}`,
    },
  }));

  const description = [
    supplier.name,
    supplier.gstin ? `GSTIN ${supplier.gstin}` : null,
    packageId ? `Credits package ${packageId}` : 'Wallet credits',
  ].filter(Boolean).join(' · ');

  const body = {
    customerId,
    invoiceType: 'ONE_OFF',
    billingReason: 'MANUAL',
    // FINALIZED at creation: the draft-finalization cron (`auto_finalize` defaults true)
    // otherwise finalizes it AND attempts a payment.
    invoiceStatus: 'FINALIZED',
    currency: CURRENCY,
    subtotal: gross,
    total: gross,
    amountDue: gross,
    lineItems: [baseLine, ...taxLines],
    metadata,
  };
  if (description) body.description = description;
  return body;
}

/** The document's own idempotency key — distinct from the credit's `recharge:<key>`. */
function rechargeInvoiceKey(key) {
  return `recharge:${key}:invoice`;
}

async function findRechargeInvoice(client, idemKey) {
  const out = await client.searchInvoices({
    filters: [{
      field: 'idempotency_key',
      operator: 'eq',
      dataType: 'string',
      value: { string: idemKey },
    }],
    limit: 2,
  });
  const rows = (out && out.items) || [];
  if (rows.length > 1) throw new Error(`multiple invoices found for idempotency key ${idemKey}`);
  return rows[0] || null;
}

/**
 * Write the recharge invoice once, and return its identity.
 *
 * Search-then-create, then recover the id by search when the create answers
 * `{ alreadyExists: true }` with no body (`flexprice-sdk.js:265-266`) — the same shape
 * `platform-charge-job.js:60-78` proves against the live stack. Throws on anything else;
 * the CALLER decides that a missing document must not undo a settled payment.
 */
async function ensureRechargeInvoice({ client, key, body }) {
  const idemKey = rechargeInvoiceKey(key);
  const existing = await findRechargeInvoice(client, idemKey);
  if (existing) {
    return { invoiceId: existing.id || null, invoiceNumber: existing.invoiceNumber || null, created: false };
  }
  const created = await client.createInvoice(body, { idempotencyKey: idemKey });
  if (created && created.id) {
    return { invoiceId: created.id, invoiceNumber: created.invoiceNumber || null, created: true };
  }
  if (!created || !created.alreadyExists) {
    throw new Error('FlexPrice accepted no recharge invoice id');
  }
  const raced = await findRechargeInvoice(client, idemKey);
  if (!raced || !raced.id) throw new Error('recharge invoice replay could not recover its invoice id');
  return { invoiceId: raced.id, invoiceNumber: raced.invoiceNumber || null, created: false };
}

/**
 * Settle one recharge intent.
 *
 * @param {object} args
 * @param {string} args.orderId      the intent id (`order_<org>_<ts>`)
 * @param {string} [args.orgId]      the caller's org — required from a browser
 *                                   route; omitted only by the webhook, where the
 *                                   provider signature is the authority and the
 *                                   org comes from the intent itself.
 * @param {string} [args.actor]      who/what triggered it, for the audit log
 * @param {object} [deps]            test seams: store, providerSet, flexpriceClient,
 *                                   flexpriceConfig, env, now
 * @returns {object} { status, orderId, credits, balanceCredits, mock, ... }
 */
async function settle({ orderId, orgId: callerOrgId, actor = 'unknown' } = {}, deps = {}) {
  const storeImpl = deps.store || store;
  const providerSet = deps.providers || providers;
  const flexpriceConfig = deps.flexpriceConfig || CONFIG.FLEXPRICE;
  const env = deps.env || process.env;
  const now = deps.now || (() => new Date().toISOString());
  const logImpl = deps.log || log;
  const gateImpl = deps.gate || require('@software-factory/shared-core/billing/gate');
  const orgStatusImpl = deps.orgStatus || require('@software-factory/shared-core/billing/org-status');

  const key = String(orderId || '').trim();
  if (!key) throw new SettleError(400, 'missing_order_id', 'orderId is required.');

  // 1 + 2: exists, and is the caller's.
  const intent = storeImpl.getRechargeIntent(key);
  if (!intent) {
    throw new SettleError(404, 'intent_not_found',
      `No recharge intent for ${key}. Only an order this server quoted can be settled.`);
  }
  if (callerOrgId && intent.orgId !== callerOrgId) {
    logImpl.warn('recharge_settle_cross_org', { orderId: key, ownerOrgId: intent.orgId, callerOrgId, actor });
    throw new SettleError(403, 'order_not_mine',
      'That order belongs to a different organization.');
  }
  const orgId = intent.orgId;

  // 3: once, and only forward.
  if (intent.status === 'SETTLED') {
    const landed = intent.flexprice_settlement || {};
    return {
      status: 'already_processed',
      orderId: key,
      orgId,
      provider: intent.provider,
      packageId: intent.packageId || null,
      subtotalPaise: intent.subtotalPaise,
      gstPaise: intent.gstPaise,
      totalPaise: intent.totalPaise,
      creditCount: intent.creditCount,
      // What the wallet actually received, not what was offered: a bonus that had
      // already expired was skipped the first time, and a replay must not hand it
      // back as though it had landed.
      promoCredits: landed.promoCredits || 0,
      bonusSkipped: landed.bonusSkipped || null,
      promoExpiresAt: intent.promoExpiresAt || null,
      settledAt: intent.settledAt || null,
    };
  }
  if (intent.status !== 'QUOTED') {
    throw new SettleError(409, 'intent_not_settleable', `Intent is ${intent.status}, not QUOTED.`);
  }

  // 4: the money re-derives, or the settlement stops.
  const quote = requote(intent, flexpriceConfig);
  if (quote.gstPaise !== intent.gstPaise || quote.totalPaise !== intent.totalPaise) {
    throw new SettleError(500, 'quote_drift',
      `This order was quoted at ₹${moneyWire.decimalFromPaise(intent.totalPaise)} (tax ₹${moneyWire.decimalFromPaise(intent.gstPaise)}), which no longer recomputes to ₹${moneyWire.decimalFromPaise(quote.totalPaise)} (tax ₹${moneyWire.decimalFromPaise(quote.gstPaise)}). Nothing was credited.`,
      { intent, quote: { gstPaise: quote.gstPaise, totalPaise: quote.totalPaise } });
  }
  // The third money number on an order, and until packages existed the only one
  // nobody compared: a subtotal that re-derives exactly while the advertised bonus
  // does not is a customer being handed a different offer than the one the invoice
  // discloses. `couponBps` is frozen with the rest of the intent, so this can only
  // fire if the bonus arithmetic itself changed under a live order.
  if ((quote.bonusTokenCredits || 0) !== (intent.bonusTokenCredits || 0)) {
    throw new SettleError(500, 'bonus_drift',
      `This order was quoted with ${moneyWire.creditsFromTokenCredits(intent.bonusTokenCredits || 0)} bonus credits, which no longer re-derives to ${moneyWire.creditsFromTokenCredits(quote.bonusTokenCredits || 0)}. Nothing was credited.`,
      {
        orderId: key,
        intentBonusTokenCredits: intent.bonusTokenCredits || 0,
        quoteBonusTokenCredits: quote.bonusTokenCredits || 0,
      });
  }

  const crediting = credits.topUpCrediting({ quote, expiresAt: intent.promoExpiresAt || null });
  const prepaidCredits = wholeCredits(crediting.prepaidTokenCredits, 'the recharge amount');
  const offeredPromoCredits = wholeCredits(crediting.promoTokenCredits, 'the coupon bonus');
  // The bonus window belongs to the offer, not to the org forever: someone who
  // completes a checkout a month after quoting gets the credits they paid for and
  // not the expired promo. The prepaid half still credits — that money was
  // collected, and refusing to release it would turn a lapsed offer into a refund.
  const bonusExpired = offeredPromoCredits > 0 && Boolean(intent.promoExpiresAt)
    && Date.parse(intent.promoExpiresAt) <= Date.parse(now());
  const promoCredits = bonusExpired ? 0 : offeredPromoCredits;
  const bonusSkipped = bonusExpired ? 'expired' : null;
  if (intent.creditCount != null && intent.creditCount !== prepaidCredits) {
    throw new SettleError(500, 'credit_count_drift',
      `The intent records ${intent.creditCount} credits but ₹${moneyWire.decimalFromPaise(intent.subtotalPaise)} is ${prepaidCredits} credits.`);
  }
  // Before any write: the number about to be credited must not be the taxed total.
  credits.assertNoTaxCredited({ amountTokenCredits: crediting.prepaidTokenCredits, quote });

  if (!flexpriceConfig.enabled) {
    throw new SettleError(503, 'flexprice_disabled',
      'FlexPrice is disabled on this deployment, so there is no wallet to credit. Nothing was credited; re-run once FLEXPRICE_ENABLED is set.');
  }

  // 5: the provider confirms the intent's gross.
  const adapter = providerSet.providerFor(intent.provider, { env });
  let verification;
  if (adapter.isConfigured()) {
    verification = await adapter.verify(intent.providerOrderId || key);
  } else if (allowsMockPayments(env)) {
    verification = {
      status: providers.PAYMENT.PAID,
      // The mock reports the intent's own amount, never its canned ₹100: the
      // amount assertion below is only meaningful if the ask came from us.
      amountDecimal: moneyWire.decimalFromPaise(intent.totalPaise),
      providerOrderId: null,
      mock: true,
    };
  } else {
    throw new SettleError(402, 'mock_payment_not_accepted',
      `${adapter.name} is not configured on this server, so no payment could be verified. Set ${adapter.name.toUpperCase()}_* keys, or BILLING_ALLOW_MOCK_PAYMENTS=true for local development only.`);
  }
  if (verification.status !== providers.PAYMENT.PAID) {
    throw new SettleError(402, 'payment_not_captured',
      `${adapter.name} reports the order as ${verification.status}, not PAID.`,
      { orderId: key, providerStatus: verification.status });
  }
  if (verification.amountDecimal == null || verification.amountDecimal === '') {
    throw new SettleError(502, 'provider_amount_unreadable',
      `${adapter.name} confirmed the order without reporting an amount, so it cannot be compared with the order we quoted.`);
  }
  let collectedPaise;
  try {
    collectedPaise = moneyWire.paiseFromDecimal(verification.amountDecimal);
  } catch (err) {
    throw new SettleError(502, 'provider_amount_unreadable',
      `${adapter.name} reported an amount this server cannot read ("${verification.amountDecimal}"), so it cannot be compared with the order we quoted.`);
  }
  if (collectedPaise !== intent.totalPaise) {
    throw new SettleError(402, 'amount_mismatch',
      `${adapter.name} collected ₹${moneyWire.decimalFromPaise(collectedPaise)} for an order quoted at ₹${moneyWire.decimalFromPaise(intent.totalPaise)}. Nothing was credited — reconcile this order.`,
      { orderId: key, collectedPaise, totalPaise: intent.totalPaise });
  }

  // 6: credit the wallet, then read it back.
  const client = deps.flexpriceClient || createFlexpriceClient({ config: flexpriceConfig });
  const account = storeImpl.getBillingAccount(orgId);
  const { customerId, walletId } = await ensureWallet({ client, orgId, account, storeImpl, now, logImpl });

  const before = await readCredits(client, walletId);
  const topUp = await client.topUpWallet(walletId, {
    transactionReason: 'PURCHASED_CREDIT_DIRECT',
    creditsToAdd: String(prepaidCredits),
    priority: PRIORITY_PURCHASED,
    description: `Recharge ${key}`,
    // FlexPrice's own metadata map: keys are ours on the wire, so they keep the
    // snake_case spelling the reads and the reconciler look for.
    metadata: {
      fleet_order_id: key,
      // The card id, not a description: this row is what FlexPrice analytics has to group
      // a recharge by, and the price row published under `package-<id>` is the same string.
      // Settle reads the intent, never the stack, so an absent catalog row cannot break it.
      // This row is the prepaid half only — the bonus stamps its own number below, and the
      // advertised total lives on the catalog row rather than being restated here.
      fleet_package_id: intent.packageId || null,
      fleet_package_base_credits: intent.creditCount == null ? null : String(intent.creditCount),
      subtotal_paise: String(intent.subtotalPaise),
      gst_paise: String(intent.gstPaise),
      collected_paise: String(intent.totalPaise),
      provider: adapter.name,
      // Why the split is what it is, on the row itself: a credit row is what an operator
      // reads when the document is disputed, and "unregistered" vs "never asked" changes
      // whether CGST+SGST was correct.
      fleet_customer_gst_registered: gstRegistered(intent),
      fleet_place_of_supply: quote.placeOfSupply ? String(quote.placeOfSupply.stateCode) : null,
      fleet_gst_basis: quote.placeOfSupply ? String(quote.placeOfSupply.basis) : null,
    },
  }, { idempotencyKey: `recharge:${key}` });
  const replayTopUp = Boolean(topUp && topUp.alreadyExists);

  let promoGrant = null;
  if (bonusExpired) {
    logImpl.warn('recharge_bonus_expired', {
      orderId: key,
      orgId,
      packageId: intent.packageId || null,
      promoExpiresAt: intent.promoExpiresAt,
      bonusCredits: offeredPromoCredits,
      prepaidCredits,
      actor,
    });
  }
  if (promoCredits > 0) {
    promoGrant = await client.grantPromo(walletId, {
      credits: promoCredits,
      expiresAt: intent.promoExpiresAt || null,
      idempotencyKey: `recharge:${key}:promo`,
      description: `Recharge bonus ${key}`,
      // The bonus row is the half of the package that expires, so it is the row an
      // operator needs to tie back to the offer it came from.
      metadata: {
        fleet_order_id: key,
        fleet_package_id: intent.packageId || null,
        fleet_package_bonus_credits: String(promoCredits),
        fleet_customer_gst_registered: gstRegistered(intent),
        fleet_place_of_supply: quote.placeOfSupply ? String(quote.placeOfSupply.stateCode) : null,
        fleet_gst_basis: quote.placeOfSupply ? String(quote.placeOfSupply.basis) : null,
      },
    });
  }

  const after = await readCredits(client, walletId);
  const delta = after.credits - before.credits;
  const expectedDelta = prepaidCredits + promoCredits;
  if (!replayTopUp && delta !== expectedDelta) {
    throw new SettleError(502, 'flexprice_credit_readback_mismatch',
      `FlexPrice credited ${delta} credits for an order worth ${expectedDelta}. Nothing was marked settled — reconcile wallet ${walletId}.`,
      { orderId: key, walletId, delta, expectedDelta, before: before.credits, after: after.credits });
  }

  // 6b: the tax document for the money that just moved. Best-effort, and the ordering is
  // the reason: the wallet is credited and read back FIRST, so a FlexPrice that refuses
  // the invoice cannot cost an org its cure — it costs them a document, which is
  // reconcilable. A settle that reached here but not the invoice leaves `invoiceError`
  // recorded, because re-running `settle()` returns early on a SETTLED order (`:248`) and
  // would otherwise never try again. Nothing about the credit depends on the outcome.
  // A ₹0 order has no document to write: `gst.quote` gives it no components and there is
  // no rupee collected to state.
  let invoice = null;
  if (intent.totalPaise > 0) {
    try {
      invoice = await ensureRechargeInvoice({
        client,
        key,
        body: rechargeInvoiceBody({
          key,
          intent,
          quote,
          customerId,
          supplier: {
            name: flexpriceConfig.supplierName,
            gstin: flexpriceConfig.supplierGstin,
            stateCode: quote.placeOfSupply ? quote.placeOfSupply.supplierStateCode : flexpriceConfig.supplierStateCode,
          },
        }),
      });
    } catch (err) {
      const reason = String(err && err.message ? err.message : err).slice(0, 300);
      logImpl.error('recharge_invoice_failed', {
        orderId: key,
        orgId,
        walletId,
        collectedPaise: intent.totalPaise,
        error: reason,
        actor,
      });
      invoice = { invoiceId: null, invoiceNumber: null, created: false, invoiceError: reason };
    }
  }

  const settled = storeImpl.updateRechargeIntent(key, {
    status: 'SETTLED',
    settledAt: now(),
    providerOrderId: verification.providerOrderId || intent.providerOrderId || null,
    verification: { via: adapter.name, mock: Boolean(verification.mock), collectedPaise, actor },
    flexprice_settlement: {
      customerId,
      walletId,
      prepaidCredits,
      promoCredits,
      bonusSkipped,
      replayTopUp,
      balanceBeforeCredits: before.credits,
      balanceAfterCredits: after.credits,
      invoiceId: invoice ? invoice.invoiceId || null : null,
      invoiceNumber: invoice ? invoice.invoiceNumber || null : null,
      // Present only when the document actually failed. A key holding `null` would read as
      // "an error occurred and its message was lost", which is not the same as "there was
      // nothing to write" — the ₹0 case lands here with both fields absent.
      ...(invoice && invoice.invoiceError ? { invoiceError: invoice.invoiceError } : {}),
    },
  });
  if (!settled || settled.status !== 'SETTLED') {
    // The credit is already in the wallet, so this is loud on purpose: the money
    // moved and the idempotency record did not.
    logImpl.error('recharge_intent_not_marked', { orderId: key, orgId, walletId, expectedDelta });
    throw new SettleError(500, 'intent_not_marked',
      `The wallet was credited but order ${key} could not be marked settled. Do not retry blindly — reconcile.`);
  }

  // The wallet moved, so whatever this process last believed about this org is
  // now wrong in the direction that matters: an org blocked at zero is not.
  gateImpl.invalidate(orgId);

  // And the persisted flag is cleared on the org row, not just in this cache. This is
  // the half that keeps `defunct` honest: the cure is buyable, so a state that refuses
  // runs must be lifted by the money arriving. It is best-effort in one direction only —
  // if the write is refused, the wallet now reads positive, and a fresh solvent balance
  // outranks a stale flag at admission, so the worst outcome is a flag an operator has to
  // clear by hand rather than a paying org locked out of its own refill.
  try {
    const cleared = await orgStatusImpl.setBillingStatus(orgId, orgStatusImpl.BILLING_STATUS.active);
    logImpl.info('org_billing_status_cleared', {
      orderId: key,
      orgId,
      // `null` means there is no org row behind this id (the shared pseudo-org, a legacy
      // non-UUID account) — not that a clear was refused.
      changed: cleared ? Boolean(cleared.changed) : null,
      billingStatusAt: (cleared && cleared.billing_status_at) || null,
    });
  } catch (err) {
    logImpl.error('org_billing_status_clear_failed', {
      orderId: key,
      orgId,
      error: String(err && err.message ? err.message : err).slice(0, 200),
    });
  }

  logImpl.info('recharge_settled', {
    orderId: key,
    orgId,
    provider: adapter.name,
    packageId: intent.packageId || null,
    subtotalPaise: intent.subtotalPaise,
    gstPaise: intent.gstPaise,
    collectedPaise,
    prepaidCredits,
    promoCredits,
    bonusSkipped,
    balanceCredits: after.credits,
    // The document's identity beside the money's, so a reconciliation starts from either.
    invoiceId: invoice ? invoice.invoiceId || null : null,
    mock: Boolean(verification.mock),
    actor,
  });

  return {
    status: 'settled',
    orderId: key,
    orgId,
    provider: adapter.name,
    packageId: intent.packageId || null,
    subtotalPaise: intent.subtotalPaise,
    gstPaise: intent.gstPaise,
    totalPaise: intent.totalPaise,
    collectedPaise,
    creditCount: prepaidCredits,
    promoCredits,
    bonusSkipped,
    promoExpiresAt: intent.promoExpiresAt || null,
    balanceCredits: after.credits,
    walletId,
    mock: Boolean(verification.mock),
    settledAt: settled.settledAt,
  };
}

module.exports = {
  settle,
  allowsMockPayments,
  SettleError,
  // exported for tests — these are the steps, not API surface
  _internals: {
    requote, ensureWallet, customerBody, customerUpdateBody, staleCustomerFields, readCredits,
    // The invoice is a step too: exported so the backfill and the tests build the document
    // through the same door a settle does, rather than restating its shape.
    gstRegistered, rechargeInvoiceKey, rechargeInvoiceBody, findRechargeInvoice, ensureRechargeInvoice,
  },
};
