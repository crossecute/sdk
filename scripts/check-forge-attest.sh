#!/usr/bin/env bash
# Runs Forge Attest's own safe-eip712 reader and hash derivation over the typed data
# the Solidity tests and the proposal scripts write, and checks the safeTxHash matches the SDK's.
# Run after `forge test`.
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

# check <name> <safe-eip712 file> <the SDK's safeTxHash>
check() {
  bash "$work/lib/normalize.sh" --input "$2" --format safe-eip712 >"$work/canonical.json"
  theirs="$(bash "$work/lib/derive.sh" "$work/canonical.json" | sed -n 's/^SAFE_TX_HASH=//p')"
  if [[ "$theirs" != "$3" ]]; then
    echo "Forge Attest derives $theirs for $1, the SDK $3" >&2
    exit 1
  fi
  echo "Forge Attest derives the SDK's safeTxHash for $1: $3"
}

for name in test test-authority-relay test-authority-relay-batch; do
  check "$name" "$root/out/$name-safe-tx.json" "$(cat "$root/out/$name-safe-tx-hash.txt")"
done

# The proposal scripts' own runs: each read out/scaffold-<kind>.json and wrote its output beside it under
# out/, and vectors/scaffold-<kind>.json holds the hash both the script and the TypeScript scaffold derive.
for kind in signed-send register-root signed-bootstrap authority-relay authority-relay-batch; do
  check "scaffold $kind" "$root/out/out/scaffold-$kind.safe-tx.json" "$(jq -r .safeTxHash "$root/vectors/scaffold-$kind.json")"
done
