#!/usr/bin/env bash
# roll-decision-check.sh — table-driven check of scripts/roll-decision.sh.
# Pure (no docker/network); needs bash + jq. Exit 1 on any failing case.
# Used by mcp-test.yml (PR gate) and release.yml's verify job.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SUT="$HERE/roll-decision.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fails=0

NB=4.3.340
NR=aaa111aaa111aaa111
BK=io.beeperbox.beeper-version
RK=org.opencontainers.image.revision

# case <name> <expected> <config-json | -> [new_beeper] [new_rev]
case_() {
  local name="$1" want="$2" json="$3" nb="${4:-$NB}" nr="${5:-$NR}" f got
  if [ "$json" = "-" ]; then f="-"; else f="$tmp/cfg.json"; printf '%s' "$json" > "$f"; fi
  got="$(bash "$SUT" "$f" "$nb" "$nr" 2>/dev/null)"
  if [ "$got" = "$want" ]; then echo "PASS $name"; else echo "FAIL $name (want '$want', got '$got')"; fails=$((fails+1)); fi
}
amd() { printf '{"%s":"%s","%s":"%s"}' "$BK" "$1" "$RK" "$2"; }   # labels object
multi() { printf '{"linux/amd64":{"config":{"Labels":%s}},"linux/arm64":{"config":{"Labels":%s}}}' "$1" "${2:-$1}"; }
single() { printf '{"config":{"Labels":%s}}' "$1"; }

case_ "no :latest -> skip-first-publish"        skip-first-publish -
case_ "same beeper + same rev -> no-roll"       no-roll  "$(multi "$(amd $NB $NR)")"
case_ "different beeper -> roll"                roll     "$(multi "$(amd 4.3.123 $NR)")"
case_ "different rev -> roll"                   roll     "$(multi "$(amd $NB bbb222)")"
case_ "missing beeper label -> roll"            roll     "$(multi "{\"$RK\":\"$NR\"}")"
case_ "missing rev label -> roll"               roll     "$(multi "{\"$BK\":\"$NB\"}")"
case_ "no labels at all -> roll"                roll     '{"linux/amd64":{"config":{}}}'
case_ "multi-arch: amd64 matches -> no-roll (arm64 ignored)" no-roll "$(multi "$(amd $NB $NR)" "$(amd 1.0.0 zzz)")"
case_ "multi-arch: amd64 differs, arm64 matches -> roll"     roll    "$(multi "$(amd 1.0.0 zzz)" "$(amd $NB $NR)")"
case_ "single-image object, same -> no-roll"    no-roll  "$(single "$(amd $NB $NR)")"
case_ "single-image object, different -> roll"  roll     "$(single "$(amd 4.3.123 $NR)")"
case_ "single-image object, no labels -> roll"  roll     '{"config":{}}'

# usage errors must exit nonzero
if bash "$SUT" >/dev/null 2>&1; then echo "FAIL no args -> nonzero exit"; fails=$((fails+1)); else echo "PASS no args -> nonzero exit"; fi
if bash "$SUT" - "" x >/dev/null 2>&1; then echo "FAIL empty arg -> nonzero exit"; fails=$((fails+1)); else echo "PASS empty arg -> nonzero exit"; fi

[ "$fails" -eq 0 ] && echo "roll-decision-check: all passed" || echo "roll-decision-check: $fails FAILED"
[ "$fails" -eq 0 ]
