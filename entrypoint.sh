#!/bin/bash
set -e

echo "=== beeperbox ==="

# Forward SIGTERM/SIGINT to Beeper so docker stop triggers a clean shutdown
# (matrix sync flush, sqlite checkpoint). Set first, so a stop during startup is
# not lost. The watcher goes first: its recycle would SIGKILL a Beeper that is
# still flushing.
BEEPER_PID=""
WATCH_PID=""
stop_beeper() {
  kill "$WATCH_PID" 2>/dev/null || true
  kill -TERM "$BEEPER_PID" 2>/dev/null || true
}
STOPPING=0
trap 'STOPPING=1; stop_beeper' TERM INT

eval $(dbus-launch --sh-syntax)

# `docker restart` re-runs this entrypoint but preserves the container's
# writable layer, so Xvfb's lock from the previous boot survives in /tmp.
# A stale /tmp/.X99-lock makes Xvfb see ":99 already active", half-init the
# display, and segfault — wedging the whole stack. Recreate clears /tmp, which
# is why only `docker rm` recovered. Remove the stale lock so restart works.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

Xvfb :99 -screen 0 1024x768x24 -ac &
sleep 1
echo "[ok] xvfb"

openbox &
sleep 1
echo "[ok] openbox"

# VNC auth: set VNC_PASSWORD to require a password on the noVNC/VNC connection
# (x11vnc serves RFB security type 2 instead of None). Unset keeps the
# password-less behavior, which is safe only while :6080 stays loopback-only
# (the documented compose default). Mirrors the opt-in MCP_AUTH_TOKEN pattern.
if [ -n "${VNC_PASSWORD:-}" ]; then
  x11vnc -storepasswd "$VNC_PASSWORD" /tmp/.vncpass >/dev/null 2>&1
  VNC_AUTH=(-rfbauth /tmp/.vncpass)
  echo "[ok] x11vnc auth: password required (VNC_PASSWORD set)"
else
  VNC_AUTH=(-nopw)
  echo "[!!] x11vnc auth: OPEN — no VNC_PASSWORD set; keep :6080 loopback-only"
fi
x11vnc -display :99 -forever "${VNC_AUTH[@]}" -shared -rfbport 5900 &
sleep 1
echo "[ok] x11vnc"

websockify --web /usr/share/novnc 6080 localhost:5900 &
sleep 1
echo "[ok] novnc -> http://localhost:6080/vnc.html"

echo "[..] starting beeper desktop"
# do not pass --disable-gpu: recent beeper builds bail in their crash-reporter
# init when the gpu process is disabled, leaving a black vnc screen.
#
# --use-angle=swiftshader pins software GL to the SwiftShader that ships inside
# the AppImage. We used to leave the backend to chromium's own fallback (mesa
# via libgl1-mesa-dri), but from beeper 4.3.123 that path stalls the renderer
# under Xvfb: the window is created and never mapped, so the login screen never
# paints — while the API still comes up and the healthcheck stays green (#27).
# scripts/first-paint-check.sh is the gate for this.
launch_beeper() {
  /opt/beeper/beepertexts --no-sandbox --disable-dev-shm-usage --use-angle=swiftshader 2>&1 &
  BEEPER_PID=$!
}

# beeper api binds to 127.0.0.1:23373 — forward 0.0.0.0:23380 -> 127.0.0.1:23373 so docker can expose it.
# we used to target [::1]:23373 over ipv6, but some hosts (and containers with ipv6 disabled)
# can't reach the v6 loopback, so the forwarder silently dropped traffic. ipv4 works everywhere.
socat TCP4-LISTEN:23380,fork,reuseaddr TCP4:127.0.0.1:23373 &
echo "[ok] socat forwarder 0.0.0.0:23380 -> 127.0.0.1:23373"

# ─── supervision ──────────────────────────────────────────────────
# Beeper dying or hanging leaves MCP and the forwarder ANSWERING while every
# tool call fails, so each process gets its own small job: one restarts MCP,
# the main script waits for Beeper, one watcher per Beeper probes its API.
# NOTE: `set -e` is active, also in the background jobs and the trap. Guard
# every command that can fail.
SUPERVISE=${BEEPERBOX_SUPERVISE:-1}
SUPERVISE_INTERVAL=${BEEPERBOX_SUPERVISE_INTERVAL:-10}    # seconds between checks, and before a relaunch
SUPERVISE_API_GRACE=${BEEPERBOX_SUPERVISE_API_GRACE:-6}   # failed checks in a row (after up) before recycle: ~1 min refusing, ~2 min hanging
# Sanitize to positive integers. A non-numeric value makes `sleep`/`-ge` fail
# instantly and would spin a loop at 100% CPU (and hammer the API probe); 0
# is a no-wait spin too. Fall back to the documented default on anything else.
case $SUPERVISE_INTERVAL in ''|*[!0-9]*) SUPERVISE_INTERVAL=10 ;; esac
case $SUPERVISE_API_GRACE in ''|*[!0-9]*) SUPERVISE_API_GRACE=6 ;; esac
[ "$SUPERVISE_INTERVAL" -ge 1 ] 2>/dev/null || SUPERVISE_INTERVAL=10
[ "$SUPERVISE_API_GRACE" -ge 1 ] 2>/dev/null || SUPERVISE_API_GRACE=6

# beeperbox-mcp http transport — wraps the beeper api with a normalized,
# opinionated tool surface for ai agent runtimes (claude code, cursor,
# bareagent, etc.). reads BEEPER_TOKEN from env to authenticate against
# the local beeper api.
while true; do
  node /opt/mcp/server.js || true
  [ "$SUPERVISE" = "1" ] || break
  echo "[!!] beeperbox-mcp exited — relaunching"
  sleep "$SUPERVISE_INTERVAL" || true
done &
echo "[ok] beeperbox-mcp on 0.0.0.0:23375"

echo ""
echo "=== ready ==="
echo "  novnc: http://localhost:6080/vnc.html (one-time login)"
echo "  api:   http://localhost:23373"
echo "  first time? log in via novnc, then turn on Settings > Developers > API (and Start API on launch)"

# Recycle the Beeper with PID $1 if its API stays down. Never before the API has
# answered once since the container started: the user may have it turned off, and
# recycling then would only interrupt the login. A file holds that for the next
# Beeper's watcher. The main loop kills this watcher as soon as its Beeper exits.
API_WAS_UP=/tmp/.beeper-api-was-up
rm -f "$API_WAS_UP"
watch_api() {
  local down=0
  while true; do
    sleep "$SUPERVISE_INTERVAL" || true
    if curl -sf --max-time 10 http://127.0.0.1:23373/v1/spec > /dev/null 2>&1; then
      [ -e "$API_WAS_UP" ] || echo "[ok] beeper api -> http://localhost:23373 — half-dead guard armed"
      : > "$API_WAS_UP"
      down=0
    elif [ -e "$API_WAS_UP" ]; then
      down=$((down + 1))
      [ "$down" -ge "$SUPERVISE_API_GRACE" ] || continue
      echo "[!!] beeper api down ${down} checks but process alive — recycling beepertexts (half-dead guard)"
      kill -TERM "$1" 2>/dev/null || true
      sleep 3 || true
      kill -KILL "$1" 2>/dev/null || true
      return 0
    fi
  done
}

if [ "$SUPERVISE" = "1" ]; then
  echo "[ok] supervising beepertexts (interval ${SUPERVISE_INTERVAL}s, api-down grace ${SUPERVISE_API_GRACE})"
else
  echo "[ok] supervision disabled (BEEPERBOX_SUPERVISE=$SUPERVISE) — waiting on beepertexts"
fi

while [ "$STOPPING" = "0" ]; do
  launch_beeper
  if [ "$SUPERVISE" = "1" ]; then
    watch_api "$BEEPER_PID" &
    WATCH_PID=$!
  fi
  # A signal that landed during the launch found no PID to forward to.
  [ "$STOPPING" = "0" ] || stop_beeper
  # Re-wait: a trap interrupts `wait` while Beeper is still flushing.
  while kill -0 "$BEEPER_PID" 2>/dev/null; do
    wait "$BEEPER_PID" 2>/dev/null || true
  done
  kill "$WATCH_PID" 2>/dev/null || true
  [ "$SUPERVISE" = "1" ] && [ "$STOPPING" = "0" ] || break
  echo "[!!] beepertexts exited — relaunching"
  sleep "$SUPERVISE_INTERVAL" &
  wait $! || true   # unlike a plain sleep, `wait` lets the trap run at once
done
