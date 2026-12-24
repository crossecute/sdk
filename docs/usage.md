# SDK usage guide

Use Foundry to simulate destination calls and build a Safe transaction on the home chain.
Give the plan and Safe typed data to the reviewer, who can check that the transaction
matches the plan before signing.

On this page:

- [Build a transaction for two destinations](#foundry), first [on local forks](#try-it-on-local-forks)
- [Verify a transaction you received](#verify-a-transaction)
- [Use the TypeScript API](#typescript)

On other pages:

| Page | Covers |
| --- | --- |
| [Forge Attest](forge-attest.md) | Reproduce a Safe transaction with Forge Attest, scaffold a proposal, and propose, confirm and export signatures through Safe Queue. |
| [Safe-signed dispatch](safe-signed-dispatch.md) | Build a Safe-signed operation: standalone sends, Merkle trees, relay, direct submission and signed bootstraps. |
| [Safe authority](safe-authority.md) | Activate a Safe's authority, change its owners, and bring receivers up to date. |
| [Evidence archive](evidence-archive.md) | Recover signed evidence from the guard's logs, and keep, verify and read an archive of them. |
| [LayerZero OFT conduits](layerzero-oft-conduits.md) | Create a `layerzero-oft` conduit and send through it. |
| [Development](development.md) | Work on the SDK: its tests, the fork suite and the local node tests. |

To try the CLI with sample files, start with the [offline quickstart](../README.md#verify-a-sample-safe-transaction).
The sample pair comes from the [Foundry Safe transaction test](../test/SafeTx.t.sol).

## Choose a path

```mermaid
flowchart TD
    Start{"What do you have?"}
    Start -->|"A plan and a Safe transaction to review"| Check["Run crossecute check<br/>(Verify a transaction)"]
    Start -->|"Calls to run on other chains"| Mode{"Is the conduit plain or Safe-signed?"}
    Mode -->|"Plain"| Plan["Simulate the calls and build one Safe transaction<br/>(Foundry)"]
    Mode -->|"Safe-signed"| Activate["Activate the Safe's authority<br/>(Safe authority)"]
    Activate --> Build["Bootstrap the receiver, then build a standalone send or a Merkle root<br/>(Safe-signed dispatch)"]
    Build --> Sign["Owners sign through Safe Queue<br/>(Forge Attest)"]
    Plan --> Provider["Provider delivery: a source-chain transaction pays the provider,<br/>which delivers to the receiver"]
    Sign --> Provider
    Sign --> Direct["Direct submission: anyone sends the signed evidence<br/>to the receiver on the destination"]
```

The name in parentheses is the section or page that covers the step. A conduit's mode is fixed when its
transmitter is created. A plain receiver runs what the provider delivers and refuses direct submission. A
Safe-signed receiver verifies the owners' signatures itself, so a complete signed bundle can run there
before the source transaction executes, and canceling the source transaction does not revoke it.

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
as the fork suite does ([Development](development.md#development)), a 1-of-1 Safe 1.5.0 owned by anvil's first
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
