# fleet_control / flexprice database access for the scripts/fixes family.
#
# The caller MUST define `k()` (the kubectl wrapper each script carries) and source this AFTER it.
# It exports PGPW, PGPOD and fp(); a script whose psql flags differ (-tA -F'|' -c, a heredoc, a
# second database) keeps its own command and uses "$PGPOD".
#
# Why the pod is RESOLVED and never named. `flexprice` runs two postgres-shaped StatefulSets:
#   flexprice-postgres    the server (container `postgres`, the data)
#   flexprice-postgresql  the compat psql CLIENT SHELL (container `psql`, PGHOST -> the server),
#                         created by scripts/setup/s03-litellm.sh
# Both pods carry `app.kubernetes.io/component=postgres`, and the shell is the first thing an
# operator scales to 0 when the node runs short on memory — it costs 1Gi and answers nothing of its
# own. So `kubectl exec flexprice-postgresql-0` fails on a perfectly healthy cluster, which is what
# happened to every t* script at once. Selecting on the container name reaches the server in either
# state, and the queries are identical because the shell only ever proxied them.

PGPW=${PGPW:-$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)}
[ -n "$PGPW" ] || { echo "no flexprice-postgresql/password secret in flexprice" >&2; exit 1; }

PGPOD=$(k -n flexprice get pods -l app.kubernetes.io/component=postgres --field-selector=status.phase=Running -o json |
  jq -r '[.items[] | select([.spec.containers[].name] | index("psql") | not)][0].metadata.name // empty')
[ -n "$PGPOD" ] || {
  echo "no Running fleet_control postgres pod in flexprice — bring the stack up first" >&2; exit 1; }
k -n flexprice exec -i "$PGPOD" -- pg_isready -U flexprice >/dev/null || {
  echo "postgres pod $PGPOD is not accepting connections" >&2; exit 1; }

# The password travels in the pod's env, never in argv, so it appears in no log line and never
# crosses a namespace as a process argument.
fp() { k -n flexprice exec -i "$PGPOD" -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }
