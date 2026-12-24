# LayerZero OFT conduits

Part of the [SDK usage guide](usage.md).

The `layerzero-oft` binding sends every message through an OFT its own team operates, from the
conduit itself, and a factory with no owner creates the conduit at home and its receiver on each
destination. Its rules are protocol's
[`docs/providers/layerzero-oft-spec.md`](https://github.com/crossecute/protocol/blob/b0a79a16b8e39ab6849866080868e7a7da7de35f/docs/providers/layerzero-oft-spec.md)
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
