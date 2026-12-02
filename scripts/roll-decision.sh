#!/usr/bin/env bash
# roll-decision.sh <latest-image-config-json-file | -> <new_beeper> <new_rev>
#
# Pure decision for release.yml's ":latest -> :previous" roll. No docker, no
# network: the workflow fetches the config JSON and does the actual roll.
#   arg 1  file holding `docker buildx imagetools inspect --format '{{json .Image}}'`
#          of the current :latest, or "-" when there is no :latest yet
#   stdout exactly one of: skip-first-publish | no-roll | roll
#   stderr the human log line for the workflow log
# Exit 2 on bad usage; nonzero if the JSON cannot be read.
set -euo pipefail

if [ "$#" -ne 3 ] || [ -z "$1" ] || [ -z "$2" ] || [ -z "$3" ]; then
  echo "usage: roll-decision.sh <latest-config-json-file|-> <new_beeper> <new_rev>" >&2
  exit 2
fi
cfg_file="$1" new_beeper="$2" new_rev="$3"
IMG="${IMG:-ghcr.io/OWNER/beeperbox}"

if [ "$cfg_file" = "-" ]; then
  echo "no existing :latest yet — skipping :previous roll (first publish)" >&2
  echo skip-first-publish
  exit 0
fi
[ -r "$cfg_file" ] || { echo "roll-decision.sh: cannot read $cfg_file" >&2; exit 2; }

label() { jq -r --arg k "$1" '(.["linux/amd64"] // .) | .config.Labels[$k] // ""' "$cfg_file"; }
cur_beeper="$(label io.beeperbox.beeper-version)"
cur_rev="$(label org.opencontainers.image.revision)"
if [ -n "$cur_beeper" ] && [ -n "$cur_rev" ] && [ "$cur_beeper" = "$new_beeper" ] && [ "$cur_rev" = "$new_rev" ]; then
  echo "no roll: :latest is already Beeper $cur_beeper @ ${cur_rev:0:12}; :previous unchanged" >&2
  echo no-roll
else
  echo "rolled $IMG:latest -> $IMG:previous (was Beeper '${cur_beeper:-unlabelled}' @ '${cur_rev:0:12}'; publishing Beeper $new_beeper @ ${new_rev:0:12})" >&2
  echo roll
fi
