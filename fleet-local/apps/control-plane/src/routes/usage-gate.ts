import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { config } from '../config.ts';
import { flexprice } from '../clients/flexprice.ts';

// The wallet allowance the LiteLLM usage guardrail reads before it lets a call through.
//
// This file is what remains of `routes/internal.ts` after Phase 3 retired the hosted fleet
// edge. The two halves of that file had different owners: `/internal/cluster/exec` and the a2a
// relay existed only so a Cloud Run BFF holding no kube credential could ask the in-cluster
// provisioner to act for it, and with one process on GKE there is nobody to delegate to. The
// gate is not that: it holds no kube credential, writes nothing, and its caller is the LiteLLM
// pod on every shape the fleet runs — kind's single Deployment and terraform-fleet's in-cluster
// control plane alike. Deleting it with the relay would have taken the wallet enforcement
// (#510) down with the transport it rode in on.
//
// Read-only by construction: it resolves a customer, reads one balance, and writes nothing. It
// is not a spend path — a caller that could debit a wallet through this route would be a caller
// that can move money from the pod every model call crosses. Nor is it the route services/billing
// could answer instead: that service's trusted-caller proofs (x-internal-token, a Google OIDC ID
// token, or loopback) are satisfiable by no proxy pod, and an unproven caller there is SCOPED
// rather than rejected, so it would answer with a degraded envelope and zero FlexPrice calls.

// The route's own bearer, and deliberately a different one from every other internal call:
// FLEET_USAGE_GATE_TOKEN's caller is a pod that model-generated code can reach. An unset token
// must refuse rather than fall back to anything else — a fallback would silently widen the most
// privileged credential in the process to the busiest pod in the fleet.
//
// Hashed before comparing so an absent or short token costs the same time as a long one:
// timingSafeEqual throws on unequal lengths, and the usual `if (len !== len) return false`
// shortcut tells an attacker how many characters they have right.
function usageGateTokenAccepted(header: string | undefined): boolean {
  if (!config.usageGateToken) return false;
  if (!header?.startsWith('Bearer ')) return false;
  const presented = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(config.usageGateToken).digest();
  return timingSafeEqual(presented, expected);
}

// The org id is the FlexPrice external customer id verbatim — `customerId()` is the
// identity function (fleet-local/packages/shared/src/index.ts). Pinning the shape is what
// rejects the vendor guide's `litellm-org:<uuid>` spelling outright instead of turning it
// into a customer lookup that 404s and reads as "balance unknown".
const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The four states usage_guardrail.py understands. They are gate.js's STATE, not a local
// vocabulary: an org whose wallet reads one thing at the orchestrator and another at the
// proxy is worse than no gate at all.
type WalletState = 'available' | 'exhausted' | 'negative' | 'unknown';

/**
 * One org's wallet verdict, resolved from FlexPrice on every call.
 *
 * This is a second implementation of the read packages/shared-core/src/billing/gate.js
 * performs, and that duplication is a deliberate consequence of where it has to live: the
 * LiteLLM pod can only reach this process, this process does not depend on shared-core, and
 * gate.js's own comment warns that a second implementation is a second answer to "which
 * wallet". The way that hazard is avoided here is by NOT caching a wallet id at all — the
 * customer is resolved from the org id and the wallet is filtered out of that customer's own
 * list on every request, so there is no stored id that could belong to somebody else. gate.js
 * verifies a CACHED id; this route never has one.
 *
 * `unknown` is returned, never guessed, for every state that is not a number: no customer, no
 * INR prepaid wallet, an unreadable balance, or a FlexPrice failure. A wallet that does not
 * exist yet is a provisioning state, and blocking on it would stop every org that has not been
 * onboarded.
 */
async function walletVerdict(orgId: string): Promise<{ state: WalletState; balance: number | null }> {
  const customer = await flexprice.findCustomer(orgId);
  if (!customer?.id) return { state: 'unknown', balance: null };
  const wallets = await flexprice.listWallets(customer.id);
  // createWallet only ever makes INR/PRE_PAID, so this normally selects the single
  // wallet — but the filter is what keeps a future currency or wallet type from being
  // read as this org's credit.
  const wallet = wallets.find(
    (w) => String(w.currency ?? '').toUpperCase() === 'INR',
  );
  if (!wallet?.id) return { state: 'unknown', balance: null };
  const balance = await flexprice.walletBalance(wallet.id) as {
    real_time_credit_balance?: string | number;
  };
  const raw = balance?.real_time_credit_balance;
  if (raw === undefined || raw === null || raw === '') return { state: 'unknown', balance: null };
  const credits = Number(raw);
  if (!Number.isFinite(credits)) return { state: 'unknown', balance: null };
  // Mirrors gate.js stateForTokenCredits exactly, including the distinction between a
  // zero wallet (exhausted) and an overdrawn one (negative).
  const state: WalletState = credits > 0 ? 'available' : credits < 0 ? 'negative' : 'exhausted';
  return { state, balance: credits };
}

// reason names the rule, never the value: this route's answer is about a customer, and an
// error that echoed an upstream body would put FlexPrice's envelope in the access log.
function rejected(reply: FastifyReply, status: number, reason: string) {
  return reply.code(status).send({ error: reason });
}

export async function usageGateRoutes(app: FastifyInstance): Promise<void> {
  app.get('/internal/usage-gate/:orgId', async (request, reply) => {
    // A 401 from this route and a 401 forwarded from somewhere else must read differently for
    // whoever is debugging a blocked fleet.
    if (!usageGateTokenAccepted(request.headers.authorization)) {
      return rejected(reply, 401, 'usage_gate_unauthorized');
    }
    const { orgId } = request.params as { orgId?: string };
    if (typeof orgId !== 'string' || !ORG_ID.test(orgId)) {
      return rejected(reply, 400, 'orgId must be a bare org uuid');
    }
    try {
      const verdict = await walletVerdict(orgId);
      return {
        state: verdict.state,
        balance: verdict.balance,
        asOf: new Date().toISOString(),
        // What the guardrail should treat this answer as worth. It caches for its own
        // configured TTL regardless; this is the number to align that with.
        ttlMs: 5000,
      };
    } catch {
      // 200 with `unknown`, not 5xx: the guardrail's contract distinguishes "could not read"
      // from "read, and there is nothing left", and a transport status would collapse the
      // first into the second — which is the difference between failing open on a FlexPrice
      // blip and locking out a solvent org. The error itself is deliberately not echoed: it
      // carries the in-cluster FlexPrice URL.
      return { state: 'unknown', balance: null, asOf: new Date().toISOString(), ttlMs: 5000 };
    }
  });
}
