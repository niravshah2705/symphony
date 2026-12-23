#!/usr/bin/env bash
# Small shared helpers for scripts/setup/*.sh — no secret value is printed here.
say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31mxx %s\033[0m\n' "$*" >&2; exit 1; }

# kubectl context of the fleet cluster (never assume the "current" one).
CTX="${KUBE_CONTEXT:-kind-flexprice-local}"
kc() { kubectl --context "$CTX" "$@"; }

ensure_helm_repos() {
  helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx >/dev/null
  helm repo add metrics-server https://kubernetes-sigs.github.io/metrics-server/ >/dev/null
  helm repo update >/dev/null
}

# secret_value <ns> <secret> <key> -> decoded value on stdout. Values are only
# ever piped straight into another --from-literal / env; never echo the result.
secret_value() { kc -n "$1" get secret "$2" -o jsonpath="{.data.$3}" | base64 -d; }

# env_file_value <KEY> <path> -> value from a KEY=VALUE .env file
env_file_value() { sed -n "s/^$1=//p" "${2:-deploy/flexprice/.env}" | head -1; }

# load_fleet_env [path] — ingest the operator credentials from the gitignored .env at the
# fleet-local root (callers cd there first), so a step behaves the same from a shell that
# never exported the variables. Values go straight into the environment and are never
# printed. A CRLF-authored line would otherwise reach a Secret as "<value>\r":
# oauth2-proxy sends that verbatim as the client_secret and Google rejects it as
# unauthorized_client with no useful message, so every value loses whitespace and CR here.
# Only the listed keys are touched, and only when non-empty, so an already-exported value
# is normalised rather than replaced.
load_fleet_env() {
  local f="${1:-.env}" v
  [ -f "$f" ] || return 0
  set -a; . "$f"; set +a
  for v in GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET OPENROUTER_API_KEY; do
    [ -n "${!v:-}" ] || continue
    printf -v "$v" '%s' "$(printf %s "${!v}" | tr -d ' \t\r\n')"
    export "$v"
  done
}
