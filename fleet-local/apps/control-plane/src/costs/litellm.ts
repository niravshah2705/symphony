import { litellm } from '../clients/litellm.ts';

export interface LitellmCrossCheck {
  globalDaily: { date: string; spend: number }[];
  teamSpend: Record<string, number>;
}

// Flexprice is the per-org/project/user source of truth; this is the gateway's own ledger
// beside it. OSS exposes global daily spend and per-team accrued spend only.
//
// `spend` is NOT dollars any more. LiteLLM accrues the number it hands to logging hooks —
// `spend=kwargs.get("response_cost")` in proxy/spend_tracking/spend_tracking_utils.py:851 —
// and `cost_margin_config` is applied before that, so on a margin-configured gateway these
// are CREDITS (1 credit = ₹1). The fleet-local callback posts `token_credits` at that same
// unit (FLEXPRICE_CREDIT_SCALE=1); the managed stack's 100-scale wire divides it by 100 to
// produce it. Accrued totals of a window that predates the config are still USD, so a
// cross-check across that boundary is mixed-unit and must not be presented as one currency.
export async function litellmCrossCheck(projectIds: string[]): Promise<LitellmCrossCheck> {
  const globalDaily = await litellm.globalSpendLogs().catch(() => []);
  const teamSpend: Record<string, number> = {};
  for (const id of projectIds) {
    const info = await litellm.teamInfo(id).catch(() => undefined);
    const spend = info?.team_info?.spend;
    if (typeof spend === 'number') teamSpend[id] = spend;
  }
  return { globalDaily, teamSpend };
}