"""Rate card reader for the LiteLLM callback.

A Python mirror of packages/shared-core/src/billing/credit-rates.js: it answers the
same question (what does this run cost, in integer token credits) from the same
single author of rupee-per-token prices, `deploy/billing/credit-rates.yaml`.

Why the arithmetic lives here as well as in JS: the callback is the only emitter that
sees every model call, including the harness runtimes that never go through
`recordUsage`. Computing the figure at the emitter keeps one number per call.

Exactness, not approximation. The JS version sums `tokens x scaled6(price)` over BigInt
and rounds ONCE at the credit boundary (`tokenCreditsFromTokens`, credit-rates.js:465).
Python ints are BigInt, so this file uses ints throughout — never float, never Decimal,
never round(). `deploy/billing/credit-rates-parity.test.js` pins both sides against the
same vectors, so a divergence in either language is a test failure rather than an
invoice.

The card is loaded once per process, like the JS memo. A rate change is a redeploy:
a debit and the invoice reconciled against it months later must be computable from the
same numbers.

If the card is absent or unreadable, pricing is disabled for this process and every
event carries `token_credits="0"` with `rate_match="Missing"`. That is deliberately not
fatal: raising here would kill the whole callback, and losing all usage events is worse
than a visible zero. `flexprice_rate_card_missing` is the line to alert on.
"""

import logging
import os
import re

logger = logging.getLogger("flexprice_credit_rates")

SCHEMA_VERSION = 1
TOKEN_CREDITS_PER_CREDIT = 100
PER_MTOK_DP = 6
PRICE_DP = 6

# Same grammar as credit-rates.js MONEY_STRING_RE: a non-negative decimal of at most
# six places, as a STRING. A YAML number is refused rather than coerced, because "87.00"
# and 87 are not the same thing on a money path.
MONEY_RE = re.compile(r"^\d+(\.\d{1,6})?$")

PRICE_KEYS = {
    "input_inr_per_mtok": "input",
    "output_inr_per_mtok": "output",
    "cache_read_inr_per_mtok": "cacheRead",
    "cache_write_inr_per_mtok": "cacheWrite",
}
REQUIRED_PRICE_KEYS = ("input_inr_per_mtok", "output_inr_per_mtok")

CARD_FILE_ENV = "FLEET_CREDIT_RATES_FILE"
# /callbacks is the read-only mount of the litellm-callback ConfigMap (values-base.yaml
# volumes/volumeMounts), and the setup scripts put credit-rates.yaml in that ConfigMap
# alongside the callback sources.
DEFAULT_CARD_PATHS = (
    "/callbacks/credit-rates.yaml",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "credit-rates.yaml"),
)


class CreditRatesError(Exception):
    """`kind` is `missing` | `invalid` — the boot log keys off it."""

    def __init__(self, kind, message):
        super().__init__(message)
        self.name = "CreditRatesError"
        self.kind = kind


def scaled6(price):
    """A validated decimal string -> integer scaled to PRICE_DP places.

    Split on the point rather than multiplying by a power of ten: 261 * 10**6 is exact,
    but 217.5 through a float is not, and this feeds the same digit arithmetic as JS.
    """
    text = str(price).strip()
    if not MONEY_RE.match(text):
        raise CreditRatesError("invalid", f"not a decimal price string: {price!r}")
    int_part, _, frac_part = text.partition(".")
    frac_part = (frac_part + "0" * PRICE_DP)[:PRICE_DP]
    return int(int_part) * 10 ** PRICE_DP + int(frac_part)


def round_div(numerator, denominator):
    """Half-up on non-negative inputs, identical to money-wire.js `roundDiv`.

    JS computes `q, r = divmod(n, d)` then adds one when `2r >= d`. With n = qb + r,
    `(2n + d) // 2d` = `q + (2r + d) // 2d`, and the second term is 1 exactly when
    `2r >= d` — same answer, one line. Negative inputs never occur: token counts and
    prices are both non-negative, which is what makes the two spellings equivalent
    (JS rounds halves away from zero, this rounds halves up).
    """
    return (2 * numerator + denominator) // (2 * denominator)


def _read_row(where, row):
    if not isinstance(row, dict):
        raise CreditRatesError("invalid", f"{where} must be a mapping of *_inr_per_mtok prices")
    for key in row:
        if key not in PRICE_KEYS:
            raise CreditRatesError("invalid", f"{where}: unknown price key {key!r}")
    out = {}
    for key, field in PRICE_KEYS.items():
        value = row.get(key)
        if value is None:
            if key in REQUIRED_PRICE_KEYS:
                # An absent key is not a zero: it would bill a real model at nothing.
                raise CreditRatesError("invalid", f"{where}: missing {key}")
            out[field] = "0"
            continue
        if not isinstance(value, str) or not MONEY_RE.match(value):
            raise CreditRatesError(
                "invalid", f"{where}.{key} must be a quoted decimal string, got {value!r}"
            )
        out[field] = value
    return out


def _scalar(text):
    """One mapping value: a quoted string, a bare token, or null. Comments are dropped."""
    text = text.strip()
    if text.startswith('"'):
        end = text.find('"', 1)
        if end < 0:
            raise CreditRatesError("invalid", f"unterminated quote in {text!r}")
        return text[1:end]
    if text.startswith("'"):
        end = text.find("'", 1)
        if end < 0:
            raise CreditRatesError("invalid", f"unterminated quote in {text!r}")
        return text[1:end]
    value = text.split(" #", 1)[0].strip()
    return None if value in ("", "null", "~") else value


def _mini_parse(text):
    """Read the card's price sections without a YAML dependency.

    Scoped on purpose: `models`, `providers`, `defaults.model`, and `schema_version`, in
    the two-block indentation the file uses. Anything it cannot classify raises rather
    than guessing, because a silently-skipped row is a model priced from `defaults`. The
    full card is still validated by the JS loader in CI (deploy/billing/credit-rates.test.js),
    so this parser never sees a file the platform has not already accepted — and
    credit-rates-parity.test.js compares its output against pyyaml's for the same bytes.

    Model keys legitimately contain a colon (`openrouter/nvidia/x:free`), which is why a
    block-opening line is detected by a trailing ':' and a scalar line by ': '.
    """
    out = {"schema_version": None, "models": {}, "providers": {}, "defaults": {}}
    section = None
    entry = None  # the current model/provider name, or "model" inside defaults
    for raw_line in text.splitlines():
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        line = raw_line.strip()
        if indent == 0:
            entry = None
            if not line.endswith(":"):
                key, sep, value = line.partition(": ")
                if not sep:
                    raise CreditRatesError("invalid", f"unclassified top-level line: {raw_line!r}")
                if key == "schema_version":
                    out["schema_version"] = _scalar(value)
                section = None if key in out else key
                continue
            section = line[:-1].strip()
            if section not in ("models", "providers", "defaults"):
                out.setdefault(section, {})
            continue
        if section not in ("models", "providers", "defaults"):
            continue  # fx/reconcile/limits/packages are not this module's business
        if line.endswith(":"):
            name = line[:-1].strip()
            if section == "defaults":
                entry = name
                out["defaults"][name] = {}
            else:
                entry = name
                out[section][name] = {}
            continue
        key, sep, value = line.partition(": ")
        if not sep or entry is None:
            raise CreditRatesError("invalid", f"unclassified price line: {raw_line!r}")
        target = out["defaults"][entry] if section == "defaults" else out[section][entry]
        target[_scalar(key)] = _scalar(value)
    return out


def _read_card(text):
    try:
        import yaml  # noqa: PLC0415 - present in the litellm image, absent in a bare python3
    except ImportError:
        return _mini_parse(text)
    raw = yaml.safe_load(text)
    if not isinstance(raw, dict):
        raise CreditRatesError("invalid", "card is not a mapping")
    return raw


def load_card(paths=None):
    """Parse the card into `{models, providers, defaults}`, rows normalized to
    `{input, output, cacheRead, cacheWrite}` — the same shape credit-rates.js hands back."""
    candidates = [paths] if isinstance(paths, str) else list(paths or DEFAULT_CARD_PATHS)
    chosen = None
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            chosen = candidate
            break
    if chosen is None:
        raise CreditRatesError("missing", f"no rate card found at any of {candidates}")

    with open(chosen, encoding="utf-8") as handle:
        raw = _read_card(handle.read())
    if not isinstance(raw, dict):
        raise CreditRatesError("invalid", f"{chosen}: card is not a mapping")
    version = raw.get("schema_version")
    if str(version) != str(SCHEMA_VERSION):
        raise CreditRatesError("invalid", f"{chosen}: unsupported schema_version {version!r}")

    models = {}
    for name, row in (raw.get("models") or {}).items():
        models[str(name)] = _read_row(f"models.{name}", row)
    providers = {}
    for name, row in (raw.get("providers") or {}).items():
        providers[str(name).strip().lower()] = _read_row(f"providers.{name}", row)
    defaults = raw.get("defaults")
    if not isinstance(defaults, dict) or "model" not in defaults:
        raise CreditRatesError("invalid", f"{chosen}: defaults.model is required")
    defaults_row = _read_row("defaults.model", defaults["model"])
    return {"file": chosen, "models": models, "providers": providers,
            "defaults": {"model": defaults_row}}


_CARD = None
_CARD_FAILED = False


def rate_card():
    """The memoised card, or None once loading has failed.

    `None` is the state that makes `token_credits` an honest zero instead of an
    invented price: callers get `rate_match="Missing"` on every event and the boot log
    says so once.
    """
    global _CARD, _CARD_FAILED  # noqa: PLW0603 - module-level memo, mirroring the JS CARDS map
    if _CARD is not None or _CARD_FAILED:
        return _CARD
    try:
        _CARD = load_card(os.environ.get(CARD_FILE_ENV) or None)
        logger.info(
            "flexprice_credit_rates_loaded file=%s models=%d providers=%d",
            _CARD["file"], len(_CARD["models"]), len(_CARD["providers"]),
        )
    except CreditRatesError as exc:
        _CARD_FAILED = True
        logger.error("flexprice_rate_card_missing kind=%s error=%s", exc.kind, exc)
        _CARD = None
    return _CARD


def reset_card():
    """Drop the memo — for tests and for a script that reloads a fixture."""
    global _CARD, _CARD_FAILED  # noqa: PLW0603
    _CARD = None
    _CARD_FAILED = False


def price_for(card, model=None, provider=None):
    """Card row -> provider row -> defaults, and HOW it was found.

    The ladder is `priceFor` (credit-rates.js:438-446) line for line. `match` is not
    decoration: `Default` means the number is a guess, and a guess that is not counted is
    a guess that is never fixed.
    """
    key = str(model or "").strip()
    named = card["models"].get(key) if key else None
    if named:
        return dict(named, match="Card")
    via_provider = card["providers"].get(str(provider or "").strip().lower())
    if via_provider:
        return dict(via_provider, match="Provider")
    return dict(card["defaults"]["model"], match="Default")


def _token_count(where, value):
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        raise ValueError(f"credit_rates: {where} must be a non-negative whole token count")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f"credit_rates: {where} must be a whole token count, got {value!r}")
    try:
        n = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"credit_rates: {where} is not a token count: {value!r}") from exc
    if n < 0:
        raise ValueError(f"credit_rates: {where} must be non-negative, got {n}")
    return n


def token_credits_from_tokens(counts, prices):
    """Token counts -> integer token credits at ONE rounding, on the digit strings.

    `counts` uses the JS field names (`inputTokens`, `outputTokens`, `cacheReadTokens`,
    `cacheWriteTokens`) so a vector reads identically in both languages.
    """
    scaled = 0
    u = counts if isinstance(counts, dict) else {}
    for field, price_key in (
        ("inputTokens", "input"), ("outputTokens", "output"),
        ("cacheReadTokens", "cacheRead"), ("cacheWriteTokens", "cacheWrite"),
    ):
        tokens = _token_count(field, u.get(field))
        if not tokens:
            continue
        price = str(prices.get(price_key) or "0")
        scaled += tokens * scaled6(price)
    denominator = 10 ** (PER_MTOK_DP + PRICE_DP)
    return round_div(scaled * TOKEN_CREDITS_PER_CREDIT, denominator)


def price_run(model=None, provider=None, counts=None, card=None):
    """One call's charge: `(token_credits, rate_match)`.

    A zero-usage call (a failure, an empty completion) is a real zero, not a missing
    price, so it never reaches the card fallback noise.
    """
    active = card if card is not None else rate_card()
    if active is None:
        return 0, "Missing"
    prices = price_for(active, model=model, provider=provider)
    return token_credits_from_tokens(counts or {}, prices), prices["match"]
