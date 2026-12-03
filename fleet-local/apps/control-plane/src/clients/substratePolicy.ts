import { config } from '../config.ts';
import { helmGetValues, helmUpgradeInstall } from './k8s.ts';

// The substrate release's credentialProvider.namespacePolicies is a LIST, and helm
// replaces lists instead of merging them — so every writer must read the live list,
// edit its own entry, and hand back the whole thing. Two of those read-modify-writes in
// flight (a dedicated org onboarding while another org's teardown runs) otherwise let the
// second write drop the first's entry, and the tenant it removed silently loses every
// credential its actors fetch.
//
// One in-process chain covers both writers: the control plane runs as a single replica
// (see offboarding/run.ts for the same assumption), so the queue is the whole mutex.
let chain: Promise<unknown> = Promise.resolve();

export function withSubstratePolicyWrite<T>(job: () => Promise<T>): Promise<T> {
  const next = chain.then(job);
  // A failed write must not wedge everything behind it; the machine retries the step,
  // and the retry re-reads the list from the release.
  chain = next.catch(() => undefined);
  return next;
}

export interface NamespacePolicy {
  allowedNamespaces: string[];
  atespace: string;
}

export interface SubstratePolicies {
  policies: NamespacePolicy[];
  write: (policies: NamespacePolicy[]) => Promise<unknown>;
}

// Read the live policies, then write back exactly what the caller returns. `rest` keeps
// the other credentialProvider keys the release carries: --reuse-values preserves them,
// but passing them through is what makes that a fact rather than an assumption.
export async function substratePolicies(): Promise<SubstratePolicies> {
  const values = await helmGetValues('substrate', config.substrateNamespace);
  const cp = (values.credentialProvider ?? {}) as { namespacePolicies?: NamespacePolicy[] };
  const policies = cp.namespacePolicies ?? [];
  return {
    policies,
    write: (next) =>
      withSubstratePolicyWrite(() =>
        helmUpgradeInstall({
          release: 'substrate',
          chart: config.substrateChart,
          namespace: config.substrateNamespace,
          version: config.substrateVersion,
          reuseValues: true,
          values: { credentialProvider: { ...cp, namespacePolicies: next } },
        }),
      ),
  };
}
