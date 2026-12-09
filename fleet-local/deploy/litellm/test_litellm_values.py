"""Drift gate for the topic guardrail's Helm surface.

Run with:  python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'

Two failure modes this catches, both silent in production:

1. A flag declared only in values-base.yaml never reaches a running release.
   scripts/30-litellm.sh upgrades with `--reuse-values -f values-patch.yaml` and never
   re-reads values-base, so a key missing from the patch is simply absent from the pod.
2. A callback listed in one file but not the other. Helm REPLACES lists on merge, so
   `--reuse-values -f values-patch.yaml` takes the patch's list verbatim and a callback
   that only exists in the base silently disappears from the chain.

PyYAML is not in this toolchain, so this parses the specific flat shapes instead of the
whole document: `KEY: "value"` lines for envVars and `- item` lines under `callbacks:`.
"""

import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.join(HERE, "values-base.yaml")
PATCH = os.path.join(HERE, "values-patch.yaml")
# Both pre-call gates ship their own flag family from the same two values files, so the
# drift checks below read them as one set rather than repeating a per-gate copy of each
# assertion. A third gate joins by adding its module here and its prefix to _FLAG.
SOURCES = (os.path.join(HERE, "topic_guardrail.py"), os.path.join(HERE, "usage_guardrail.py"))
_FLAG = r"(?:TOPIC_GUARDRAIL|USAGE_GUARDRAIL)_[A-Z_]+"
# The runtime vocabulary: fleet-local/packages/shared/src/index.ts owns it, and it is
# what metadata.fleet_harness / x-fleet-harness-id actually carry on the LiteLLM leg.
RUNTIMES = os.path.normpath(
    os.path.join(HERE, "..", "..", "packages", "shared", "src", "index.ts"))


def read(path):
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def env_flags(text):
    """{FLAG: value} for every guardrail assignment, comments stripped."""
    flags = {}
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        match = re.match(r'^(' + _FLAG + r'):\s*"?([^"]*)"?\s*$', stripped)
        if match:
            flags[match.group(1)] = match.group(2).strip()
    return flags


def callback_chain(text):
    """The ordered list following a `callbacks:` key, or None if the file has none.
    Item indentation is derived from the key's own so the same helper reads both files.
    """
    lines = text.splitlines()
    for index, line in enumerate(lines):
        match = re.match(r"^(\s*)callbacks:\s*$", line)
        if not match:
            continue
        item = re.compile(r"^" + " " * (len(match.group(1)) + 2) + r"- (\S+)\s*$")
        chain = []
        for follow in lines[index + 1:]:
            if follow.strip().startswith("#"):
                continue
            entry = item.match(follow)
            if entry:
                chain.append(entry.group(1))
            elif follow.strip():
                break
        return chain
    return None


def top_level_block(text, key):
    """The indented body of a top-level `key:` list, or None when the file has no such key.

    Enough of a YAML reader for this one job: the tests below compare list MEMBERSHIP between
    the two values files, and PyYAML is not in this toolchain.
    """
    body, inside = [], False
    for line in text.splitlines():
        if re.match(r"^" + key + r":\s*(#.*)?$", line):
            inside = True
            continue
        if inside:
            if line.strip() and not line.startswith((" ", "\t")):
                break
            body.append(line)
    return body if inside else None


def list_items(lines):
    """Every entry a Helm list-merge would keep: `- name: X`, `- X`, and each mountPath."""
    text = "\n".join(lines)
    return (set(re.findall(r"^\s*-\s+name:\s*(\S+)", text, re.M))
            | set(re.findall(r"^\s*-\s+(\S+)\s*$", text, re.M))
            | set(re.findall(r"mountPath:\s*(\S+)", text)))


class TestFlagParity(unittest.TestCase):
    def test_both_values_files_declare_the_same_flags_with_the_same_values(self):
        base, patch = env_flags(read(BASE)), env_flags(read(PATCH))
        self.assertTrue(base, "no guardrail flags found in values-base.yaml")
        self.assertEqual(
            sorted(patch), sorted(base),
            "flag sets differ: --reuse-values means a key absent from values-patch.yaml "
            "never reaches a running release")
        for key in base:
            self.assertEqual(patch[key], base[key], f"{key} disagrees between the two files")

    def test_every_flag_the_code_reads_is_declared_in_both_files(self):
        declared = env_flags(read(BASE))
        used = set()
        for source in SOURCES:
            used |= set(re.findall(_FLAG, read(source)))
        self.assertEqual(
            sorted(used - set(declared)), [],
            "a guardrail reads a flag no values file sets, so it runs on its built-in "
            "default and an operator cannot turn it on")

    def test_the_wallet_gate_ships_inert(self):
        # A gate that blocks calls must not do it on a fresh install: the usage API is a
        # separate deployment, and enabling this before it exists would either halt the
        # fleet (closed) or silently govern nothing (open). Both are worse than off.
        for path in (BASE, PATCH):
            with self.subTest(path=os.path.basename(path)):
                flags = env_flags(read(path))
                self.assertEqual(flags["USAGE_GUARDRAIL_ENABLED"], "false")
                self.assertEqual(flags["USAGE_GUARDRAIL_MODE"], "shadow")

    def test_pythonpath_and_callbacks_mount_are_intact(self):
        base = read(BASE)
        self.assertIn("PYTHONPATH: /callbacks", base)
        self.assertIn("name: litellm-callback", base)
        self.assertIn("mountPath: /callbacks", base)

    def test_wallet_gate_address_resolves_on_this_stack(self):
        # Not `fleet-provisioner`: that was the delegated half of the hosted fleet edge, and its
        # manifests (deploy/bff/provisioner-deployment.yaml, scripts/55-provisioner.sh) are gone
        # with Phase 3, so the name now has nothing behind it on any stack. The proxy would
        # report `unknown`, and in shadow mode a gate that cannot reach its API is
        # indistinguishable from a fleet whose every org still has credit.
        flags = env_flags(read(BASE))
        url = flags["USAGE_GUARDRAIL_API_URL"]
        self.assertEqual(url, "http://fleet-bff.fleet-system.svc.cluster.local:8080")
        self.assertEqual(env_flags(read(PATCH))["USAGE_GUARDRAIL_API_URL"], url,
                         "step 3 upgrades with --reuse-values -f the patch, so a URL that "
                         "only exists in the base is a URL a re-upgrade silently reverts")
        # The name has to be a Service the installer applies, not a claim in a comment.
        self.assertIn("name: fleet-bff", read(os.path.join(HERE, "..", "bff", "deployment.yaml")))
        # And the process behind it has to answer the route. Phase 3 deleted the role split, so
        # what is left to check is the stronger shape: the gate is registered on server.ts's
        # unconditional path, which is the half that used to be "for role all" and is now "always".
        cp = os.path.join(HERE, "..", "..", "apps", "control-plane", "src")
        server = read(os.path.join(cp, "server.ts"))
        self.assertRegex(server, r"\n\s*await app\.register\(usageGateRoutes\);",
                         "an unmounted route makes this URL a 404 the shadow mode cannot see")
        self.assertNotIn("servesUsageGate", server,
                         "and no role predicate may gate it again — roles.ts is deleted")
        self.assertTrue(os.path.exists(os.path.join(cp, "routes", "usage-gate.ts")),
                        "the import target has to exist")

    def test_wallet_gate_bearer_is_a_file_on_an_optional_volume(self):
        # A FILE, because this pod runs code the agent wrote; optional, because a required
        # secret the installer has not minted yet leaves the proxy in ContainerCreating —
        # which turns a dark feature into an outage.
        base = read(BASE)
        token_file = env_flags(read(BASE))["USAGE_GUARDRAIL_API_TOKEN_FILE"]
        self.assertEqual(token_file, "/var/run/fleet/usage-gate/token")
        self.assertIn("secretName: litellm-usage-gate", base)
        self.assertIn("optional: true", base)
        self.assertIn("mountPath: " + os.path.dirname(token_file), base)
        # step 3 copies the bearer from the control plane's own Secret; the value never
        # appears in a values file or in the script's output.
        script = read(os.path.join(HERE, "..", "..", "scripts", "30-litellm.sh"))
        self.assertIn("create secret generic litellm-usage-gate", script)
        self.assertIn("--from-literal=token=", script)


    def test_the_patch_repeats_every_list_the_base_declares(self):
        # envVars and proxy_config are MAPS, so Helm merges them and the patch only has to add
        # keys. volumes / volumeMounts / environmentSecrets are LISTS, so a merge REPLACES them:
        # under `--reuse-values -f values-patch.yaml` the release keeps only what the PATCH names,
        # and values-base is never read. The wallet gate shipped into exactly this trap — its
        # bearer flag was in the patch, its volume was not — and it was silent: the Deployment
        # reported USAGE_GUARDRAIL_API_TOKEN_FILE, nothing was mounted at that path, the hook
        # sent no bearer, every gate read answered 401, and fail_mode=open let the call through.
        base, patch = read(BASE), read(PATCH)
        for key in ("volumes", "volumeMounts", "environmentSecrets"):
            self.assertIsNotNone(top_level_block(base, key),
                                 f"{key} is not a top-level list in values-base.yaml")
            block = top_level_block(patch, key)
            self.assertIsNotNone(
                block,
                f"{key} is declared in values-base.yaml only, so an upgrade through the patch "
                f"drops the release's whole {key} list back to whatever the chart defaults to")
            missing = list_items(top_level_block(base, key)) - list_items(block)
            self.assertEqual(
                sorted(missing), [],
                f"{key}: {sorted(missing)} exist in the base but not the patch, so --reuse-values "
                f"removes them from the running release")


    def test_the_bearer_mint_strips_nothing_and_adds_nothing(self):
        # The other half of the 401 this chain can hide. `openssl rand -hex 32 | base64` encodes
        # openssl's own trailing newline (`tr -d '\n'` afterwards only unwraps base64's line
        # folding), so the Secret holds 65 bytes while the guardrail presents the stripped 64 it
        # reads from its file. Both installer branches must produce the same shape.
        script = read(os.path.join(HERE, "..", "..", "scripts", "50-bff-spa.sh"))
        mints = [ln.strip() for ln in script.splitlines()
                 if "FLEET_USAGE_GATE_TOKEN" in ln and "base64" in ln and "jsonpath" not in ln]
        self.assertTrue(mints, "scripts/50-bff-spa.sh no longer mints the gate bearer")
        for line in mints:
            self.assertIn("printf '%s'", line,
                          f"this mint stores a trailing newline: {line}")


class TestHarnessVocabulary(unittest.TestCase):
    """TOPIC_GUARDRAIL_HARNESSES is matched against metadata.fleet_harness, which the
    minting step stamps with the catalog ENTRY'S RUNTIME (steps/key.ts:64), and against
    x-fleet-harness-id, which is harnessFor() — also a runtime (a2a/facade.ts:196-200).
    A list of product-surface words ("chat", "omnibox") matches nothing, and the gate
    then sits inert with TOPIC_GUARDRAIL_ENABLED reading true."""

    def runtimes(self):
        text = read(RUNTIMES)
        block = re.search(
            r"export const HARNESS_RUNTIMES: readonly HarnessRuntime\[\] = \[(.*?)\];", text, re.S)
        self.assertIsNotNone(
            block, "HARNESS_RUNTIMES moved out of packages/shared/src/index.ts — update this guard")
        return re.findall(r"'([^']+)'", block.group(1))

    def test_configured_harnesses_are_runtime_names(self):
        runtimes = self.runtimes()
        listed = env_flags(read(BASE))["TOPIC_GUARDRAIL_HARNESSES"].split(",")
        self.assertTrue(listed and all(listed), "harness list is empty")
        unknown = [name for name in listed if name not in runtimes]
        self.assertEqual(
            unknown, [],
            f"{unknown} are not runtimes in {runtimes}, so they govern nothing")

    def test_qoder_is_excluded(self):
        # byoDialsTenantLitellm (packages/shared/src/index.ts:297): the qoder leg
        # authenticates to qoder.sh, never to this proxy. Listing it reads as coverage
        # the gate cannot have.
        listed = env_flags(read(BASE))["TOPIC_GUARDRAIL_HARNESSES"].split(",")
        self.assertNotIn("qoder", listed)

    def test_codex_is_excluded(self):
        # codex runs apiFormat: responses (onboarding/tenant-values.ts:321), so its call
        # type is aresponses and topic_guardrail._CHAT_CALL_TYPES excludes it. A runtime
        # the gate structurally cannot read must not sit in the list implying it is
        # governed.
        listed = env_flags(read(BASE))["TOPIC_GUARDRAIL_HARNESSES"].split(",")
        self.assertNotIn("codex", listed)
        chain = read(os.path.join(HERE, "topic_guardrail.py"))
        self.assertNotIn('"aresponses"', chain)


class TestCallbackChain(unittest.TestCase):
    def test_guardrail_leads_the_chain_in_both_files(self):
        for path in (BASE, PATCH):
            with self.subTest(path=os.path.basename(path)):
                chain = callback_chain(read(path))
                self.assertIsNotNone(chain, f"no callbacks list in {path}")
                self.assertEqual(chain[0], "topic_guardrail.topic_guard")

    def test_wallet_gate_runs_before_the_billing_callback(self):
        # Order is load-bearing twice over. Before flexprice_logger so a call the wallet
        # gate refuses is never metered, and after topic_guardrail so a topic-blocked
        # call — already free — does not pay for a wallet round trip.
        for path in (BASE, PATCH):
            with self.subTest(path=os.path.basename(path)):
                chain = callback_chain(read(path))
                self.assertLess(chain.index("topic_guardrail.topic_guard"),
                                chain.index("usage_guardrail.usage_guard"))
                self.assertLess(chain.index("usage_guardrail.usage_guard"),
                                chain.index("flexprice_callback.flexprice_logger"))

    def test_patch_is_base_plus_langfuse(self):
        self.assertEqual(callback_chain(read(PATCH)), callback_chain(read(BASE)) + ["langfuse"])


class TestConfigMapContents(unittest.TestCase):
    """A callback module that is in the helm chain but not in the ConfigMap list fails at
    boot with a Python ImportError; one that is in the ConfigMap but not the chain is dead
    code. callback-files.sh is the single list both scripts read, so this checks that one
    file against the chain."""

    SPECS = os.path.join(HERE, "callback-files.sh")

    def keys(self):
        # Only the heredoc lines are unindented, so anchoring at column 0 skips the
        # assignments inside sync_litellm_callbacks.
        return {m.group(1) for m in re.finditer(r"^([\w.\-]+)=[^\s]+", read(self.SPECS), re.M)}

    def test_guardrail_and_policy_are_mounted(self):
        keys = self.keys()
        self.assertIn("topic_guardrail.py", keys)
        self.assertIn("topic-policy.json", keys)
        self.assertIn("usage_guardrail.py", keys)

    def test_every_chained_module_has_a_configmap_key(self):
        chain = callback_chain(read(BASE)) + callback_chain(read(PATCH))
        for module in chain:
            if module == "langfuse":
                continue  # litellm built-in, not a mounted file
            self.assertIn(f"{module.split('.')[0]}.py", self.keys(),
                          f"{module} is in the callback chain but never mounted at /callbacks")

    def test_every_listed_source_exists_on_disk(self):
        # Spec paths are relative to the fleet-local root, and credit-rates.yaml reaches
        # up into the repo's own deploy/billing — so resolve, do not just join.
        root = os.path.normpath(os.path.join(HERE, "..", ".."))
        text = read(self.SPECS)
        listed = re.findall(r"^[\w.\-]+=([^\s]+)", text, re.M)
        self.assertEqual(len(listed), 8, f"expected 8 ConfigMap sources, parsed {len(listed)}")
        for source in listed:
            self.assertTrue(os.path.isfile(os.path.normpath(os.path.join(root, source))),
                            f"ConfigMap source does not exist: {source}")


class TestUpgradeGuard(unittest.TestCase):
    """envVars is rendered into the litellm-migrations Job as well as the Deployment, and
    Job.spec.template is immutable. Without clearing the finished job, every flag change
    this file documents fails to apply cleanly: helm reports UPGRADE FAILED on the Job after
    the Deployment is already patched, so the release reads `failed` while the pods carry the
    new values (TROUBLESHOOTING.md T-26). Two scripts upgrade this release, so both must
    source the one guard."""

    SCRIPTS = {
        "setup": os.path.join(HERE, "..", "..", "scripts", "setup", "s03-litellm.sh"),
        "bridge": os.path.join(HERE, "..", "..", "scripts", "30-litellm.sh"),
    }

    def test_guard_exists_with_its_immutable_field_note(self):
        text = read(os.path.join(HERE, "helm-guard.sh"))
        self.assertIn("clear_stale_migration_job()", text)
        self.assertIn("spec.template", text)
        # Success-gated: a failed or in-flight migration must not be deleted to make a
        # deploy script green.
        self.assertIn("{.status.succeeded}", text)

    def test_every_upgrade_caller_clears_the_job_first(self):
        # Anchored at the start of a line: both files also mention `helm upgrade` in prose,
        # and a comment hit would put the call "after" the upgrade.
        call = re.compile(r"^\s*helm upgrade", re.M)
        for label, path in self.SCRIPTS.items():
            with self.subTest(script=label):
                text = read(os.path.normpath(path))
                self.assertIn("source deploy/litellm/helm-guard.sh", text)
                upgrade, guard = call.search(text), text.find("clear_stale_migration_job ")
                self.assertIsNotNone(upgrade, f"{label} no longer runs helm upgrade — re-check this guard")
                self.assertTrue(0 <= guard < upgrade.start(),
                                f"{label} upgrades before clearing the stale job, so it hits T-26")

    def test_cold_boot_budget_is_not_180s(self):
        # T-25: the import is I/O bound and takes minutes on this node class; a 180s wait
        # reports a timeout on a pod that becomes Ready later.
        for label, path in self.SCRIPTS.items():
            with self.subTest(script=label):
                self.assertNotIn("--timeout=180s", read(os.path.normpath(path)),
                                 f"{label} still waits only 180s for a boot that measures longer")


    def test_no_command_targets_the_deployment_selector_for_exec_or_logs(self):
        # `kubectl -n litellm exec|logs deploy/litellm` is a coin flip: the chart labels the
        # litellm-migrations pod with the same app.kubernetes.io/name, so the selector matches
        # both. With -c it errors out of a healthy release; without -c it runs against the
        # migrations container, which mounts /callbacks as well — a confidently wrong answer.
        bad = re.compile(r"kubectl\s+(-n\s+\S+\s+)?(exec|logs)\s+deploy/litellm")
        root = os.path.normpath(os.path.join(HERE, "..", ".."))
        scanned = []
        for base in ("scripts", os.path.join("docs"), "deploy/litellm"):
            for dirpath, _dirs, files in os.walk(os.path.join(root, base)):
                for name in files:
                    if name.endswith((".sh", ".md")):
                        scanned.append(os.path.join(dirpath, name))
        self.assertGreater(len(scanned), 10, "the scan found almost nothing — check these paths")
        offenders = []
        for path in scanned:
            for number, line in enumerate(read(path).splitlines(), 1):
                if line.lstrip().startswith("#") or "kubectl -n litellm logs deploy/litellm" == line.strip():
                    continue  # prose and the guard's own counter-example
                if bad.search(line):
                    offenders.append(f"{os.path.relpath(path, root)}:{number}")
        self.assertEqual(
            offenders, [],
            "these use the ambiguous Deployment selector; use litellm_proxy_pod (T-26)")

    def test_proxy_pod_helper_exists(self):
        text = read(os.path.join(HERE, "helm-guard.sh"))
        self.assertIn("litellm_proxy_pod()", text)
        # kubectl jsonpath is silently empty when the filter is mis-scoped: ownerReferences is
        # under .metadata, and `@.ownerReferences[...]` selects nothing — which the caller
        # reads as "no proxy pod is running" rather than as a broken query.
        self.assertIn('@.metadata.ownerReferences[0].kind=="ReplicaSet"', text)
        self.assertNotIn('@.ownerReferences', text)


if __name__ == "__main__":
    unittest.main()
