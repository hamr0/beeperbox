#!/usr/bin/env bash
# supervision-check.sh <image_ref>
#
# Boots the full container from <image_ref> ONCE on a FRESH profile, waits for
# Beeper's API and the entrypoint's "half-dead guard armed" line, then asserts
# that the supervisor repairs two failures: (1) the MCP server is killed, and
# tools/list answers again on the published port from a new process; (2) the
# process that owns the API port is frozen (SIGSTOP: connections are accepted,
# nothing answers), and the entrypoint recycles Beeper until the API answers.
# Then (3) `docker stop`, with Docker's default limit, ends it with exit 0.
# Exits non-zero otherwise. All checks run even if an earlier one fails.
#
# Timing: interval 20s x grace 3, not the defaults (10 x 6). After a recycle
# Beeper has interval x grace to answer before it is recycled again, so that
# product stays at the default's 60s; a shorter one can recycle in a loop. Fewer
# checks of a longer interval only shorten the hang detection (each hung check
# also waits out the probe's 10s limit): about 90s instead of 120s.
#
# Used by mcp-test.yml, release.yml's verify job and beeper-next.yml's amd64
# gate. Needs docker and curl; inside the image: pgrep and netstat.
set -u

IMAGE="${1:?usage: supervision-check.sh <image_ref>}"
NAME=supervision-check-$$   # unique per run so concurrent gates don't collide
INTERVAL=20
GRACE=3

# shellcheck disable=SC2329  # invoked indirectly via the EXIT trap below
cleanup() { docker rm -fv "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

dump_logs() { docker logs "$NAME" 2>&1 | grep -v 'dbus/bus.cc' | tail -40; }
abort() { echo "FAIL: $1"; dump_logs; echo "=== SUPERVISION CHECK FAILED ==="; exit 1; }
logged() { docker logs "$NAME" 2>&1 | grep -c "$1"; }
api_answers() { curl -sf --max-time 5 "http://127.0.0.1:${API_PORT}/v1/spec" >/dev/null 2>&1; }
mcp_pid() { docker exec "$NAME" pgrep -f '^node /opt/mcp/server.js'; }
mcp_answers() {
  curl -sf --max-time 5 -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
    "http://127.0.0.1:${MCP_PORT}/" 2>/dev/null | grep -q '"tools"'
}

docker run -d --name "$NAME" -p 127.0.0.1::23375 -p 127.0.0.1::23380 \
  -e BEEPERBOX_SUPERVISE_INTERVAL="$INTERVAL" -e BEEPERBOX_SUPERVISE_API_GRACE="$GRACE" \
  "$IMAGE" >/dev/null || { echo "FAIL: container did not start"; exit 1; }
MCP_PORT=$(docker port "$NAME" 23375/tcp | head -1 | sed 's/.*://')
[ -n "$MCP_PORT" ] || abort "could not resolve the published MCP port"
API_PORT=$(docker port "$NAME" 23380/tcp | head -1 | sed 's/.*://')
[ -n "$API_PORT" ] || abort "could not resolve the published API port"

deadline=$((SECONDS + 180))
until api_answers && [ "$(logged 'half-dead guard armed')" -gt 0 ]; do
  [ "$SECONDS" -lt "$deadline" ] || abort "API up and guard armed: not within 180s"
  sleep 2
done
echo "PASS: beeper API up and half-dead guard armed (after ${SECONDS}s)"

failed=0

# 1: the MCP server dies.
old=$(mcp_pid)
[ -n "$old" ] && mcp_answers || abort "MCP server not answering before the kill"
docker exec "$NAME" bash -c "kill -KILL $old" || abort "could not kill the MCP server (pid $old)"
start=$SECONDS
new=""
while [ $((SECONDS - start)) -lt $((INTERVAL + 30)) ]; do
  new=$(mcp_pid) && [ "$new" != "$old" ] && mcp_answers && break
  new=""
  sleep 2
done
if [ -n "$new" ]; then
  echo "PASS: killed MCP server (pid $old) relaunched as pid $new, tools/list answers ($((SECONDS - start))s)"
else
  echo "FAIL: MCP server not back $((SECONDS - start))s after kill -KILL"
  failed=1
fi

# 2: Beeper hangs.
owner=$(docker exec "$NAME" netstat -ltnp 2>/dev/null \
  | awk '$4 == "127.0.0.1:23373" && $6 == "LISTEN" { split($7, a, "/"); print a[1] }')
case $owner in ''|*[!0-9]*) abort "could not find the process listening on 127.0.0.1:23373" ;; esac
recycles=$(logged 'recycling beepertexts')
docker exec "$NAME" bash -c "kill -STOP $owner" || abort "could not stop pid $owner"
curl -s --max-time 5 "http://127.0.0.1:${API_PORT}/v1/spec" >/dev/null 2>&1
rc=$?
[ "$rc" -eq 28 ] || abort "API does not hang after SIGSTOP of pid $owner (curl exit $rc, want 28)"
echo "[..] pid $owner stopped, API hangs"
start=$SECONDS
until api_answers && [ "$(logged 'recycling beepertexts')" -gt "$recycles" ]; do
  [ $((SECONDS - start)) -lt 200 ] || break
  sleep 2
done
if api_answers && [ "$(logged 'recycling beepertexts')" -gt "$recycles" ]; then
  echo "PASS: hung Beeper recycled and the API answers again ($((SECONDS - start))s)"
else
  echo "FAIL: hung Beeper not recovered after $((SECONDS - start))s"
  failed=1
fi

# 3: docker stop. An entrypoint that acts on SIGTERM too late is killed (137).
# Right after a recycle is when a supervisor is most likely to be mid-pause.
start=$SECONDS
docker stop "$NAME" >/dev/null || abort "docker stop failed"
code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
if [ "$code" = 0 ]; then
  echo "PASS: docker stop exited 0 ($((SECONDS - start))s)"
else
  echo "FAIL: docker stop exit code $code after $((SECONDS - start))s, want 0"
  failed=1
fi

if [ "$failed" -ne 0 ]; then
  dump_logs
  echo "=== SUPERVISION CHECK FAILED ==="
  exit 1
fi
echo "=== SUPERVISION CHECK PASSED ==="
