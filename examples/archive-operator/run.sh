#!/usr/bin/env bash
# One scheduled pass: `archive sync` then `archive verify` for every *.json config in a directory, in name
# order. Stops at the first failing step and exits with its status. Safe to rerun after any failure.
# usage: run.sh <config-directory>
set -euo pipefail

(($# == 1)) || { echo "usage: $0 <config-directory>" >&2; exit 2; }
shopt -s nullglob
configs=("$1"/*.json)
((${#configs[@]})) || { echo "no *.json configs in $1" >&2; exit 2; }

# CROSSECUTE_BIN only lets the tests substitute the command.
crossecute="${CROSSECUTE_BIN:-crossecute}"

for config in "${configs[@]}"; do
  for step in sync verify; do
    echo "archive $step $config"
    "$crossecute" archive "$step" "$config" || {
      status=$?
      echo "failed: archive $step $config" >&2
      exit "$status"
    }
  done
done
