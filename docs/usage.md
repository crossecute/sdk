# SDK usage guide

Use Foundry to simulate destination calls and build a Safe transaction on the home chain.
Give the plan and Safe typed data to the reviewer, who can check that the transaction
matches the plan before signing.

- [Build a transaction for two destinations](#foundry), first [on local forks](#try-it-on-local-forks)
- [Verify a transaction you received](#verify-a-transaction)
- [Use the TypeScript API](#typescript)
- [Reproduce with Forge Attest](#forge-attest)
- [Build a Safe-signed operation](#safe-signed-dispatch)

To try the CLI with sample files, start with the [offline quickstart](../README.md#verify-a-sample-safe-transaction).
The sample pair comes from the [Foundry Safe transaction test](../test/SafeTx.t.sol).

## Install

```bash
pnpm add @crossecute/sdk @crossecute/protocol@0.5.1 viem @openzeppelin/contracts@5.4.0 @openzeppelin/contracts-upgradeable@5.4.0
```

With npm, use `npm install` with the same packages. The SDK is built against `@crossecute/protocol` 0.5.1, so install
that version and let both packages resolve one copy.

Add these Foundry remappings to your project:

```
@crossecute/sdk/=node_modules/@crossecute/sdk/contracts/
@crossecute/protocol/=node_modules/@crossecute/protocol/contracts/
@openzeppelin/contracts/=node_modules/@openzeppelin/contracts/
@openzeppelin/contracts-upgradeable/=node_modules/@openzeppelin/contracts-upgradeable/
```

The project supplies `forge-std` itself. The sources need solc 0.8.28 or later. The SDK's
scripts never need `ffi`.

## Foundry

The [example script](../script/Example.s.sol) simulates transferring ownership of one
contract on each of two destination chains, then prepares a single transaction for the home
Safe. Its home is Ethereum and its destinations are Base and Arbitrum. Nothing of Crossecute's is
deployed yet, so start by [running it on local forks](#try-it-on-local-forks), which deploys the
protocol release and sets every input the script reads. Steps 1 to 4 then set up the same script
in your own project.

### Try it on local forks

`scripts/local-stack.sh` in this repository starts [anvil](https://getfoundry.sh/anvil/) forks of
Ethereum, Base and Arbitrum and deploys what the example needs into them. It needs Foundry, Node.js,
pnpm, Python 3, git, and an archive RPC URL for each chain.

```bash
git clone https://github.com/crossecute/sdk crossecute-sdk
cd crossecute-sdk
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
export RPC_URL_ETHEREUM='<Ethereum RPC URL>'
export RPC_URL_BASE='<Base RPC URL>'
export RPC_URL_ARBITRUM='<Arbitrum RPC URL>'
scripts/local-stack.sh
```

The first run clones crossecute/protocol at the pinned revision into `./protocol` and builds it,
which takes a few minutes. The script then starts nodes on ports 8545, 8546 and 8547 (set
`LOCAL_STACK_PORT` to move them). On the Ethereum fork it deploys the release's LayerZero contracts
as the fork suite does ([Development](#development)), a 1-of-1 Safe 1.5.0 owned by anvil's first
default account, and a conduit that Safe owns. On Base and Arbitrum it deploys an `Ownable` target
owned by the conduit's receiver. It writes the addresses to `out/local-stack.env` and keeps the
nodes running until you press Ctrl-C.

In a second shell in the same directory:

```bash
source out/local-stack.env
forge script script/Example.s.sol:Example --fork-url "$MAINNET_RPC_URL"
node dist/cli.js check out/example-plan.json out/example-safe-tx.json
```

`check` prints a bootstrap for chain 8453 and one for chain 42161, nonce 0, and the safeTxHash the
script printed. The fee is LayerZero's quote on the Ethereum fork. Nothing relays messages between
the local nodes, so the walkthrough ends at the checked transaction.

The nodes fetch state they have not cached from your RPCs, at the block each one forked from, for as
long as they run. An RPC without archive state stops answering once that block ages out of its
history: publicnode's keyless endpoints refused these requests about five minutes after the fork
(checked 2026-12-04), and the script then fails with the RPC's error. Restarting the nodes forks
newer blocks.

Given a command, `scripts/local-stack.sh` runs it with `out/local-stack.env` loaded and then stops
the nodes, as the `fork` workflow does.

### 1. Set up the project

In a Foundry project with `forge-std` installed, follow the [install instructions](#install)
and copy the example to `script/Example.s.sol`. Set `fs_permissions` in `foundry.toml`
to allow writes to `./out`. If you already have permissions configured, add the entry to
the existing list.

```toml
[profile.default]
fs_permissions = [{ access = "write", path = "./out" }]
```

### 2. Supply the deployment inputs

You need a Crossecute registry and a registered plain-mode transmitter on the home chain.
The transmitter must be owned by a Safe with a [supported MultiSendCallOnly deployment](#what-foundry-checks).
On each destination, the Crossecute receiver must own the target contract so it can
call `transferOwnership`. Choose the new owner address and the Safe nonce you intend to use.

Replace each placeholder before running the example, or, while the
[local forks](#try-it-on-local-forks) run, `source` the SDK checkout's `out/local-stack.env`, which
sets every one:

```bash
export MAINNET_RPC_URL='<Ethereum RPC URL>'
export BASE_RPC_URL='<Base RPC URL>'
export ARBITRUM_RPC_URL='<Arbitrum RPC URL>'
export CROSSECUTE_REGISTRY='<home-chain registry address>'
export CROSSECUTE_TRANSMITTER='<home-chain transmitter address>'
export BASE_TARGET='<Ownable contract address on Base>'
export ARBITRUM_TARGET='<Ownable contract address on Arbitrum>'
export NEW_OWNER='<new owner address on both destinations>'
export SAFE_NONCE='<decimal Safe nonce>'
```

### 3. Simulate and write the transaction

```bash
forge script script/Example.s.sol:Example --fork-url "$MAINNET_RPC_URL"
```

The script runs on forks and writes two files without signing or broadcasting:

| File | Contents |
| --- | --- |
| `out/example-plan.json` | The destination calls and the home-chain calls that dispatch them. |
| `out/example-safe-tx.json` | The unsigned Safe transaction as EIP-712 typed data. |

### 4. Check the outputs

```bash
pnpm exec crossecute check out/example-plan.json out/example-safe-tx.json
```

With npm, replace `pnpm exec` with `npm exec --`. Expect one batch for each destination,
followed by the Safe nonce and hashes.
Share both files with the reviewer.

### Build your own script

Extend `CrossecuteScript`, register each destination, and add the calls you want
to simulate. You can also write a Safe Transaction Builder file with `_writeSafeBatch`.

```solidity
_useHome(registry, transmitter);                            // the --fork-url chain; verifies the conduit
uint256 base = _useDestination(vm.envString("BASE_RPC_URL"));

_add(base, calls, new bytes[](0));                          // simulated as the receiver there
Plan memory plan = _plan();                                 // the owner's calls, run once as a check

_writePlan(plan, "out/example-plan.json");
_writeSafeTx(plan, nonce, "out/example-safe-tx.json");
```

Use `_broadcast(plan)` when the transmitter owner is an EOA and that account is the
script signer.

### What Foundry checks

- **The conduit.** `_useHome` reverts unless the registry's `predictTransceiver` for the
  transmitter's provider on this chain is the transmitter's transceiver, and that
  transceiver's `predictTransmitter(deployer, salt)` is the transmitter. Every later read
  (receiver, route, quote) trusts those two contracts, so a lookalike transmitter is refused
  before it can steer anything. The registry address is the trust anchor and comes from the
  script. A home chain whose CREATE2 is not `Predetermined` (zkSync, Tron) has no registry
  prediction and is refused.
- **The receiver.** Once bootstrapped, the receiver address comes from the transmitter's
  record. Before that, it comes from the home transceiver's `predictReceiver`. The SDK never
  derives it locally, because `Proxy`'s initcode hash depends on the compiler settings. A
  destination that reports its receiver back has no address until the report arrives, and
  `_add` reverts with `ReceiverNotPredictable`.
- **Simulation.** Each call runs from the receiver's address on the destination fork, in order,
  and later batches build on earlier ones. A call that reverts stops the script with
  `CallReverted(chainId, index, reason)`. If the receiver holds less than the batch's total
  value, `_add` reverts: a send cannot fund the receiver. Where the receiver is not deployed
  yet, a call back into it meets no code, so a callback the real receiver would refuse
  succeeds in simulation.
- **Gas.** With empty attributes a batch gets the provider's default delivery gas
  (`DeliveryGas`). The script logs a warning when the calls alone use more than that default.
  The default also pays the receiver's own overhead, so this is a floor, not a guarantee.
- **Bootstrap or send.** The first batch to a destination with no receiver becomes its
  `bootstrap`; later batches become `sendMessage`.
- **Fees.** The transmitter pays fees from its own balance. `_plan` quotes every call in order
  and sets `calls[0].value` to top the balance up to the total plus `feeBufferBps` (10% by
  default). Anything left over stays in the transmitter for later sends.
- **LayerZero's dead DVN.** On a plain `layerzero` conduit, `_add` reads the send ULN of the
  OApp that sends toward the destination from the endpoint and reverts when `0x…dEaD` is a
  required DVN: LayerZero's default for pathways it has not configured (every Fraxtal and zkSync
  pathway), on which every quote and send reverts. A bootstrap is the transceiver's send, so a
  dead transceiver config reverts `LzTransceiverDeadDvn(chainId, eid)`; governance pins it with
  `LzTransceiver.setDvn`, and the conduit's owner cannot. A message after the bootstrap is the
  conduit's own send, so its dead config reverts `LzDeadDvn(chainId, eid)`, and the owner must
  first call `LzTransmitter.setDvn(eid, required, optional, optionalThreshold)` with the stack
  they choose, in a Safe transaction of its own. The script does not pick a stack, and it passes
  once the endpoint reports one without the dead DVN. Other providers, `layerzero-oft` included,
  are not checked.
- **The home calls.** `_plan` runs them as the owner on the home fork, then restores the fork.
- **The Safe transaction.** One call goes as a direct `CALL`; several go through the
  MultiSendCallOnly for the Safe's `VERSION()`, taken from a table of known deployments
  (1.3.0, 1.4.1, 1.5.0) and used only if its code hash matches on the home chain. The nonce
  must not be below the Safe's. The SDK computes the `safeTxHash` itself and reverts unless the
  Safe's own `getTransactionHash` agrees. It logs the domain hash, message hash and
  `safeTxHash`.

## Verify a transaction

Use the plan and Safe typed-data files exported by the operator:

```bash
pnpm exec crossecute check plan.json safe-tx.json
```

For npm, run `npm exec -- crossecute check plan.json safe-tx.json`.
Review the planned calls, then compare the printed `safeTxHash` with the hash shown
by your signer. Pass `--safe-tx-hash <hash>` after the two files to have the CLI fail unless the
transaction hashes to that value. The CLI checks the files locally. Use the [Foundry walkthrough](#foundry)
to simulate the calls against chain state.

## Forge Attest

`_writeSafeTx` writes Forge Attest's `safe-eip712` input. Forge Attest runs the script with
no arguments, so a script it reproduces reads its inputs from the environment, as the example
does. The file depends only on the plan,
the nonce and the home chain's state, so Forge Attest reproduces it byte for byte when the
claim pins the home block. Destination forks affect only the simulation verdict, not the
file; pass a block to `_useDestination` to make that repeatable too.

```toml
producer_repo   = "https://github.com/you/your-ops-repo"
producer_commit = "<40-hex commit sha>"
producer_setup  = "pnpm install --frozen-lockfile --ignore-scripts"

[[run]]
script     = "script/Example.s.sol:Example"
rpc_env    = "MAINNET_RPC_URL"
fork_block = "<home block>"
unclaimed  = ["out/example-plan.json"]

[run.env]
CROSSECUTE_REGISTRY    = "0x<registry>"
CROSSECUTE_TRANSMITTER = "0x<transmitter>"
BASE_TARGET            = "0x<target on Base>"
ARBITRUM_TARGET        = "0x<target on Arbitrum>"
NEW_OWNER              = "0x<new owner>"
SAFE_NONCE             = "<nonce>"

[run.defaults]
input_format = "safe-eip712"
safe_version = "1.4.1"

[[run.claim]]
output_path  = "out/example-safe-tx.json"
safe_network = "ethereum"
safe_address = "0x<owner Safe>"
safe_nonce   = "<nonce>"
expected_output_sha256 = "<sha256 of the file>"
expected_safe_tx_hash  = "0x<safeTxHash>"
```

Destination RPC URLs (`BASE_RPC_URL`, `ARBITRUM_RPC_URL` in the example) come from the
environment `attest.sh` runs in. Each owner then signs and proposes or confirms with
`./attest.sh --config attest.toml --attest -- --ledger`, which never sees the key. Check the
claim fields against the Forge Attest version you pin; this example follows v1.4.1.
A Safe-signed dispatch transaction is signed with the SDK instead:
`crossecute signed-propose` and `signed-confirm` with `--attest attest.toml --producer <repo>@<commit>`
run the same claim and then show the destination execution notice, which `attest.sh --attest` does not
([Propose, confirm and export through Safe Queue](#propose-confirm-and-export-through-safe-queue)).
For signed sends, `registerRoot`, signed bootstraps and authority relays, `crossecute scaffold` writes
the input and claim for the SDK's own producer scripts
([Scaffold a proposal for Forge Attest](#scaffold-a-proposal-for-forge-attest)).

`out/example-plan.json` is unclaimed because Forge Attest claims only Safe transactions. The plan
does not need its own attestation: `crossecute check` requires each call to encode its batch's
destination chain, receiver and calls, and the Safe transaction's data to be exactly those calls.
A plan that passes the check against the attested hash therefore describes what that hash
executes on every destination, wherever the plan file came from. Review the plan and bind it to
the claim's pinned hash:

```bash
crossecute check out/example-plan.json out/example-safe-tx.json --safe-tx-hash 0x<expected_safe_tx_hash>
```

In an npm-based producer repository, set `producer_setup` to `npm ci --ignore-scripts`.

`pnpm run test:attest` runs Forge Attest v1.4.1's own reader and hash derivation over the
typed data the tests write, including what each proposal script writes in its tests,
and checks the hash matches the SDK's. It fetches the commit pinned
in `ts/src/forgeAttest.ts`, the one the signing commands run.

## TypeScript

```ts
import { parsePlan, requirePlan, parseSafeTxTypedData, requireSafeTx, safeTxHashes, encodeEvm, encodeCalls, chainKey } from "@crossecute/sdk";
```

`parsePlan` reads exactly the keys `PlanJson` writes, unsigned integers as decimal strings
within `uint256`, and complete hex bytes, which it normalizes to lowercase. `requirePlan` re-derives each home call from its batch and
throws if the calldata differs.
`requireSafeTx` throws unless the typed data is the one Safe transaction that carries the plan:
the owner Safe's domain on the home chain, no gas refund, and the plan's call directly or all
of its calls through a known MultiSendCallOnly.

```ts
import { readFileSync } from "node:fs";
import { parsePlan, parseSafeTxTypedData, requirePlan, requireSafeTx, safeTxHashes } from "@crossecute/sdk";

const plan = parsePlan(readFileSync("plan.json", "utf8"));
const safeTx = parseSafeTxTypedData(readFileSync("safe-tx.json", "utf8"));
requirePlan(plan);
requireSafeTx(plan, safeTx);
console.log(safeTxHashes(safeTx).safeTxHash);
```

This example works with the [quickstart files](../examples/verify-safe-tx) or your
own pair. The SDK depends on `@crossecute/protocol` and uses viem as a peer dependency.

## Development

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
[Try it on local forks](#try-it-on-local-forks).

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

## Safe-signed dispatch

The signed API targets `@crossecute/protocol` 0.5.1. It includes `SafeTxEvidence { signedSafeTx,
nestedApprovals }`, `SignedSafeTx`, `NestedSafeApproval`, `AuthorityGraph`, execution leaves and
`SignedBootstrap`. The SDK's signed transmitter and receiver ABIs combine the protocol interfaces
with the inherited functions and events used by the SDK and the library errors needed to decode
reverts. The conduit transceiver, Crossecute guard, source authority guard and `SafeBatchExecutor`
ABIs come from the protocol package. The release address of `CrossecuteGuard` is
`0x7777Cb36bA09E5BC965110B8Ed7eFAbd5BA7D777`. Resolve deployed conduit addresses through the
configured transceiver or factory.

`OrderedMerkle` defines the guard's publication tree and the OFT destination tree. Leaves
retain their input order, each pair is hashed smaller child first, and an unpaired node moves
up unchanged. `scripts/sync-protocol.py` regenerates the SDK ABIs and protocol vectors from
the pinned build revision. CI checks the generated files and the installed package version.
The existing plain planner and `crossecute check` still handle plain plans only.

### Authority model

A signed conduit and a plain conduit of one provider share one salt, `keccak256(abi.encode(owner,
userSalt, homeChainKey))` for the registry providers and the six-field salt of
[LayerZero OFT conduits](#layerzero-oft-conduits) for that binding, so no address commits to the
owner's authority and an ownership change moves no address. The mode is fixed when the transmitter is
created. Obtain addresses from the deployed transceiver (`predictConduit`, `predictReceiver(chainKey,
owner, salt)`) or, for an OFT conduit, the deployed factory, never from local compiler initcode. `transceiverExtensionAbi.signedAuthority(owner)` returns the owner's
live records and is only the creation-time mode probe; no creation records are stored.

The owner Safe activates its authority with the source guard, which stores the selected
`updateHead` and the hash of the selected graph. A bootstrap carries that head and graph to
each destination. The graph is an `AuthorityGraph`: nodes in canonical depth-first order from
the owner Safe, each a `SafeAuthorityRecord` (threshold and owners in `getOwners()` order, kind
`0` for an EOA and `1` for a nested Safe) with a `position`, zero for the root and the selected
update head of that Safe for each descendant. Each Safe has at most 16 immediate owners.
`authorityGraphHash(sourceChainId, graph)` is the value the guard stores as
`selection(safe).authorityHash` and a bootstrap must match.

Each receiver stores the head and graph its own bootstrap carried, on the provider's and source
transceiver's authentication, and advances only through authority updates submitted to it.
Owners can read `selection()` and `graph(selection().authorityHash)` on a receiver before relying
on it. Each receiver starts at the head in its authenticated bootstrap and advances one signed
successor at a time.

### Authority proposals

Use `AuthoritySource` with a source RPC, chain ID, guard address, pinned block, and the earliest
block with a log from the guard. `planAuthorityProposal(source, input)` retrieves the selected
graph, checks its hash against the guard, and resolves forward proofs for retained child Safes.
The input names the Safe, nonce, new graph and action (`activate`, `ownership`, or `select`).
For ownership changes, supply the guard's pinned MultiSendCallOnly and the ordered Safe
owner mutations. Activation starts with an empty current witness. The graph of an activated
selection comes from the guard's `AuthorityActivated` log, checked against the selection's
hash. Successor witnesses and catch-up proofs come from `AuthorityPublished` logs,
verified against the guard's publication hash. The RPC must serve these logs; no reader needs
transaction input or traces.

The proposal exposes the same `SafeTxEnvelope` and `serializeSafeTxTypedData` as other SDK
operations. Once signed, call `prepareAuthorityExecution` with the portable signatures,
any nested approvals, and the normal signing callback for the live Safe. It checks the
portable signatures against the live Safe first and requests live signatures only if the
check reverts. It keeps the original portable evidence and simulates the complete atomic
call. Submit the returned transaction to the configured Multicall3, which stages the
witness and executes the Safe in one transaction. The Safe UI can collect signatures.
Execution must use the staged call because the witness exists only inside that transaction.

#### Prepare an authority update from the command line

`crossecute authority` runs the same steps from a config file. Set the named RPC environment
variable and provide your own Safe, graph and addresses:

```json
{
  "rpcEnv": "MAINNET_RPC_URL",
  "chainId": "1",
  "safe": "0x0000000000000000000000000000000000000002",
  "nonce": "42",
  "guardFromBlock": "21000000",
  "multicall": "0xcA11bde05977b3631167028862bE2a173976CA11",
  "newGraph": { "nodes": [{ "position": "0x0000000000000000000000000000000000000000000000000000000000000000",
    "record": { "safe": "0x0000000000000000000000000000000000000002", "threshold": "2", "owners": [
      { "owner": "0x0000000000000000000000000000000000000003", "kind": "0" },
      { "owner": "0x0000000000000000000000000000000000000004", "kind": "0" } ] } }] },
  "action": { "kind": "ownership", "multiSend": "0xA83c336B20401Af773B6219BA5027174338D1836",
    "mutations": ["0x694e80c30000000000000000000000000000000000000000000000000000000000000002"] }
}
```

`action` is `{"kind": "activate"}`, `{"kind": "select"}` or the ownership form above, with the
guard's pinned MultiSendCallOnly and the ordered owner mutations' calldata. `newGraph` uses the
`AuthorityGraph` layout of the scaffold input, with decimal strings for the threshold and each owner's
kind. The guard is the Safe's installed transaction guard. An optional `logRange` bounds each log query.

```bash
crossecute authority plan update.json > safe-tx.json
crossecute authority plan update.json --propose "$OWNER_A"
crossecute authority confirm update.json "$OWNER_B"
crossecute authority prepare update.json signatures.json --save /persistent/authority
crossecute authority prepare update.json --queue --save /persistent/authority
crossecute authority resend update.json "$UPDATE_HEAD" /persistent/authority [signatures.json]
```

`plan` reads the chain at its latest block, runs `planAuthorityProposal`, prints the facts a signer
checks to stderr and the Safe typed data to stdout. With `--propose <owner>`, it instead shows those
facts and the notice below, asks for `I AGREE`, signs with the owner's Ledger through `cast` and
proposes the transaction to Safe Queue. `confirm` plans again and adds that owner's confirmation the
same way, after checking that the queued transaction is the one it planned. Signing needs an
interactive terminal. The notice is `authorityUpdateNotice`: signatures that meet a receiver's quorum
let anyone submit the update to every receiver that still selects its predecessor, before the source
transaction executes, and cancelling or replacing the source transaction does not revoke them.

`prepare` plans the config again and refuses unless the result is the transaction that was signed,
so a Safe whose selection moved since signing needs a new plan and new signatures. It then calls
`prepareAuthorityExecution` and prints `{"target", "value", "data"}` for the config's Multicall3. With
`--save <directory>` the submission is saved first, as in the next section, and an activation, which
has none, prints that nothing was saved. None of the commands sends a transaction.

The signatures come from a file or, with `--queue`, from Safe Queue. The file holds the portable
evidence the guard publishes:

```json
{
  "version": "1",
  "safeTxHash": "0x…",
  "signatures": "0x…",
  "nestedApprovals": [{ "childSafe": "0x…", "messageHash": "0x…",
    "approval": { "safeTx": { "to": "0x…", "value": "0", "…": "the ten SafeTx fields" }, "signatures": "0x…" } }],
  "liveSignatures": "0x…"
}
```

`signatures` is the packed Safe signature blob and `nestedApprovals` the cached approvals of nested
Safe owners, as `prepareAuthorityExecution` takes them. `liveSignatures` is optional and is used only
when the live Safe rejects `signatures`; without it, `prepare` stops with that error.
`serializeAuthoritySignatures` and `parseAuthoritySignatures` write and read the file. `--queue` reads
the transaction's confirmations, keeps the EOA owners of the record the guard checks (the selected
graph's root, or the new graph's root for an activation), and packs the lowest-addressed of them up to
its threshold. A quorum that needs a nested Safe owner cannot come from Safe Queue alone: write a
signatures file for it.

`resend` loads the saved submission for `<update-head>` from `<directory>` and prepares it again with
`rebuildAuthorityProposal` and its saved portable signatures. It reads the chain, Safe, guard history
and Multicall3 from the config and ignores the config's nonce, graph and action. A signatures file
given to `resend` supplies only `liveSignatures`.

The library calls behind the commands are `planFromConfig`, `prepareFromConfig`, `resendFromConfig`
and `queueAuthoritySignatures`, and on `SafeQueue`, `proposeAuthority`, `confirmAuthority`,
`confirmedOwners` and `exportSignatures`.

#### Save a submission before sending

`prepareAuthorityExecution` takes an optional `saveSubmission` callback. After the signature checks
and the atomic simulation succeed, and before it returns the transaction, it calls the callback
with an `AuthoritySubmissionRecord`: the chain ID, guard, source Safe, update head (the Safe
transaction hash) and `bytes`, the `AuthoritySubmission` that `stageUpdate` stages and the guard
publishes in `AuthorityPublished` once the transaction executes. The bytes hold the signed
transaction, the portable signatures, the nested approvals, the new graph and the child updates,
which is all a receiver takes, so delivery to a destination needs nothing beyond the saved file
and does not wait for the source execution.
The current graph, which only `stageUpdate` consumes, is not part of them, and the live signatures
are not either. A rejection from the callback rejects the call, so a transaction that
`prepareAuthorityExecution` returns has had its record saved. If the simulation or a signature
check fails, nothing is saved. An activation publishes no submission (the guard emits only its
graph, in `AuthorityActivated`), so the callback is never called for one.

```ts
import { prepareAuthorityExecution, saveAuthoritySubmission, loadAuthoritySubmission } from "@crossecute/sdk";

const call = await prepareAuthorityExecution({
  rpc, proposal, multicall, portableSignatures, nestedApprovals, collectLiveSignatures,
  saveSubmission: (record) => saveAuthoritySubmission("/persistent/authority", record),
});
// Later, whether or not the transaction landed:
const saved = await loadAuthoritySubmission("/persistent/authority", { chainId, guard, updateHead });
// saved.submitCalldata is the `submitAuthority` transaction data for a receiver, with the signed transaction,
// saved.evidence.signedSafeTx.signatures and saved.evidence.nestedApprovals inside it. Send it to any
// receiver whose selected head is saved.previousUpdateHash.
```

To send the source transaction again, for example after it failed, rebuild the proposal from the saved
file and prepare it as before. `rebuildAuthorityProposal(source, saved)` reads the Safe's selection and
current graph from an `AuthoritySource`, and refuses unless the selected head is still the submission's
`previousUpdateHash`. It returns the `proposal`, `portableSignatures` and `nestedApprovals` that
`prepareAuthorityExecution` takes. The Safe's nonce and the other state the transaction depends on are
checked by that call's simulation, and a submission whose nonce another transaction has used cannot be
sent again.

```ts
const { proposal, portableSignatures, nestedApprovals } = await rebuildAuthorityProposal(source, saved);
const call = await prepareAuthorityExecution({
  rpc, proposal, multicall, portableSignatures, nestedApprovals, collectLiveSignatures,
});
```

`saveAuthoritySubmission(directory, record)` writes
`<directory>/<chainId>/<guard>/submissions/<updateHead>.json` and returns its path. It uses the same
digest-checked, flushed, never-replaced files as the [archive](#archive-guard-evidence), and the
directory can be an archive's, which reads only its manifest and segments. Saving the same bytes
again succeeds. Different bytes for the same Safe transaction, such as another signature set,
are refused with `conflicting archive file`, and the existing file stays. Choose another directory or remove the
file deliberately. Both functions check the submission as `AuthoritySource` checks a published one:
canonical encoding, the signed transaction hashing to the head, a recognized update, and a new graph that
hashes to the signed authority hash. `loadAuthoritySubmission` also refuses a file that names another
chain, guard or head, or whose text differs from its digest. The digest detects damage and does not show that
the signatures are valid. The file holds signatures that destinations accept without expiry, so store it as carefully as the
signatures themselves; it is written with the process's default file mode. `crossecute authority prepare --save` saves one. `archive sync` recovers
only transactions that executed, and a saved file is the copy to keep when one fails or never lands.

A parent Safe keeps each child at the position the parent selected. `staleAuthorityChildren`
reports newer positions without modifying the parent's snapshot. Use a `select` proposal
to advance the parent to the chosen child positions before dispatching under the new
authority. A rejected or replaced source proposal does not revoke portable approvals.
Portable approvals have no expiry. A receiver that still selects its predecessor can accept
a valid signed update directly.
A receiver accepts the first valid successor of its own head.

### Authority catch-up with Forge Attest

`planAuthorityCatchUp` checks the source-to-receiver route and walks the verified source
publications back to the receiver's head. Use the returned envelope for the next
`relayAuthority` call. The source Safe pays the provider fee, and the receiver applies
the update on provider delivery. Use `authorityRelayDelivered` to check the expected
receiver head and graph hash. Re-plan after delivery for each remaining update. A
source relay receipt alone does not establish destination delivery. Direct submitters can
encode an ordered, atomic destination batch with `submitAuthorityBatchCalldata`. For independent
receivers, `buildAuthorityRelayBatch` builds a single Safe proposal using a CALL to Multicall3's
`aggregate3Value` with one successor per receiver, each quoted as the multicall. The batch pins
the exact native value of each call. Requote if provider fees change before execution.

`crossecute scaffold authority-relay relay-config.json proposals/relay-42` plans the next update
for each listed receiver and writes the input and claim for one relay proposal, as described in
[Scaffold a proposal for Forge Attest](#scaffold-a-proposal-for-forge-attest). Set the named RPC
environment variables and provide this configuration with your own chain state and addresses:

```json
{
  "producerRepo": "https://github.com/your-organization/ops",
  "safeNetwork": "ethereum",
  "sourceRpcEnv": "MAINNET_RPC_URL",
  "sourceBlock": "22000000",
  "safe": "0x0000000000000000000000000000000000000002",
  "nonce": "42",
  "registry": "0x0000000000000000000000000000000000000001",
  "guardFromBlock": "21000000",
  "relays": [
    {
      "destinationRpcEnv": "BASE_RPC_URL",
      "destinationBlock": "27000000",
      "transmitter": "0x0000000000000000000000000000000000000003",
      "receiver": "0x0000000000000000000000000000000000000004",
      "attributes": []
    }
  ]
}
```

The source authority guard is the Safe's installed transaction guard, read at `sourceBlock`.
With one relay the proposal is a CALL to its transmitter. Add `"multicall": "<Multicall3>"` to
batch several receivers, one successor each, through `aggregate3Value`. A receiver that is
already current is left out. On the pinned source fork, `AuthorityRelayScript` checks that the
registry places each transmitter, and that each submission is the direct successor of the
receiver's head: its signed transaction, decoded as the receiver decodes it (the guard's
`selectAuthority`, or the ownership batch for the transmitter's owner Safe), names that head as its
predecessor and the submitted graph's hash as the new one. It re-quotes each fee with
`quoteAuthority` as the account that calls the transmitter, which also requires the submission to
be the guard's publication, and checks each receiver's selected head and graph hash at its
`destinationBlock` on the RPC its `destinationRpcEnv` names. A relay has no unsigned bundle: owners
sign it with Forge Attest's own `--attest` flow. Check the live destination head again before
sending a later relay.

### Standalone sends and direct delivery

```ts
import {
  encodeEvm, encodeCalls, sendMessageCalldataSigned, signedDispatchTx,
  serializeSafeTxTypedData, submitMessageCalldata, signedTransmitterAbi,
  type SafeTxEvidence,
} from "@crossecute/sdk";

// Discover and verify the conduit and receiver from deployed contracts first.
// Use explicit provider gas attributes based on simulation of the complete entry point.
const data = sendMessageCalldataSigned(encodeEvm(destinationChainId, receiver), encodeCalls(calls), attributes);
const envelope = signedDispatchTx(homeChainId, ownerSafe, transmitter, safeNonce, data);
const typedDataFile = serializeSafeTxTypedData(envelope); // write for Forge Attest / cast
// Collect owners' signatures externally over this exact transaction and source-chain domain.
const evidence: SafeTxEvidence = {
  signedSafeTx: { safeTx: envelope.tx, signatures },
  nestedApprovals, // exact cached child signMessage transactions, including approvals at any depth
};
const fee = await client.readContract({
  address: transmitter, abi: signedTransmitterAbi,
  functionName: "quoteMessageSigned", args: [evidence],
});
const directCalldata = submitMessageCalldata(evidence); // permissionless receiver submission
```

`encodeStandaloneWire` returns `abi.encode(1, evidence)`. Keep the signed transaction's
calldata and signature blob byte for byte, including any policy extension; the guard's
`consume` returns an empty `safeTx.data`, which must be restored from the original Safe
transaction. Cached nested approvals use the child's source-chain Safe message domain;
`safeMessageHash` computes that hash. These builders do not fetch cached approvals or
authenticate signatures; [`EvidenceSource`](#recover-evidence-from-the-guard) does both for a
published root registration. Quotes can collect additional live approvals; deployed contract
state is the authority for source transport.

A complete valid bundle can execute directly at the receiver **before the source transaction
executes**. Replacing/canceling the source transaction does not revoke it. A receiver verifies
signatures against the authority graph it has selected, which may differ from the live owners
until its authority updates are submitted.

Signed sends must be individual Safe **CALL** transactions with zero `safeTxGas` and
`gasPrice`. Each has its own Safe nonce; do not use the plain planner's MultiSend transaction.
`safeBatchCalldata([{ envelope, signatures }, ...])` encodes atomic source submission through
`SafeBatchExecutor`, checking source-chain consistency and consecutive nonces for each Safe.
The first nonce must match the Safe's live nonce at execution. The executor supplies no ETH;
fund the Safe/transmitter separately, or include the required transmitter top-up in the
Safe transaction's signed `value` before collecting signatures. Changing it requires new signatures.

### Published trees, relay and direct delivery

```ts
import {
  encodeExecutionLeaf, dispatchTree, publishLeavesCalldata,
  registerRootCalldata, relayLeafCalldata, submitLeafCalldata,
} from "@crossecute/sdk";

const published = executionLeaves.map(encodeExecutionLeaf);
const tree = dispatchTree(published);
const publishCalldata = publishLeavesCalldata(published); // anyone calls the owner's guard
const registrationCalldata = registerRootCalldata(tree.root); // nonpayable; sign a separate Safe CALL
const relayCalldata = relayLeafCalldata(registrationEvidence, executionLeaves[0], tree.proofs[0]);
const directCalldata = submitLeafCalldata(registrationEvidence, executionLeaves[0], tree.proofs[0]);
```

Publication encodes a leaf's **fields**, not an offset-prefixed ABI tuple. Hashes are double
keccak; siblings are sorted, leaves stay in publication order, and odd last nodes move up
unchanged. `dispatchTree` returns proofs by original index; `verifyDispatchProof` checks them.
`executionId` excludes attributes while `executionLeafHash` includes them. Execution nonces
are local to each receiver. Windows are inclusive destination
block times: `validAfter <= timestamp <= deadline` (zero deadline is not unlimited).

`registerRoot` requires prior guard publication on the source. A source relay additionally
requires the root registered on that transmitter, unused leaf state, live quorum and a valid
route. Direct receiver submission verifies the signed registration/proof independently of
source registration or publication. It shares replay state with provider delivery.

Quote relay fees with `signedTransmitterAbi.quoteLeaf` using the **funding relayer's account**,
then pay from that same account when calling `relayLeaf`; recipient-sensitive provider quotes
must match the sender. Excess and synchronous refunds return to the relayer; the transmitter's
prefunded balance is preserved. Top-ups for direct submissions remain at the receiver,
including authenticated duplicates. `encodeStandaloneWire` and `encodeMerkleWire` build the
exact transport encodings, including nested approvals.

### Recover evidence from the guard

`EvidenceSource` rebuilds signed-mode evidence from the guard's logs and contract reads. It
extends `AuthoritySource` and takes the same arguments: a source RPC, chain ID, guard, the block
to read at, the earliest block with a log from the guard, and optionally the number of blocks per
log request (10,000 by default). Pass a finalized block, since the readers do not follow reorgs.
The RPC must serve logs from the earliest block and contract state at the read block.

```ts
import {
  EvidenceSource, receiverAuthoritySelection, signedReceiverAbi, submitLeafCalldata, relayLeafCalldata,
  type AuthorityGraph,
} from "@crossecute/sdk";

const history = new EvidenceSource(sourceClient, homeChainId, guard, finalizedBlock, guardFromBlock);
// The graph the receiver verifies signatures under.
const { authorityHash } = await receiverAuthoritySelection(destinationClient, receiver);
const authority = await destinationClient.readContract({
  address: receiver, abi: signedReceiverAbi, functionName: "graph", args: [authorityHash],
}) as AuthorityGraph;

const { leaves } = await history.publication(root);
const { evidence, leaf, proof } = await history.deliverableLeaf({
  transmitter, root, leafHash: leaves[0].hash, authority,
});
const directCalldata = submitLeafCalldata(evidence, leaf, proof); // to the receiver
const relayCalldata = relayLeafCalldata(evidence, leaf, proof); // to the source transmitter
```

| Reader | Reads | Checks |
| --- | --- | --- |
| `activation(safe, updateHead, authorityHash?)` | `AuthorityActivated` | The bytes are the graph's own encoding, the graph is well formed and rooted at `safe`, and it hashes to `authorityHash`, or by default to the hash in the head's `AuthorityUpdateExecuted`. |
| `submission`, `successors` | `AuthorityPublished` | The bytes hash to `publishedAuthority`, the signed transaction hashes to the head, and the new graph is well formed. |
| `publication(root)` | `LeafPublished` | `isPublished(root)`. A publication starts where the index restarts at zero; every leaf hash and the root are recomputed. Returns the latest publication. |
| `registration({ transmitter, root, authority })` | `RootRegistrationPublished` | The transmitter holds the registration, its owner emitted the record, and the signed transaction is a zero-value CALL to the transmitter registering `root` with zero `safeTxGas` and `gasPrice`. The signatures carry a quorum of `authority`, without `v = 1`. |
| `approval(childSafe, messageHash)` | `getApproval` | The guard holds an approval. Its signatures are not verified. |

Anyone can publish any bytes, so an entry of `publication(root).leaves` has no `leaf` when its
bytes are not the canonical encoding of an execution leaf. The guard emits registration records
for any caller and any target, and a record can carry signatures that receivers refuse.
`registration` returns the newest record that passes every check and reads the nested approvals
its signatures need from `getApproval`. When records exist but none passes, including records
whose data was altered, it throws `InvalidSignedEvidence` with each record's reason. Missing
logs, graphs, publications and leaves that fail their hash checks, and RPC failures throw other
errors.

`deliverableLeaf` returns `root`, `leafHash`, `leaf`, `proof` and `evidence`, the signed
registration with its nested approvals. It is one leaf, not a `MerklePackage`, and records no
receiver nonce. The contracts still check the destination, nonce order, execution window and
replay state. The signatures are checked against `authority` only: a source relay verifies them
against the live Safe, so after an owner change a registration can satisfy one and not the other.
Approvals are the ones the guard holds at the read block.

### Archive guard evidence

`EvidenceArchive` stores one guard's history on one chain as files under
`<directory>/<chainId>/<guard>`:

| File | Contents |
| --- | --- |
| `manifest.json` | Chain ID, guard and the earliest block with a log from the guard. |
| `segments/<fromBlock>.json` | Every guard log of one block range, as the RPC returned it, the range's last block number and hash, and the `getApproval` results captured for its registrations. |

Segments are contiguous from the first block, and the last one's end is the cursor. There is no
separate pointer file: writing a segment is what advances the cursor. Each file is flushed and
then installed without replacing an existing one. Writing the same contents again succeeds, and
different contents are refused. A `.tmp-` file left by an interrupted write is ignored.

```bash
crossecute archive sync archive.json
```

```json
{
  "directory": "/persistent/authority",
  "chainId": "1",
  "guard": "0x7777Cb36bA09E5BC965110B8Ed7eFAbd5BA7D777",
  "guardFromBlock": "21000000",
  "rpcEnv": "MAINNET_RPC_URL"
}
```

`sync` (`syncEvidenceArchive`) makes one pass from the cursor to the RPC's finalized block and
exits, so run it again on a timer. It stores every log the guard emitted, for any Safe, including
leaves anyone published. It refuses an RPC that serves another chain, has no contract at the guard,
or returns another hash for the last archived block. `guardFromBlock` is fixed by the first run.

For each `RootRegistrationPublished`, it reads `getApproval` for every nested approval the
signatures could need under any authority graph, at the registration's block, because a child can
overwrite one later. A second overwrite within that block still wins. A reverting read means the
guard holds none. The walk follows at most 1,024 contract signature entries per record, since
anyone can emit a record whose blob nests exponentially, and `sync` reports a record it cut short.

Each segment covers up to `segmentBlocks` blocks (default 10,000) and is written only after all of
its reads succeeded. After any failure, run `sync` again. `logRange` (default 10,000) is the most
blocks per log request; a refused request is retried over half as many. The RPC must serve the
guard's logs from `guardFromBlock` and contract state at the finalized block and at every
registration's block, so it usually needs archive state. A log an RPC silently omits is stored as
absent.

`EvidenceArchive.open(directory, { chainId, guard })` reads every file. It refuses a file whose
text differs from its digest, a missing segment before the last, and a file that names another
chain or guard. The digests detect damage. They do not show that the contents are what the chain
emitted, and a missing newest segment looks like an earlier cursor. Disk use grows with the
guard's logs, including leaves anyone publishes. To restore, copy the directory.

[`examples/archive-operator`](../examples/archive-operator) is a template to copy for running this on a
machine you control: a runner that does `sync` then `verify` for each chain's config, a systemd service and
timer, a Docker image and compose file, and a runbook for what to alert on, keeping a second copy,
restoring and each failure above. It has no database, HTTP API or hosted service.

#### Verify an archive

```bash
crossecute archive verify archive.json
```

`verify` (`verifyEvidenceArchive`) fails unless, for every Safe in the logs, each executed update
has its publication and links back to one activation graph that hashes to what its execution
recorded, and every registered root has all of its leaves. When the config's RPC variable is set
it also requires the last archived block to have the same hash on chain, each Safe's selection
there to be the archive's newest update, and each archived publication to hash to
`publishedAuthority`. Without the variable it checks the archive only against itself, which cannot
detect a missing newest update or altered signature bytes.

It warns, without failing, about a registered root with no record that passes the registering
Safe's latest archived graph, or whose Safe never activated. Such a record can still satisfy a
receiver that selects another graph. Neither mode finds a Safe or a registration whose every log
is absent.

#### Check an archive's progress

```bash
crossecute archive status archive.json [--max-lag <blocks>]
```

`status` (`statusFromConfig`) prints JSON on stdout and writes nothing. It opens the archive, which
checks every file as `verify` does, so a missing segment or a damaged file fails it:

```json
{
  "chainId": "1",
  "guard": "0x7777Cb36bA09E5BC965110B8Ed7eFAbd5BA7D777",
  "firstBlock": "21000000",
  "cursor": "21010000",
  "segments": 1,
  "finalizedBlock": "21010400",
  "lag": "400"
}
```

`cursor` is the last archived block and is absent while the archive holds none. `finalizedBlock` and
`lag` appear only when the config's RPC variable is set, and then the RPC must serve the config's chain.
`lag` is the number of finalized blocks the archive does not hold yet: the finalized block minus the
cursor, or minus the block before `firstBlock` while the archive is empty, and never below 0. An
archive that has never synced therefore lags by every finalized block since `firstBlock`, and an empty
archive whose first block is not finalized yet lags by 0, as `sync` reports there is nothing to archive.

With `--max-lag`, `status` fails when `lag` is larger than the limit, with the lag, the finalized block
and the cursor in the error, and prints nothing to stdout. `--max-lag 0` requires the archive to hold
every finalized block. Without the RPC variable the lag cannot be measured, so `--max-lag` fails too,
instead of passing unchecked. `status` does not compare the archive with the chain's contents; `verify`
does.

#### Retrieve from an archive

`ArchivedEvidenceSource(archive, sourceClient, blockNumber)` is an `EvidenceSource` that reads
logs through the archive's cursor from the archive and later logs from the source RPC, so the RPC
needs no log history. Blocks the archive covers are never requested from the RPC. Contract reads
still go to the RPC at `blockNumber`, and every result passes the checks listed under
[Recover evidence from the guard](#recover-evidence-from-the-guard). This retrieval needs the
source chain to be readable; [offline retrieval](#retrieve-without-the-source-chain) does not.

For each nested approval of a registration it uses the copy archived at the record's block, or
the guard's at `blockNumber` where none is archived. If the record fails with those, it checks it
again with only the guard's. `verify` uses archived approvals only. An archived approval that the
guard has since replaced matters only for direct delivery: `relayLeaf` ignores the supplied approvals and sends the guard's
current ones, after checking the live Safe's signatures, while `submitLeaf` uses the supplied ones.

| Command | Prints as JSON |
| --- | --- |
| `crossecute archive witness <config> <safe>` | The Safe's selected head, authority hash and encoded graph. |
| `crossecute archive catch-up <config> <safe> <from-head> [<to-head>]` | The submissions from a receiver's head to the target (the selected head by default), and `submitAuthorityBatch` calldata. |
| `crossecute archive leaf <config> <transmitter> <root> <leaf-hash> <receiver-rpc-env> <receiver>` | `relayLeaf` calldata for the source transmitter and `submitLeaf` calldata for the receiver, under the graph the receiver selects. |

Without `--offline` the commands read the source chain at its finalized block. None sends a
transaction. A command that fails prints its error to stderr, writes nothing to stdout and exits
with status 1. `leaf` also requires the receiver to accept the transmitter and the leaf to be
addressed to it. It does not quote the relay fee or check the receiver's nonce, replay state or
execution window.

##### Retrieve without the source chain

`witness`, `catch-up` and `leaf` take `--offline` to read the archive alone, for when the source
chain cannot be reached and a destination still needs delivery. `OfflineEvidenceSource(archive)` is
the same reader behind them. It answers the guard's `selection`, `publishedAuthority` and
`isPublished` from the archive's own logs, as of the archive's cursor, so it checks the archive
against itself and not against the chain. The output carries `archiveCursor`, `checked: "archive
only"` and a note, in place of `sourceBlock`, and the command repeats the point on stderr. An
offline result:

- cannot show that a newer update exists, or that the newest segment is complete: `witness` and
  the default target of `catch-up` are the newest update the archive holds;
- rests on logs the chain has not confirmed: altered signature or approval bytes pass, since the
  Safe transaction hash does not cover them, while a graph that differs from the signed authority
  hash, or a Safe transaction hash that differs from its head, is refused;
- is safe to submit: a receiver verifies the signatures of whatever is delivered to it, and the
  source guard checks a witness against its stored selection when an update executes, so a wrong
  result fails there. It is not safe to treat as current.

`catch-up --offline` fails with "not an ancestor" when the archive lacks a link between the two
heads, for example from a sync that ended early; finish the sync and retry. `leaf --offline` reads
only the receiver, on its own RPC. It takes the registering Safe from the receiver's selected graph,
requires the receiver to follow the archive's guard, uses archived approvals only and returns only
`submitCalldata`. A relay needs the source chain, which checks the live Safe, so `relayCalldata` is
left out. An offline `leaf` does not confirm that the transmitter registered the root.

#### Test the archive against a local node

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
| A provider that silently drops logs | `sync` succeeds and `verify` fails, as described above under [Archive guard evidence](#archive-guard-evidence). Only a missing log the archive's own checks need is detected. |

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

### Signed bootstrap

```ts
import {
  encodeCalls, encodeEvmChain, bootstrapCalldataSigned, authorityGraphHash,
} from "@crossecute/sdk";

// selection is guard.selection(ownerSafe); authority is the graph that hashes to selection.authorityHash.
if (authorityGraphHash(homeChainId, authority) !== selection.authorityHash) throw new Error("not the selected graph");
const data = bootstrapCalldataSigned(
  encodeEvmChain(destinationChainId),
  { guard, updateHead: selection.updateHead, authority, setupCalls: encodeCalls(setupCalls) },
  ownerSafe,
  attributes,
);
const envelope = signedDispatchTx(homeChainId, ownerSafe, transmitter, safeNonce, data);
```

`bootstrap(payload, attributes)` is a separate Safe CALL like any signed send. Its payload is
`Payload.encodeBootstrap(destinationChainIdentifier, abi.encode(SignedBootstrap(guard, updateHead,
abi.encode(graph), setupCalls)))`, and `setupCalls` is `abi.encode(Call[])`. Both quote and send
require `guard` to be the Safe's installed guard and the head and graph hash to equal its
selection, and the Safe must have activated first. Price it with
`signedTransmitterAbi.quoteBootstrap(payload, attributes)`, which validates the same body.
`bootstrapCalldataSigned(destination, body, owner, attributes)` and `encodeBootstrapBodySigned(body, owner)`
reject a zero head and run `requireAuthorityGraph(graph, owner)`, which checks what the receiver
checks of the body's shape: `owner` as the root at position zero (a graph canonical for another
Safe is rejected), nonzero descendant positions, canonical depth-first order without cycles,
duplicates or unreachable nodes, valid thresholds and owner kinds, and at most 16 owners per Safe.
They cannot check the head, the graph hash or positions against the guard; compare
`authorityGraphHash` with the guard's selection as above. The Foundry `SignedDispatch.bootstrapBodySigned`
validates nothing. Signatures prove nothing about a carried graph, so the destination trusts the provider
and the source transceiver for it. A failed source transport reverts the Safe's bootstrap
execution and the Safe can sign another; a second delivery to an existing receiver reverts.
Bootstrap carries no historical updates.

There is no signed zkSync/Tron path here; signed LayerZero OFT conduits are covered by [their own
section](#layerzero-oft-conduits). Provider payload sizing and gas must
include signatures, nested verification, proof and receiver work. The inherited 200k payload /
1m bootstrap defaults do not cover general signed delivery. These encoders do not certify a
live provider cap, fee, simulation result, signature quorum or destination state.

### Foundry signed builders

`SignedDispatch` supplies the same field encodings, Merkle root and per-leaf proofs
(`SignedDispatch.proof`), standalone/bootstrap/root calldata, wire bodies, relay and direct-submission calldata.
`bootstrapBodySigned(guard, updateHead, graph, setupCalls)` and `bootstrapCalldataSigned(destinationChainIdentifier, body,
attributes)` build the bootstrap of the previous section without validating the graph. Import `ExecutionLeaf`,
`SafeTxEvidence`, and `NestedSafeApproval` from
`@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol` and `AuthorityGraph` from
`@crossecute/protocol/messaging/authority/AuthorityGraph.sol`; `SafeTx` in `Types.sol` re-exports
the shared guard type. Build individual signed transactions with
`SignedDispatch.transaction(transmitter, nonce, data, value)`, hash with `SafeTxHash`, and
write Forge Attest input with `PlanJson.safeTxTypedData(homeChainId, ownerSafe, tx)`.
Simulate receiver calls and full provider entry points against pinned forks separately;
`CrossecuteScript._plan` is the plain-mode planner.

`test/SignedDispatch.t.sol` writes committed Solidity reference vectors for hashes, nested
wire encodings, calldata and atomic batches. `vectors/authority.json` holds two of protocol's own
#109 bootstrap vectors, copied at the pinned revision by the sync script; Solidity and TypeScript
both reproduce their encoded body, and TypeScript their record and graph hashes. TypeScript
verifies parity against those vectors, plus odd tree sizes, tampering, replay identities,
graph validation and source nonce order.
`test/MerklePackage.t.sol` writes `vectors/merkle.json` (trees of 1, 2, 3, 5, 8 and 9 leaves and
a tree over several receivers) and checks the protocol guard's cast-computed three-leaf root and
leaf hashes. TypeScript builds the same trees and compares every encoded leaf, hash, root and proof.
`test/MerklePackageJson.t.sol` writes `vectors/merkle-package-guard5.json` and
`vectors/merkle-package-multi.json` with `MerklePackageJson`; TypeScript parses and verifies each file
and re-serializes it to the same bytes. `test/ProposalScripts.t.sol` and `test/AuthorityRelayScript.t.sol`
run each proposal script on an input against mocks and write `vectors/scaffold-<kind>.json` with the input,
the mocked chain reads and the derived hash; TypeScript re-serializes the input to the same bytes and
derives the same hash from the same reads.
`vectors/evidence.json` holds guard logs and contract reads recorded from protocol's real guard, Safes
and conduits by `python3 scripts/evidence-vectors.py <protocol checkout>`, which runs
`scripts/SdkEvidenceVectors.t.sol` in that checkout. The run delivers the recovered evidence to a
source transmitter and a receiver, and `ts/test/evidence.test.ts` requires the readers to build the
same calldata. CI regenerates the file at the pinned revision with `--check`.

### Merkle package and delivery bundle

`buildMerklePackage(leaves, receiverNonces)` produces the root, leaf hashes and proofs that the
guard's `publishLeaves` records for the same ordered leaves, as a `MerklePackage` with
`version: 1`. `publishMerklePackageCalldata(pkg)` is the `publishLeaves` calldata; each entry's `hash` is the
indexed hash of its `LeafPublished` event, and `registerRootCalldata(pkg.root)` is the owner Safe's
registration. A plan is rejected when it holds a duplicate leaf, two different batches at one
receiver nonce (the receiver's conflicting-batch revert), a nonce below the receiver's observed
`nextNonce`, or receiver nonces that are missing, repeated or unused. One batch at one nonce with
different attributes is allowed, as the receiver records execution IDs without attributes.
`requireMerklePackage` rebuilds the tree from the leaves and checks every recorded root, hash and
proof; the leaf order is part of the package.

A Foundry script drafts the same package by extending `MerklePackageScript`, which extends
`CrossecuteScript`: it runs on the home chain, forks each destination, and writes the file the other
owners review and `parseMerklePackage` reads. The receiver comes from the transmitter, as in the plain
planner, and its `nextNonce` is read on the destination fork, so a script names neither.

```solidity
_useHome(registry, transmitter);
uint256 base = _useDestination(vm.envString("BASE_RPC_URL"));

_addLeaf(base, 0, deadline, calls, new bytes[](0));         // next free nonce, simulated as the receiver
MerklePackage memory pkg = _merklePackage();                // checks the plan, builds root, hashes, proofs
_writeMerklePackage(pkg, "out/merkle.json");

bytes memory data = MerklePackages.registerRootCalldata(pkg);       // the owner Safe's signed CALL
SafeTx memory t = SignedDispatch.transaction(address(transmitter), safeNonce, data, 0);
vm.writeFile("out/register-root.json", PlanJson.safeTxTypedData(block.chainid, transmitter.owner(), t));
```

`_addLeaf` takes the transmitter's recorded receiver once the destination is bootstrapped and the
registry-derived prediction before. It reads the receiver's `nextNonce()` the first time a chain is used
and reuses that value for every later leaf, so one package never mixes blocks. A receiver that is not yet
deployed starts at nonce 0, and a deployed receiver without `nextNonce()` reverts with
`ReceiverNonceUnreadable`. Each leaf's calls run as the receiver on the destination fork and keep their
effects, so a later leaf simulates on top. `_addLeaf(chainId, nonce, ...)` queues the same batch at a
given nonce under other attributes; later free nonces follow it. The helper covers EVM destinations.
For any other leaf, call `MerklePackages.build` with the leaves and observed receiver nonces directly.

`MerklePackages.build` applies the plan rules above and reverts with `DuplicateLeaf`,
`ConflictingNonce`, `StaleNonce`, `MissingReceiverNonce`, `UnusedReceiverNonce` or
`DuplicateReceiverNonce`. `MerklePackageJson.toJson` writes the TypeScript layout (decimal-string
integers, lowercase hex, `version: 1`). `MerklePackages.publishLeavesCalldata(pkg)` is the guard's
`publishLeaves` calldata. As with `CrossecuteScript`, a receiver that is not yet deployed meets no code
in simulation, so a callback into it that it would refuse succeeds there.

### Scaffold a proposal for Forge Attest

`crossecute scaffold <kind> <config.json> <directory>` writes `<directory>/input.json` and
`<directory>/attest.toml` for one Safe proposal, and for `signed-send` and `register-root` the
unsigned delivery bundle `<directory>/unsigned-bundle.json` that `signed-propose` takes. Run it from the root of an ops repo that installs
the SDK under `node_modules`. The directory must not exist yet, so each proposal gets its own and
several can sit in one repo. The claim runs the SDK's producer script for the kind,
`node_modules/@crossecute/sdk/contracts/<Script>.sol`, on a fork of the Safe's chain at
`sourceBlock`. The script reads the input path from `CROSSECUTE_INPUT`, which the claim sets in
`[run.env]`, derives the Safe transaction from the input and the fork's state, and writes Forge
Attest's `safe-eip712` input to `out/<directory>/input.safe-tx.json`. The scaffold writes no Solidity.

The input holds only what chain state cannot supply. Everything else is read on the pinned fork,
so the attestation shows the transaction follows from the reviewed input at that block:

| Kind | Script | From the input | From the pinned fork |
| --- | --- | --- | --- |
| `signed-send` | `SignedSendScript` | destination chain, calls, attributes, fee buffer | recipient (`recipientOn`, so the destination must be bootstrapped), fee (`quoteMessageSigned`), transmitter balance |
| `register-root` | `RegisterRootScript` | Merkle package: leaves and receiver nonces | the root is rebuilt from the leaves; the guard must have published it and the transmitter must not have registered it |
| `signed-bootstrap` | `SignedBootstrapScript` | destination chain, setup calls, attributes, fee buffer, authority graph | the Safe's guard, its selected update head, a graph hash equal to the selection, an unbootstrapped destination, fee (`quoteBootstrap`), transmitter balance |
| `authority-relay` | `AuthorityRelayScript` | per receiver: transmitter, destination block and RPC name, expected head and graph hash, recipient, published submission, attributes; optional multicall | the submission's predecessor and new graph hash, decoded from its signed transaction; each fee (`quoteAuthority`, which also requires the guard's publication); each receiver's selection on its destination fork |

Every script checks the chain id, that the Safe has not spent the nonce, that the Safe's own
`getTransactionHash` agrees with the SDK's hash, and that the input's `registry` places every
transmitter the input names, as `CrossecuteScript` checks its conduit. The three signed kinds also
require Safe 1.5.0 and a transmitter in signed mode owned by the Safe. Signed sends and bootstraps
are paid from the transmitter's balance, so their `value` tops it up to the quoted fee plus
`feeBufferBps` (default 1000, 10%), and is zero when the balance already covers that.

The send quote runs before anyone signs, so it prices `threshold` EOA-length signatures (65 bytes
each, read from the Safe) and no nested approvals. A quorum that signs through nested Safes sends
more bytes than that: contract signatures and the approval evidence collected for each nested
Safe. `feeBufferBps` must cover the difference, so set it higher for such a quorum. The scripts do
not simulate the calls on the destination,
and `register-root` keeps the package's recorded receiver nonces rather than reading them again.

The input file is compact JSON with decimal-string integers, checksummed addresses and lowercase
hex. Each script re-serializes what it parsed and refuses any other text, so what reviewers read is
exactly what the script used. Re-run the scaffold rather than editing an input by hand.

Every config names the claim and the Safe: `producerRepo`, `safeNetwork`, `sourceRpcEnv`,
`sourceBlock`, `safe`, `nonce` and `registry` (the Crossecute registry on the Safe's chain), with optional `producerCommit` and `producerSetup` (default
`pnpm install --frozen-lockfile --ignore-scripts`; use `npm ci --ignore-scripts` in an npm repo).
The CLI reads the chain id from the `sourceRpcEnv` RPC. The kinds add:

- `signed-send`: `transmitter`, `destinationChainId`, `calls` (`[{"target", "value", "data"}]`),
  `attributes`, and optional `feeBufferBps`.
- `register-root`: `transmitter` and `merkle`, the path of the package file `serializeMerklePackage`
  or `MerklePackageScript._writeMerklePackage` writes. Publish the leaves before `sourceBlock`.
- `signed-bootstrap`: `transmitter`, `destinationChainId`, `setupCalls`, `attributes`,
  `guardFromBlock` (the earliest block the guard could have executed, for recovering the selected
  graph), and optional `feeBufferBps`.
- `authority-relay`: as in [Authority catch-up with Forge Attest](#authority-catch-up-with-forge-attest).

```json
{
  "producerRepo": "https://github.com/your-organization/ops",
  "safeNetwork": "ethereum",
  "sourceRpcEnv": "MAINNET_RPC_URL",
  "sourceBlock": "22000000",
  "safe": "0x0000000000000000000000000000000000000002",
  "nonce": "42",
  "registry": "0x0000000000000000000000000000000000000001",
  "transmitter": "0x0000000000000000000000000000000000000003",
  "destinationChainId": "8453",
  "calls": [{ "target": "0x0000000000000000000000000000000000000005", "value": "0", "data": "0xd09de08a" }],
  "attributes": []
}
```

```bash
crossecute scaffold signed-send send-config.json proposals/send-42
```

The ops repo needs the [Foundry remappings](#install) and permission to read the inputs and write
`out`:

```toml
[profile.default]
fs_permissions = [{ access = "read", path = "./proposals" }, { access = "write", path = "./out" }]
```

The CLI prints the `forge script` command that reproduces the output locally. Run it, commit
`input.json` and `attest.toml`, set `producer_commit` in the claim to that commit, and share
`unsigned-bundle.json` with the owners, who sign with `signed-propose` and `signed-confirm` and
`--attest` ([Propose, confirm and export through Safe
Queue](#propose-confirm-and-export-through-safe-queue)). The bundle hashes to the claim's
`expected_safe_tx_hash`. A signed bootstrap has no bundle, since a delivery bundle carries only a
standalone send or a `registerRoot`; its owners sign with Forge Attest's own `--attest` flow, which
shows no destination notice. In TypeScript, `scaffoldProposal(rpc, input, sourceBlock)` derives the
envelope from the same reads, and `scaffoldFiles`, `scaffoldClaim` and `scaffoldBundle` write the
files. `parseScaffoldInput` reads an input back and refuses non-canonical text.

A plain-mode plan keeps its own `CrossecuteScript` producer, as in the [Forge Attest](#forge-attest)
section.

### Propose, confirm and export through Safe Queue

Take the unsigned bundle `crossecute scaffold` writes, or build the standalone or Merkle
`envelope` as above and save one. For a Merkle
registration, pass the same `merkle` package to everyone signing so they can inspect the calls
and verify the root in the queued transaction.

```ts
writeFileSync("unsigned-bundle.json", serializeDeliveryBundle(
  buildDeliveryBundle({ envelope, signatures: "0x", merkle }),
));
```

Install `cast` and connect the Ledger for the owner address used in each command. Set
`SAFE_API_KEY` for authenticated access to the [Safe Queue Service](https://docs.safe.global/core-api/safe-queue-service-overview).
Share the unsigned bundle with the other owners. The proposal appears in the Safe{Wallet} queue.
Each owner reviews the destination calls and uses the SDK signing command so they see and
acknowledge the destination execution notice before the Ledger signs.

```bash
PRODUCER=https://github.com/you/your-ops-repo@<40-hex commit you reviewed>
crossecute signed-propose unsigned-bundle.json "$OWNER_A" --attest attest.toml --producer "$PRODUCER"
crossecute signed-confirm unsigned-bundle.json "$OWNER_B" --attest attest.toml --producer "$PRODUCER"
crossecute signed-export unsigned-bundle.json "$OWNER_A" "$OWNER_B" > delivery.json
```

`signed-propose` and `signed-confirm` take either `--attest <attest.toml> --producer <repo>@<commit>`
or `--no-attest`. `--producer` is the repository and full commit the owner reviewed, typed by the
owner rather than read from `attest.toml`: whoever writes `attest.toml` chooses the producer it
names, so a config and bundle from the same untrusted sender would otherwise attest each other.
The repository must match the config's `producer_repo` string exactly. The command refuses an
`attest.toml` whose `producer_repo` or `producer_commit` differs from the pin before it fetches
Forge Attest, because `attest.sh` runs the producer's script. It then fetches Forge Attest at the
commit the SDK exports as `FORGE_ATTEST_COMMIT` (v1.4.1), runs `attest.sh --json` on the checked
copy of the config on the owner's machine, and continues only if the run attests, the verdict
names the pinned producer, and exactly one claim derived the bundle's `safeTxHash`. That claim
must name the bundle's Safe address and nonce, its domain hash must be the bundle's, and in a
file with `[[run]]` tables its chain must be the home chain. The command then prints the producer
repository and commit with the notice. `crossecute scaffold` writes such a claim, with the unsigned
bundle, for a standalone send or a `registerRoot`
([Scaffold a proposal for Forge Attest](#scaffold-a-proposal-for-forge-attest)); a producer of your own
writes the transaction with `PlanJson.safeTxTypedData` and sets `safe_address` and `safe_nonce` in its
claim, as in the [Forge Attest](#forge-attest) example. The run needs `git`, `forge`, `cast`,
`jq`, `curl`, `sha256sum`, network access and the claim's RPC environment variables. Review the
producer script at the pinned commit as well: the attestation shows that the transaction is that
script's output, not that the script is right.

The SDK accepts only a verdict from a run it started. A verdict file is not evidence: anyone can
write `"attested": true`. Use `--no-attest` for a transaction no Forge script produces. The owner
then relies on reviewing the destination calls in the bundle.

The export arguments identify the EOA owners whose signatures form quorum on the target
receiver. Check the receiver's stored authority before choosing them. Export verifies the
individual signatures against the exact queued Safe transaction and packs them in Safe owner
address order. This queue workflow accepts typed-data and Safe `eth_sign` EOA signatures.
For nested Safe signatures, assemble the full Safe signature blob and any nested evidence with
the existing bundle builder. The receiver checks the actual quorum and execution conditions.

An independent submitter can load `delivery.json` with `parseDeliveryBundle`, build calldata
with `submitMessageFromBundle(bundle)` or `submitLeafFromBundle(bundle, index)`, and send it
directly to the bootstrapped receiver named in the standalone message or leaf. The queue
workflow performs off-chain proposal and confirmation requests. Direct submission can succeed
while the source transaction is still pending and the bridge is offline.

For another signing interface, use `SafeQueue.propose` and `SafeQueue.confirm` with a
`SafeQueueSigner`. Its `attest` field is `{ producer, run }`, where `producer` is the repository
and commit the owner pinned and `run` runs Forge Attest and returns the parsed `--json` verdict,
or is `null` to skip the provenance check. `SafeQueue` checks the verdict with
`requireAttestedBundle` before `acknowledge` runs, and passes the attested producer (or `null`)
to `acknowledge`, which must present the notice and return the owner's decision. The SDK calls
`signTypedData` only after the owner accepts. Use the SDK signing path for every owner to get
the acknowledgment. Safe{Wallet}'s built-in confirmation screen and `attest.sh --attest` run
their own signing flows and show no notice.

Safe Queue replaces the Safe Transaction Service's off-chain queue endpoints, which Forge Attest
v1.4.1 still uses. While both services run, each copies proposals and confirmations written to
the other, usually within a few seconds
([migration guide](https://docs.safe.global/core-api/safe-queue-service-migration)). Read back
from the service you wrote to, since the other can briefly return 404.

### LayerZero OFT conduits

The `layerzero-oft` binding sends every message through an OFT its own team operates, from the
conduit itself, and a factory with no owner creates the conduit at home and its receiver on each
destination. Its rules are protocol's
[`docs/providers/layerzero-oft-spec.md`](https://github.com/crossecute/protocol/blob/536a30d6aab1369bb8f5ac39f85fde49234c1992/docs/providers/layerzero-oft-spec.md)
(L1 to L5 and the OFT prerequisites O1 to O7). Use the signed SDK builders `sendMessageCalldataSigned`, `registerRootCalldata`, `relayLeafCalldata`, `submitLeafCalldata`,
`submitMessageCalldata`, `bootstrapCalldataSigned`, the Merkle package and the delivery bundle. The OFT
transmitter implements the same signed bootstrap hooks as every signed transmitter, and the factory's
`signedConduitBootstrap(route, owner, salt, body)` builds the destination envelope on chain from the body
`bootstrapCalldataSigned` encodes. The owner and salt must derive the calling conduit. What is OFT specific is the options attribute and conduit creation.

```ts
import {
  chainKey, encodeCalls, encodeEvm, encodeEvmChain, lzOftCreateTx, lzOftDestinations, lzOftRoot, lzOptionsAttribute,
  predictLzOftConduit, bootstrapCalldataSigned, sendMessageCalldataSigned,
} from "@crossecute/sdk";

// Peers of the home OFT, one per destination; the factory reads them, the SDK does not.
const home = { chainKey: chainKey(homeChainId), eid: homeEid };
const destinations = lzOftDestinations(peers, home); // peers contain chainId, eid and oft
const destRoot = lzOftRoot(destinations, home);
// proxyInitCodeHash is the deployed factory's PROXY_INIT_CODE_HASH() (lzOftConduitFactoryAbi).
const conduit = predictLzOftConduit(factory, { owner: ownerSafe, salt, homeChainKey: home.chainKey, homeEid, homeOft, destRoot }, proxyInitCodeHash);
// Compare with `predictConduit` on the deployed factory before relying on it.
const creation = lzOftCreateTx(homeChainId, ownerSafe, factory, safeNonce, salt, homeOft, destinations); // Safe CALL

const attributes = [lzOptionsAttribute(rawOptions)];
const send = sendMessageCalldataSigned(encodeEvm(destinationChainId, conduit), encodeCalls(calls), attributes);
const bootstrap = bootstrapCalldataSigned(encodeEvmChain(destinationChainId), body, ownerSafe, attributes);
```

**The one attribute.** The conduit accepts only `abi.encodePacked(OPTIONS_ATTRIBUTE, rawOptions)` with
`OPTIONS_ATTRIBUTE = bytes4(keccak256("crossecute.lz.options"))`, and at most one attribute per send.
`lzOptionsAttribute(rawOptions)` and the Foundry `LzOft.optionsAttribute(rawOptions)` build it. The raw
options replace the default lzCompose option whole, so they must carry the compose gas the destination
needs. Protocol reads an attribute with no options as present and empty, not as "use the defaults", so
both builders reject empty options and odd-length hex; the content is not otherwise validated. Any other
attribute reverts.

**Creation.** The owner Safe calls `createTransmitter(salt, homeOft, destinations)` on
`ILzOftConduitFactory`. Each `Destination { chainKey, eid, oft }` commits to a chain, its endpoint ID
and the home OFT's peer on that chain. The protocol's `LzOftConduitAddress` library hashes each
destination twice and builds the destination root from those leaf hashes. The factory derives the
CREATE2 salt as `keccak256(abi.encode(owner, salt, homeChainKey, homeEid, homeOft, destRoot))`.

`lzOftDestinations` resolves chain IDs to chain keys and sorts the records by chain key.
`requireLzOftDestinations`, `lzOftRoot` and `createLzOftTransmitterCalldata` validate the factory's
strict ascending order and return `DestinationsNotSorted(index)` for out-of-order or repeated
keys. They reject an empty list with `NoDestinations` and invalid records with `BadDestination(index)`.
The online factory and conduits surface `PeerChanged(eid, expected, actual)` if the OFT peer differs
from the committed destination. Solidity scripts use `ILzOftConduitFactory.Destination` and
`LzOft.requireDestinations`, `LzOft.root`, `LzOft.createTransmitterCalldata` and `LzOft.predictConduit`.
Destinations are fixed at creation. Adding another chain requires another conduit.

This creation path serves plain and signed conduits alike, and the factory fixes the mode at creation
from the owner Safe's guard (`SafeViewer.isSigned`): the Crossecute guard must already be installed on
the Safe when the creation transaction executes, or the conduit is plain and stays plain. The signed
bootstrap further needs the guard's authority activated. The SDK cannot read the Safe's guard without
an RPC, so it does not check this; read the guard slot before signing and `isSigned(conduit)` on the
factory afterwards. Plan and simulate plain OFT conduits elsewhere: `CrossecuteScript` resolves a
conduit through the registry, in which this binding has no route.

**Addresses.** `predictLzOftConduit` and `LzOft.predictConduit` take the factory address, which is the
same on every chain it is deployed to, and `proxyInitCodeHash`, which is required. Pass the deployed
factory's `PROXY_INIT_CODE_HASH()`: it is what the factory's own `predictConduit` hashes, and a different
build of `Proxy` gives different addresses. `LZ_OFT_PROXY_INIT_CODE_HASH` and `LzOft.PROXY_INIT_CODE_HASH`
are the pinned protocol revision's value, taken from protocol's own build artifact, for tests and for
checking the deployed one. The conduit's receiver is at the conduit's own address on every destination:
the factory's `predictReceiver` returns the calling conduit, so the recipient of a send is
`encodeEvm(destinationChainId, conduit)`.

**Sends carry no tokens.** The conduit sets `amountLD` and `minAmountLD` to zero for every send and
bootstrap (L3.1), so a send moves only its fee, paid from the conduit's balance like any signed send.
Nothing here builds a `SendParam`.

**Signed bootstrap size is lane specific.** The graph and the setup calls in the body are variable
size, and the destination envelope adds the home fields and proof, so its size and compose gas depend on
the lane and the authority. The default compose gas the transmitter sends with is not a bound for it.
Measure the lane, quote with `quoteBootstrap`, and pass an options attribute with the gas it needs
(protocol #118 tracks fee, gas and payload caps).

**Prerequisites the SDK does not check.** A conduit must not be created on an OFT that fails one of
these, and nothing here reads chain state:

- O1: `send` writes the caller as `composeFrom`.
- O2: the OFT is peered both ways with every destination's OFT. Peers are checked at creation and at
  each send, by the contracts.
- O3: its enforced options for a send with a compose message carry lzReceive gas.
- O4: it accepts a send of 0 tokens.
- O5: its `lzReceive` is unordered.
- O6: every chain involved is a `parity` chain in protocol's `deploy/chains.toml`, so the factory has one
  address.
- O7: the conduit's own team operates the OFT, since its owner, delegate and upgrade admin can stop the
  conduit's channel.

`deploy/CHECKS.md` section 7 in protocol says how to check each. An eid that belongs to another chain
than its leaf's is not caught at creation either; that destination's bootstrap fails.

**Not covered.** Live fee, gas, compose gas and payload cap
validation (protocol #118); building the destination compose, which the factory does; planning plain
OFT conduits; zkSync and Tron, whose CREATE2 formulas place the conduits elsewhere.

`vectors/lzoft.json`, written by `test/LzOft.t.sol`, holds the leaf hashes of 11 destinations, roots of
1, 2, 3, 4, 5, 8, 9 and 11 leaves, and the calldata, salt and address of a conduit with 5, which
both languages reproduce. `vectors/lzoft-protocol.json` holds the options selector and `Proxy` initcode hash the pinned protocol gives, and the CI `protocol-pin` job
runs protocol's `LzOftMessage`, `LzMessage` and `LzOftConduitFactory` over `vectors/lzoft.json` with
`scripts/check-lzoft-vectors.py`, as protocol has no literal OFT vectors of its own.
