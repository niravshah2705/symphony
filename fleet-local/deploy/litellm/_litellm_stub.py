"""Shared stand-in for the `litellm` package, imported by every test in this
directory BEFORE the module under test.

The real package is a ~400MB import that these modules only need for a base class,
and pytest is not installed in the litellm image or this repo's toolchain, so the
suites run under `python3 -m unittest discover -s fleet-local/deploy/litellm
-p 'test_*.py'`. Discovery loads every test file into ONE process, and each file
guards its stub with `if "litellm" not in sys.modules` — so whichever test is loaded
first installs the stub the others then get. That makes this module a superset of
what every suite needs: adding a base class here is cheap, getting it wrong is a
confusing failure in whichever suite runs second.
"""

import sys
import types


def install() -> None:
    if "litellm" in sys.modules:
        return

    litellm = types.ModuleType("litellm")
    integrations = types.ModuleType("litellm.integrations")
    custom_logger = types.ModuleType("litellm.integrations.custom_logger")
    custom_guardrail = types.ModuleType("litellm.integrations.custom_guardrail")

    class CustomLogger:  # noqa: D101 - a base-class stand-in
        # Mirrors the real default (litellm/integrations/custom_logger.py:70). It exists
        # because ProxyLogging only walks the callback list per request when a logger
        # advertises the hook, and test_topic_guardrail asserts the advertisement.
        enforces_request_content = False

        async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
            return data

    class CustomGuardrail(CustomLogger):  # noqa: D101 - stand-in for the guardrail base
        pass

    custom_logger.CustomLogger = CustomLogger
    custom_guardrail.CustomGuardrail = CustomGuardrail
    integrations.custom_logger = custom_logger
    integrations.custom_guardrail = custom_guardrail
    litellm.integrations = integrations
    litellm.CustomLogger = CustomLogger

    sys.modules["litellm"] = litellm
    sys.modules["litellm.integrations"] = integrations
    sys.modules["litellm.integrations.custom_logger"] = custom_logger
    sys.modules["litellm.integrations.custom_guardrail"] = custom_guardrail
