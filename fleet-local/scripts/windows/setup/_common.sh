#!/usr/bin/env bash
# Windows-only shared helpers for scripts/windows/setup/*.sh — no secret value is
# printed here. The macOS/Linux tree (scripts/setup/_common.sh) has no Windows branches;
# nothing under scripts/setup/ is executed from this tree and vice versa.

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31mxx %s\033[0m\n' "$*" >&2; exit 1; }

# --- Windows host detection ---------------------------------------------------
is_windows() {
  case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

require_cmd() { # require_cmd <bin> [hint]
  command -v "$1" >/dev/null 2>&1 || die "$1 not found${2:+ — $2}"
}

# Windows-native path for arguments passed to native executables (kubectl,
# mkcert, ...) that do not understand Git Bash's /tmp or /c/... spelling.
native_path() {
  if is_windows && command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

# Python interpreter. Git Bash on Windows ships a `python3` Microsoft Store stub
# and the real interpreter is usually `python`; on Unix prefer python3.
py() {
  if [ -n "${PYTHON_BIN:-}" ]; then "$PYTHON_BIN" "$@"; return; fi
  if is_windows; then
    if command -v python >/dev/null 2>&1 && python -c 'import sys' >/dev/null 2>&1; then
      python "$@"; return
    fi
    if command -v python3 >/dev/null 2>&1 && python3 -c 'import sys' >/dev/null 2>&1; then
      python3 "$@"; return
    fi
  else
    if command -v python3 >/dev/null 2>&1; then python3 "$@"; return; fi
    if command -v python >/dev/null 2>&1; then python "$@"; return; fi
  fi
  die "python 3 is required${PYTHON_BIN:+ (PYTHON_BIN=$PYTHON_BIN failed)} — install Python 3.11+ or set PYTHON_BIN"
}

# Real resolver hosts file. On Windows, Git Bash's /etc/hosts is a private copy
# that the OS resolver ignores; the resolver reads
# %SystemRoot%\System32\drivers\etc\hosts.
hosts_file() {
  if is_windows; then
    local sysroot="/c/Windows"
    if [ -n "${SYSTEMROOT:-}" ] && command -v cygpath >/dev/null 2>&1; then
      sysroot="$(cygpath -u "$SYSTEMROOT")"
    fi
    printf '%s\n' "$sysroot/System32/drivers/etc/hosts"
  else
    printf '%s\n' /etc/hosts
  fi
}

hosts_has() { # hosts_has <hostname>
  local hf h
  hf="$(hosts_file)"
  h="$1"
  [ -f "$hf" ] || return 1
  tr -d '\r' < "$hf" | awk -v h="$h" '
    { sub(/#.*/, "") }
    { for (i = 2; i <= NF; i++) if ($i == h) found = 1 }
    END { exit !found }
  '
}

# hosts_add <ip> <host>... — appends one line for the missing hosts. On Windows
# the hosts file needs Administrator; if the current shell is not elevated this
# warns with the exact line instead of silently failing (and continues, so the
# rest of the step still runs).
hosts_add() {
  local ip h hf hw missing=() line
  ip="$1"; shift
  hf="$(hosts_file)"
  for h in "$@"; do hosts_has "$h" || missing+=("$h"); done
  [ "${#missing[@]}" -eq 0 ] && return 0
  line="$ip ${missing[*]}"
  if is_windows; then
    hw="$(cygpath -w "$hf")"
    if powershell.exe -NoProfile -NonInteractive -Command \
      "try { Add-Content -LiteralPath '$hw' -Value '$line' -Encoding ASCII -ErrorAction Stop } catch { exit 1 }" \
      >/dev/null 2>&1; then
      return 0
    fi
    warn "cannot write $hf (needs an elevated shell/hosts file already mapped)"
    warn "add this line to $hw as Administrator: $line"
    return 1
  fi
  if [ -w "$hf" ]; then
    printf '%s\n' "$line" >> "$hf"
  elif command -v sudo >/dev/null 2>&1; then
    printf '%s\n' "$line" | sudo tee -a "$hf" >/dev/null
  else
    warn "cannot write $hf (permission denied)"
    warn "add this line manually: $line"
    return 1
  fi
}

require_mkcert() {
  command -v mkcert >/dev/null 2>&1 && return 0
  if is_windows; then
    die "mkcert missing — install it (winget install FiloSottile.mkcert, or choco install mkcert) then run 'mkcert -install' from an elevated terminal"
  fi
  die "mkcert missing: brew install mkcert && mkcert -install"
}

require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    if is_windows; then
      die "docker not found — install Docker Desktop (winget install Docker.DockerDesktop) and make sure WSL2 is enabled (wsl --install, reboot)"
    fi
    die "docker not found — install Docker and make sure the daemon is running"
  fi
  docker info >/dev/null 2>&1 || die "docker daemon is not reachable — start Docker and re-run"
  if is_windows; then
    local ostype
    ostype="$(docker info --format '{{.OSType}}' 2>/dev/null | tr -d '\r')"
    [ "$ostype" = "linux" ] || die "Docker is in '${ostype:-unknown}' container mode — kind needs Linux containers (Docker Desktop tray menu -> Switch to Linux containers)"
  fi
}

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

# env_file_value <KEY> <path> -> value from a KEY=VALUE .env file (CRLF-safe)
env_file_value() { tr -d '\r' < "${2:-deploy/flexprice/.env}" | sed -n "s/^$1=//p" | head -1; }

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
