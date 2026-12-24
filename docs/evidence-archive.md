# Evidence archive

Part of the [SDK usage guide](usage.md). It covers the evidence that
[Safe-signed dispatch](safe-signed-dispatch.md) and [authority updates](safe-authority.md) publish.

## Recover evidence from the guard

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

## Archive guard evidence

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

### Verify an archive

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

### Check an archive's progress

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

### Retrieve from an archive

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

#### Retrieve without the source chain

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
