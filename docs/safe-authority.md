# Safe authority

Part of the [SDK usage guide](usage.md). A Safe's authority is the owner graph that receivers verify
[Safe-signed dispatch](safe-signed-dispatch.md) against.

## Authority model

A signed conduit and a plain conduit of one provider share one salt, `keccak256(abi.encode(owner,
userSalt, homeChainKey))` for the registry providers and the six-field salt of
[LayerZero OFT conduits](layerzero-oft-conduits.md#layerzero-oft-conduits) for that binding, so no address commits to the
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

## Authority proposals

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

### Prepare an authority update from the command line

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

### Save a submission before sending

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
digest-checked, flushed, never-replaced files as the [archive](evidence-archive.md#archive-guard-evidence), and the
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

## Authority catch-up with Forge Attest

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
[Scaffold a proposal for Forge Attest](forge-attest.md#scaffold-a-proposal-for-forge-attest). Set the named RPC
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
