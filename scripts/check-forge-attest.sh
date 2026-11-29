#!/usr/bin/env bash
# Runs Forge Attest's own safe-eip712 reader and hash derivation over the typed data
# the Solidity tests write, and checks the safeTxHash matches the SDK's. Run after `forge test`.
# Needs git, jq, cast and network access to clone Forge Attest.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# The Forge Attest version the SDK exports, read from ts/src/forgeAttest.ts.
pin() { sed -n "s/^export const $1 = \"\(.*\)\";$/\1/p" "$root/ts/src/forgeAttest.ts"; }
repo="$(pin FORGE_ATTEST_REPO)"
commit="$(pin FORGE_ATTEST_COMMIT)"
[[ "$repo" == https://* && "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Forge Attest pin not found in ts/src/forgeAttest.ts" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git -C "$work" init -q
git -C "$work" fetch -q --depth 1 "$repo" "$commit"
git -C "$work" checkout -q FETCH_HEAD

for name in test test-authority-relay test-authority-relay-batch; do
  bash "$work/lib/normalize.sh" --input "$root/out/$name-safe-tx.json" --format safe-eip712 >"$work/canonical.json"
  theirs="$(bash "$work/lib/derive.sh" "$work/canonical.json" | sed -n 's/^SAFE_TX_HASH=//p')"
  ours="$(cat "$root/out/$name-safe-tx-hash.txt")"
  if [[ "$theirs" != "$ours" ]]; then
    echo "Forge Attest derives $theirs for $name, the SDK $ours" >&2
    exit 1
  fi
  echo "Forge Attest derives the SDK's safeTxHash for $name: $ours"
done
