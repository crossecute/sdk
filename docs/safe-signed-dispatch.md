# Safe-signed dispatch

Part of the [SDK usage guide](usage.md). The Safe must [activate its authority](safe-authority.md)
before a signed bootstrap, and owners sign sends and root registrations
[through Safe Queue](forge-attest.md#propose-confirm-and-export-through-safe-queue).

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

## Standalone sends and direct delivery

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
authenticate signatures; [`EvidenceSource`](evidence-archive.md#recover-evidence-from-the-guard) does both for a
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

## Published trees, relay and direct delivery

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

## Signed bootstrap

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
page](layerzero-oft-conduits.md#layerzero-oft-conduits). Provider payload sizing and gas must
include signatures, nested verification, proof and receiver work. The inherited 200k payload /
1m bootstrap defaults do not cover general signed delivery. These encoders do not certify a
live provider cap, fee, simulation result, signature quorum or destination state.

## Foundry signed builders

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

## Merkle package and delivery bundle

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
