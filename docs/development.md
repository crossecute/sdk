# Development

Part of the [SDK usage guide](usage.md).

Use Node.js 22.13 or later with the pnpm version pinned in `package.json`.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm test             # forge test, then vitest
pnpm run typecheck
pnpm run test:attest  # needs network access, jq and cast
```

`pnpm-lock.yaml` is the only lockfile. When dependencies change, update it with
`pnpm install --lockfile-only --ignore-scripts`.

`test/Vectors.t.sol` writes `vectors/` from the protocol's own Solidity encoders and the
SDK's MultiSendCallOnly table, and the TypeScript tests check their copies against it. The
TypeScript tests also read files the Foundry tests write under `out/`, so run `forge test`
first.

`ts/test/archiveNode.test.ts` and `ts/test/authorityNode.test.ts` run the archive and authority commands
against a local `anvil` node. They need
`anvil` on `PATH` and the pinned protocol release built in `./protocol` as for the fork suite, but
only the guard's `forge build --skip test --skip script`, not the `npm` step, and a `forge build` of
this project for `test/NodeStubs.sol`. Without them their tests are skipped. With
`CROSSECUTE_REQUIRE_NODE` set they fail, naming what is missing, as the `archive-node` job in
`.github/workflows/test.yml` does. `CROSSECUTE_PROTOCOL` names another checkout. The tests refuse a checkout that is not at
`REVISION` or whose build no longer matches its sources. See
[Test the archive against a local node](#test-the-archive-against-a-local-node).

`forge test` runs against test doubles (`test/MockConduit.sol`, `test/MockLz.sol`,
`test/MockSigned.sol`) and needs no
RPC. The fork suite in `fork/` runs the same SDK code against real contracts: the live Safe
factories and singletons, LayerZero's EndpointV2 and send libraries, and Arachnid's factory on
pinned forks of Ethereum, Base, Arbitrum and Fraxtal. Nothing of Crossecute's is deployed yet, so
the suite deploys the pinned protocol release into each fork from that release's own build
artifacts, linking its libraries through Arachnid's factory as the protocol's deploy scripts do.
`LzReleaseFixture._lzStack` is the one place that deployment happens; once the release is live it
returns the live addresses instead. `fork/LocalStack.s.sol` runs the same deployment for
[Try it on local forks](usage.md#try-it-on-local-forks).

| Test | What it checks against the real contracts |
| --- | --- |
| `SafeHashFork.t.sol` | `SafeTxHash`, `_safeTx` and `_writeSafeTx` against `getTransactionHash` of Safes the live factories create, for Safe 1.3.0 (canonical and eip155), 1.4.1 and 1.5.0 with both singletons on each chain (Fraxtal has no 1.5.0). Writes `vectors/safe-fork-<chain>.json`, which `ts/test/safeFork.test.ts` hashes with `safeTxHashes`. |
| `LzDvnFork.t.sol` | `LzDvn` on all 12 directed launch routes, with the release transceiver and a plain conduit as senders: its verdict agrees with whether the live endpoint quotes, including the Fraxtal DVN pins from `layerzero.toml`. |
| `PlainConduitFork.t.sol` | `_verifyConduit`, `_receiverOn`, simulation on destination forks and `_plan` for a plain LayerZero conduit owned by a Safe 1.5.0. The Safe executes the plan, and the transmitter must pay exactly the planned fee. |
| `SignedReceiverFork.t.sol` | A signed conduit from a Safe 1.5.0 running the release `CrossecuteGuard`, bootstrapped to Base. `MerklePackageScript` reads the receiver's `nextNonce` and `submitLeaf` accepts its leaves in order. |

The suite needs crossecute/protocol at `REVISION` from `scripts/sync-protocol.py`, checked out at
`./protocol` (gitignored) and built, and one archive RPC per chain:

```bash
git clone https://github.com/crossecute/protocol protocol
git -C protocol checkout "$(python3 scripts/sync-protocol.py --revision)"
git -C protocol submodule update --init
npm --prefix protocol/contracts/evm/npm run build
(cd protocol/contracts/safe-guard && forge build --skip test --skip script)
RPC_URL_ETHEREUM=... RPC_URL_BASE=... RPC_URL_ARBITRUM=... RPC_URL_FRAXTAL=... \
  FOUNDRY_PROFILE=fork forge test
```

A test whose RPC variable is unset fails; none is skipped. The fork blocks are fixed in
`fork/LaunchChains.sol`. The `fork` workflow (`.github/workflows/fork.yml`) runs the suite on pull
requests, on pushes to `main` and daily, with the
RPCs from the repository variables `PROVIDER_FORK_ETH_RPC_URL`, `PROVIDER_FORK_BASE_RPC_URL`,
`PROVIDER_FORK_ARBITRUM_RPC_URL` and `PROVIDER_FORK_FRAXTAL_RPC_URL`, and fails if the run changes
`vectors/`.

## Test the archive against a local node

`ts/test/archiveNode.test.ts` replays one signed-mode history on a fresh `anvil` (Foundry 1.8.1) and
runs `crossecute archive` against it over HTTP, so the commands meet a node's real `eth_getLogs`
ranges, `finalized` tag and `eth_call` at past blocks, instead of the recorded answers
`vectors/evidence.json` replays through a mock transport.

The node runs the release `CrossecuteGuard` and Safe 1.5.0 from the pinned protocol build.
`ts/test/node/history.ts` drives them with the SDK's own authority builders and signs each Safe
transaction with test keys. Every step is its own block:

1. A child Safe (three owners, threshold 2) and a parent Safe (the child and an EOA, threshold 2)
   install the guard and activate authority, child first.
2. Three leaves are published, one of them not an execution leaf, then five empty blocks are mined.
3. The child approves the registration by `signMessage`, and the parent registers the root with
   the child's empty signature.
4. The child lowers its threshold to 1, and the parent adopts the change.
5. The child approves the same message again with one signature, which replaces the cached approval.

The tests check these against the node, through the commands:

| Behavior | How |
| --- | --- |
| A history longer than `segmentBlocks` and `logRange` | `sync` with 4 and 3 blocks writes one segment per 4 blocks, sends no log request over 3 blocks, and archives exactly the logs `eth_getLogs` returns for the whole range. The defaults give one segment. |
| A provider that refuses a range | A proxy answers any `eth_getLogs` over 5 blocks with an error. `sync` halves the range and archives the same logs. |
| An interrupted sync | The proxy refuses blocks from the registration on. `sync` exits 1 with the earlier segments written. After the proxy recovers, a rerun leaves the same files as an uninterrupted run. |
| The finalized block | `sync` stops at the node's finalized block and the next run takes what has finalized since. |
| `verify`, `witness`, `catch-up` | Output matches the graphs and heads the replay recorded. `verify` passes alone and against the chain. |
| The approval at the registration's block | `sync` reads `getApproval` at that block. With a receiver selecting the first graph, `leaf` delivers the first approval, which the guard has since replaced, and the replacement alone fails that graph. With the later graph it still delivers the first. |
| `status` | After an interrupted `sync`, it reports the partial cursor and the finalized block's lag, and `--max-lag 3` exits 1. After a rerun it reports lag 0 and `--max-lag 0` passes. It adds no file to the archive. |
| A restored copy | The archive is copied, `verify` and `leaf --offline` run from the copy, and `sync` continues it. |
| `--offline` | `witness`, `catch-up` and `leaf` send the source node no request. `leaf` asks the receiver only for its own reads. |
| A provider that silently drops logs | `sync` succeeds and `verify` fails, as described under [Archive guard evidence](evidence-archive.md#archive-guard-evidence). Only a missing log the archive's own checks need is detected. |

What anvil returns for the `finalized` tag: the head minus `2 * --slots-in-an-epoch` blocks, or
block 0 while the head is lower. `safe` is the head minus `--slots-in-an-epoch`. The test starts
anvil with `--slots-in-an-epoch 1`, so finalized is two blocks behind and mining moves it. This is
a fixed lag, not finality: anvil does not model a finalized block that stays put while the head
advances, a reorg across finalized blocks, or a node that lacks the tag. The test therefore shows
that `sync` archives through the number the tag names and no further, and nothing about whether a
block that tag names stays on the chain.

What the test does not cover:

- Live providers: whether they serve the `finalized` tag, how they limit `eth_getLogs`, how they
  word a refusal, and whether and for how long they serve state at past blocks. The proxy's
  refusals and dropped logs are the tests' own, not providers'. Crossecute/protocol#118 holds the
  drills for the live behavior.
- A reorg. The archive's check of the last archived block's hash is covered only by the mock
  transport.
- The conduits. The transmitter and receiver are stubs (`test/NodeStubs.sol`) answering the reads
  the SDK makes, and the receiver stands for a selected graph the test sets, so no calldata
  `leaf` prints is submitted to a real receiver here. The recorded vectors cover that delivery.
- Gas, blocks with many logs or a large archive.
