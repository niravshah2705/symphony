import { customerId } from '@fleet-local/shared';
import { config } from '../../config.ts';
import { flexprice } from '../../clients/flexprice.ts';
import { HttpError } from '../../clients/http.ts';
import type { StepExecutor } from '../machine.ts';

function isConflict(err: unknown): boolean {
  return err instanceof HttpError && (err.status === 400 || err.status === 409) && /exist|duplicate|idempoten/i.test(err.body);
}

// Diagram 5: Flexprice customer keyed by the BARE org UUID, a pre-paid INR wallet
// topped up once (fixed idempotency key), and a subscription on the plan the global
// plan step resolved by name (`plan` is a declared dependency, so planId is always
// there — no boot-config plan id to go stale any more).
export const flexpriceStep: StepExecutor = async (ctx) => {
  const planId = ctx.results.plan?.planId as string | undefined;
  if (!planId) throw new Error('flexprice step: plan step result missing');
  const externalId = customerId(ctx.orgId);
  const customer = await flexprice.findOrCreateCustomer(externalId, ctx.orgName);

  // listWallets is scoped to this customer (the API does not scope it — see the client).
  // Match on currency or create one: the plan prices are INR and a stale USD-only wallet
  // must not block the top-up.
  const wallets = await flexprice.listWallets(customer.id);
  const wallet = wallets.find((w) => (w.currency ?? '').toLowerCase() === 'inr') ?? (await flexprice.createWallet(customer.id));

  try {
    const topup = await flexprice.topupWallet(wallet.id, config.defaultOrgTopupCredits, `${ctx.orgId}:flexprice:topup`);
    if (topup.invoice_id) await flexprice.payInvoice(topup.invoice_id);
  } catch (err) {
    if (!isConflict(err)) throw err;
  }

  const existing = await flexprice.findSubscription(customer.id);
  const subscriptionId = existing?.id ?? (await flexprice.createSubscription(customer.id, planId)).id;

  return { customerId: customer.id, externalId, walletId: wallet.id, subscriptionId };
};