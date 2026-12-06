import { config } from '../config.ts';
import { fetchJson } from './http.ts';

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'x-api-key': config.flexpriceApiKey };
  if (config.flexpriceEnvironmentId) h['X-Environment-ID'] = config.flexpriceEnvironmentId;
  return h;
}

const url = (path: string) => `${config.flexpriceApiUrl}${path}`;

interface ListResponse<T> {
  items?: T[];
  customers?: T[];
  wallets?: T[];
  plans?: T[];
  prices?: T[];
  meters?: T[];
  data?: T[];
}

function items<T>(res: ListResponse<T>): T[] {
  return res.items ?? res.customers ?? res.wallets ?? res.plans ?? res.prices ?? res.meters ?? res.data ?? [];
}

export interface Customer {
  id: string;
  external_id: string;
  name?: string;
}
export interface Wallet {
  id: string;
  customer_id?: string;
  currency?: string;
  balance?: string | number;
}
export interface Plan {
  id: string;
  name?: string;
}
export interface Meter {
  id: string;
  name?: string;
}
export interface Price {
  id: string;
  display_name?: string;
}

export interface FlexpriceEvent {
  id: string;
  event_name: string;
  external_customer_id: string;
  timestamp: string;
  properties: Record<string, string>;
}

export const flexprice = {
  async findCustomer(externalId: string): Promise<Customer | undefined> {
    const res = await fetchJson<ListResponse<Customer>>(
      url(`/v1/customers?external_id=${encodeURIComponent(externalId)}&limit=1`),
      { headers: headers() },
    );
    return items(res)[0];
  },
  createCustomer(externalId: string, name: string) {
    return fetchJson<Customer>(url('/v1/customers'), {
      headers: headers(),
      body: { external_id: externalId, name },
    });
  },
  async findOrCreateCustomer(externalId: string, name: string): Promise<Customer> {
    return (await this.findCustomer(externalId)) ?? (await this.createCustomer(externalId, name));
  },
  createWallet(customerId: string) {
    return fetchJson<Wallet>(url('/v1/wallets'), {
      headers: headers(),
      body: { customer_id: customerId, currency: 'INR', wallet_type: 'PRE_PAID', conversion_rate: 1 },
    });
  },
  // Flexprice honours customer_id on /v1/subscriptions, /v1/invoices and
  // external_id on /v1/customers, but NOT on /v1/wallets: the query is accepted and
  // ignored, so the list returns every wallet in the environment. Onboarding takes the
  // first INR wallet it sees, which means without this filter a new org is handed the
  // wallet created for whichever tenant was onboarded first — and its opening top-up
  // credits that tenant's balance instead of its own.
  async listWallets(customerId: string): Promise<Wallet[]> {
    const res = await fetchJson<ListResponse<Wallet>>(
      url(`/v1/wallets?customer_id=${encodeURIComponent(customerId)}&limit=100`),
      { headers: headers() },
    );
    return items(res).filter((w) => w.customer_id === customerId);
  },
  // A recharge is a PURCHASED_CREDIT_INVOICED top-up, so Flexprice creates the
  // backing invoice instead of a silent direct credit (DIRECT writes no invoice at
  // all). scripts/seed-flexprice.sh enables invoice_config
  // .auto_complete_purchased_credit_transaction, which FINALIZES and pays that
  // invoice in one shot; payInvoice below is the fallback for a database where the
  // setting was never written. credits_to_add (not amount): the wallet's
  // conversion_rate is 1, but naming the credit unit keeps the top-up correct if an
  // operator ever changes it.
  topupWallet(walletId: string, amount: number, idempotencyKey: string) {
    return fetchJson<{ invoice_id?: string }>(url(`/v1/wallets/${walletId}/top-up`), {
      headers: headers(),
      body: { credits_to_add: String(amount), currency: 'INR', transaction_reason: 'PURCHASED_CREDIT_INVOICED', idempotency_key: idempotencyKey },
    });
  },
  walletBalance(walletId: string) {
    return fetchJson(url(`/v1/wallets/${walletId}/balance/real-time`), { headers: headers() });
  },
  async findSubscription(customerId: string): Promise<{ id: string } | undefined> {
    const res = await fetchJson<ListResponse<{ id: string }>>(
      url(`/v1/subscriptions?customer_id=${encodeURIComponent(customerId)}&limit=1`),
      { headers: headers() },
    );
    return items(res)[0];
  },
  createSubscription(customerId: string, planId: string) {
    return fetchJson<{ id: string }>(url('/v1/subscriptions'), {
      headers: headers(),
      body: { customer_id: customerId, plan_id: planId, currency: 'INR', billing_period: 'MONTHLY' },
    });
  },
  // Teardown cancels; it never deletes the customer or the wallet. Immediate
  // cancellation WITH an invoice is the point: an open usage period that is simply
  // abandoned is accrued spend that never reaches a statement, and the customer id
  // is the bare org UUID — deleting it would break the audit trail the delete is
  // required to keep.
  cancelSubscription(subscriptionId: string) {
    return fetchJson(url(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`), {
      headers: headers(),
      body: { cancellation_type: 'immediate', cancel_immediately_invoice_policy: 'generate_invoice' },
    });
  },
  // Plans carry no unique-name constraint, so the lookup is list-then-filter, exactly
  // like scripts/seed-flexprice.sh resolves it — the two paths must agree on one plan.
  async findPlanByName(name: string): Promise<Plan | undefined> {
    const res = await fetchJson<ListResponse<Plan>>(url('/v1/plans?limit=200'), { headers: headers() });
    return items(res).find((p) => p.name === name);
  },
  createPlan(body: Record<string, unknown>) {
    return fetchJson<Plan>(url('/v1/plans'), { headers: headers(), body });
  },
  async findMeterByName(name: string): Promise<Meter | undefined> {
    const res = await fetchJson<ListResponse<Meter>>(url('/v1/meters?limit=200'), { headers: headers() });
    return items(res).find((m) => m.name === name);
  },
  createMeter(body: Record<string, unknown>) {
    return fetchJson<Meter>(url('/v1/meters'), { headers: headers(), body });
  },
  async listPrices(planId: string): Promise<Price[]> {
    const res = await fetchJson<ListResponse<Price>>(
      url(`/v1/prices?entity_type=PLAN&entity_id=${encodeURIComponent(planId)}&limit=200`),
      { headers: headers() },
    );
    return items(res);
  },
  createPrice(body: Record<string, unknown>) {
    return fetchJson<Price>(url('/v1/prices'), { headers: headers(), body });
  },
  bulkEvents(events: unknown[]) {
    return fetchJson(url('/v1/events/bulk'), { headers: headers(), body: { events } });
  },
  usage(params: Record<string, unknown>) {
    return fetchJson<{ value?: number; event_name?: string; type?: string }>(url('/v1/events/usage'), {
      headers: headers(),
      body: params,
    });
  },
  listEvents(params: {
    externalCustomerId: string;
    eventName?: string;
    startTime?: string;
    endTime?: string;
    limit?: number;
    offset?: number;
  }) {
    const qs = new URLSearchParams({ external_customer_id: params.externalCustomerId, limit: String(params.limit ?? 200) });
    if (params.eventName) qs.set('event_name', params.eventName);
    if (params.startTime) qs.set('start_time', params.startTime);
    if (params.endTime) qs.set('end_time', params.endTime);
    if (params.offset) qs.set('offset', String(params.offset));
    return fetchJson<{ events?: FlexpriceEvent[]; has_more?: boolean; total_count?: number }>(url(`/v1/events?${qs}`), {
      headers: headers(),
    });
  },
  previewInvoice(params: Record<string, unknown>) {
    return fetchJson(url('/v1/invoices/preview'), { headers: headers(), body: params });
  },
  payInvoice(invoiceId: string) {
    return fetchJson(url(`/v1/invoices/${invoiceId}/payment`), {
      headers: headers(),
      method: 'PUT',
      body: { payment_status: 'SUCCEEDED' },
    });
  },
  setAlertConfig(value: Record<string, unknown>) {
    return fetchJson(url('/v1/settings/subscription_alert_config'), {
      headers: headers(),
      method: 'PUT',
      body: { value },
    });
  },
};