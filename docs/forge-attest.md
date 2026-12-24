# Forge Attest

Part of the [SDK usage guide](usage.md). The example here is the plain-mode
[example script](../script/Example.s.sol) from [Foundry](usage.md#foundry).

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

## Scaffold a proposal for Forge Attest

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
- `authority-relay`: as in [Authority catch-up with Forge Attest](safe-authority.md#authority-catch-up-with-forge-attest).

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

The ops repo needs the [Foundry remappings](usage.md#install) and permission to read the inputs and write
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

## Propose, confirm and export through Safe Queue

Take the unsigned bundle `crossecute scaffold` writes, or build the standalone or Merkle
`envelope` as in [Safe-signed dispatch](safe-signed-dispatch.md) and save one. For a Merkle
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
