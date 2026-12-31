#!/usr/bin/env bash
# Starts anvil forks of Ethereum, Base and Arbitrum, deploys what script/Example.s.sol needs into them
# (fork/LocalStack.s.sol) and writes their addresses to out/local-stack.env. With a command, runs it
# with that environment and stops the nodes; without one, keeps them running until interrupted.
# Needs archive RPCs in RPC_URL_ETHEREUM, RPC_URL_BASE and RPC_URL_ARBITRUM, and Foundry, Node.js,
# Python 3 and git. Clones and builds crossecute/protocol at the pinned revision into ./protocol when
# it is missing.
# LOCAL_STACK_PORT (default 8545) is Ethereum's port; Base and Arbitrum take the next two.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

for name in RPC_URL_ETHEREUM RPC_URL_BASE RPC_URL_ARBITRUM; do
  [[ -n "${!name:-}" ]] || { echo "$name is unset: set it to that chain's RPC URL" >&2; exit 1; }
done

revision="$(python3 scripts/sync-protocol.py --revision)"
if [[ ! -e protocol ]]; then
  git clone -q https://github.com/crossecute/protocol protocol
  git -C protocol checkout -q "$revision"
  git -C protocol submodule update --init -q
fi
head="$(git -C protocol rev-parse HEAD)"
[[ "$head" == "$revision" ]] || { echo "protocol/ is at $head, not the pinned $revision" >&2; exit 1; }
mkdir -p out/local-stack
if [[ ! -f protocol/contracts/evm/out/ChainRegistry.sol/ChainRegistry.json ]]; then
  echo "building the protocol release in protocol/"
  npm --prefix protocol/contracts/evm/npm run build >out/local-stack/protocol-build.log 2>&1 ||
    { cat out/local-stack/protocol-build.log >&2; exit 1; }
fi

port="${LOCAL_STACK_PORT:-8545}"
rm -f out/local-stack.env out/local-stack/*.json
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# start <chain> <upstream RPC> <port>
# anvil exits when the RPC cannot serve the latest block it just reported, which happens on public
# RPCs whose servers are not all in sync ("block not found"). Each attempt asks for the latest
# block again.
start() {
  local attempt log="out/local-stack/$1.log"
  for attempt in 1 2 3; do
    ((attempt == 1)) || sleep 3
    anvil --fork-url "$2" --port "$3" >"$log" 2>&1 &
    pids[$3]=$!
    for _ in $(seq 120); do
      cast chain-id --rpc-url "http://127.0.0.1:$3" >/dev/null 2>&1 && return
      kill -0 "$!" 2>/dev/null || break
      sleep 0.5
    done
    kill "$!" 2>/dev/null || true
    wait "$!" 2>/dev/null || true
    echo "anvil for $1 did not start (attempt $attempt of 3); the end of $log:" >&2
    tail -n 20 "$log" >&2
  done
  exit 1
}
start ethereum "$RPC_URL_ETHEREUM" "$port"
start base "$RPC_URL_BASE" "$((port + 1))"
start arbitrum "$RPC_URL_ARBITRUM" "$((port + 2))"

FOUNDRY_PROFILE=fork \
  LOCAL_RPC_ETHEREUM="http://127.0.0.1:$port" \
  LOCAL_RPC_BASE="http://127.0.0.1:$((port + 1))" \
  LOCAL_RPC_ARBITRUM="http://127.0.0.1:$((port + 2))" \
  forge script fork/LocalStack.s.sol:LocalStack >out/local-stack/deploy.log 2>&1 ||
  { cat out/local-stack/deploy.log >&2; exit 1; }
node scripts/load-state.mjs "http://127.0.0.1:$port" out/local-stack/ethereum.json
node scripts/load-state.mjs "http://127.0.0.1:$((port + 1))" out/local-stack/base.json
node scripts/load-state.mjs "http://127.0.0.1:$((port + 2))" out/local-stack/arbitrum.json

if (($#)); then
  # shellcheck disable=SC1091
  (source out/local-stack.env && "$@")
  exit
fi
cat out/local-stack.env
echo "Nodes running. In another shell: source out/local-stack.env. Press Ctrl-C to stop them."
wait
