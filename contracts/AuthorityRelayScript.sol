// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IReceiverAuthority} from "@crossecute/protocol/messaging/authority/IReceiverAuthority.sol";
import {AuthorityGraph} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {AuthorityUpdateEncoding} from "@crossecute/protocol/messaging/authority/AuthorityUpdateEncoding.sol";
import {ChildUpdate} from "@crossecute/protocol/messaging/authority/ChildUpdate.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {Bytes} from "@crossecute/protocol/messaging/signed/Bytes.sol";
import {SafeTxEvidence} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {GuardDiscovery} from "@crossecute/protocol/safe-guard/GuardDiscovery.sol";
import {ISourceAuthorityGuard} from "@crossecute/protocol/safe-guard/authority/ISourceAuthorityGuard.sol";
import {AuthoritySelection, AuthorityUpdate} from "@crossecute/protocol/safe-guard/authority/AuthorityUpdateTypes.sol";
import {ConduitChecks} from "./ConduitChecks.sol";
import {PlanJson} from "./PlanJson.sol";
import {ProposalJson} from "./ProposalJson.sol";
import {ProposalScript} from "./ProposalScript.sol";
import {SignedDispatch} from "./SignedDispatch.sol";
import {SafeTx} from "./Types.sol";

interface IAuthorityRelayMulticall {
    struct Call3Value {
        address target;
        bool allowFailure;
        uint256 value;
        bytes callData;
    }

    function aggregate3Value(Call3Value[] calldata calls) external payable;
}

/// @title AuthorityRelayScript
/// @notice Forge Attest producer for a Safe proposal that funds `relayAuthority` for the next published
///         authority update of one receiver, or of several receivers through Multicall3's
///         `aggregate3Value` when the input names `multicall`.
/// @dev On the source fork each transmitter must be a conduit the input's registry places, and its
///      submission the direct successor of `previousHead`: the update its signed transaction carries
///      names `previousHead` and the hash of the submitted graph. Each fee is `quoteAuthority` as the
///      account that will call the transmitter (the Safe, or the multicall), which also requires the
///      submission to be the guard's publication. Each receiver must still select `previousHead` and
///      `previousAuthorityHash` at `destinationBlock` on the RPC its `destinationRpcEnv` names. The relay
///      need not be the Safe's own conduit, so no owner or Safe-version check applies.
contract AuthorityRelayScript is ProposalScript {
    string internal constant KIND = "authority-relay";

    struct Relay {
        address transmitter;
        uint256 destinationChainId;
        uint256 destinationBlock;
        string destinationRpcEnv;
        address receiver;
        bytes32 previousHead;
        bytes32 previousAuthorityHash;
        bytes recipient;
        bytes submission;
        bytes[] attributes;
    }

    /// @dev `multicall` is zero for a single relay sent directly to its transmitter.
    struct AuthorityRelays {
        ProposalJson.Header header;
        address multicall;
        Relay[] relays;
    }

    error WrongRelayChain(uint256 expected, uint256 actual);
    error ReceiverSelectionChanged(uint256 index);
    error InvalidRelayBatch();
    error DuplicateRelayReceiver(uint256 index);
    error NotAuthoritySuccessor(uint256 index);

    // Fork id + 1 per (destination RPC, block), so relays to one destination share a fork.
    mapping(bytes32 => uint256) private _destinationForks;

    function run() external returns (bytes32 safeTxHash) {
        (string memory path, string memory json) = _readInput();
        AuthorityRelays memory r = _parseAuthorityRelays(json);
        ProposalJson.requireCanonical(path, json, _authorityRelaysJson(r));
        return _writeProposal(path, r.header, _authorityRelaysTx(r), false);
    }

    /// @notice The proposal for `r`, after checking every receiver's selection on its destination fork.
    function _authorityRelaysTx(AuthorityRelays memory r) internal returns (SafeTx memory t) {
        if (block.chainid != r.header.chainId) revert WrongRelayChain(r.header.chainId, block.chainid);
        for (uint256 i; i < r.relays.length; ++i) {
            ConduitChecks.verify(r.header.registry, r.relays[i].transmitter);
            _requireSuccessor(r.relays[i], i);
        }
        if (r.multicall == address(0)) {
            if (r.relays.length != 1) revert InvalidRelayBatch();
            t = _authorityRelayTx(r.header, r.relays[0], r.header.safe);
        } else {
            t = _authorityRelayBatchTx(r.header, r.relays, r.multicall);
        }
        for (uint256 i; i < r.relays.length; ++i) {
            _checkAuthorityRelaySelection(r.relays[i], i);
        }
    }

    function _authorityRelayBatchTx(ProposalJson.Header memory h, Relay[] memory relays, address multicall)
        internal
        returns (SafeTx memory)
    {
        if (relays.length == 0) revert InvalidRelayBatch();
        uint256 total;
        IAuthorityRelayMulticall.Call3Value[] memory calls = new IAuthorityRelayMulticall.Call3Value[](relays.length);
        for (uint256 i; i < relays.length; ++i) {
            for (uint256 j; j < i; ++j) {
                if (
                    relays[j].destinationChainId == relays[i].destinationChainId
                        && relays[j].receiver == relays[i].receiver
                ) revert DuplicateRelayReceiver(i);
            }
            SafeTx memory relayTx = _authorityRelayTx(h, relays[i], multicall);
            total += relayTx.value;
            calls[i] = IAuthorityRelayMulticall.Call3Value(relayTx.to, false, relayTx.value, relayTx.data);
        }
        return SignedDispatch.transaction(
            multicall, h.nonce, abi.encodeCall(IAuthorityRelayMulticall.aggregate3Value, (calls)), total
        );
    }

    function _authorityRelayTx(ProposalJson.Header memory h, Relay memory relay, address quoteAccount)
        internal
        returns (SafeTx memory)
    {
        vm.prank(quoteAccount);
        uint256 fee =
            ISignedTransmitter(relay.transmitter).quoteAuthority(relay.recipient, relay.submission, relay.attributes);
        bytes memory data =
            abi.encodeCall(ISignedTransmitter.relayAuthority, (relay.recipient, relay.submission, relay.attributes));
        return SignedDispatch.transaction(relay.transmitter, h.nonce, data, fee);
    }

    /// @notice Reverts unless the submission's signed transaction is an authority update whose
    ///         predecessor is `relay.previousHead` and whose new hash is its graph's. Decoded as the
    ///         receiver decodes it: a CALL of the guard's `selectAuthority`, or the strict ownership
    ///         batch for the transmitter's owner Safe. The planner's `predecessor` reads the same fields.
    function _requireSuccessor(Relay memory relay, uint256 index) internal view {
        address authoritySafe = OwnableTransmitter(payable(relay.transmitter)).deployer();
        address guard = GuardDiscovery.transactionGuard(authoritySafe);
        (SafeTxEvidence memory evidence, AuthorityGraph memory newGraph,) =
            abi.decode(relay.submission, (SafeTxEvidence, AuthorityGraph, ChildUpdate[]));
        SafeTx memory t = evidence.signedSafeTx.safeTx;
        AuthorityUpdate memory update;
        if (t.operation == 1) {
            (update,) = AuthorityUpdateEncoding.decodeOwnershipBatch(guard, authoritySafe, t.data);
        } else if (t.to == guard) {
            update =
                abi.decode(Bytes.arguments(t.data, ISourceAuthorityGuard.selectAuthority.selector), (AuthorityUpdate));
        } else {
            revert NotAuthoritySuccessor(index);
        }
        if (
            update.previousUpdateHash != relay.previousHead
                || update.newAuthorityHash != AuthorityUpdateEncoding.graphHash(block.chainid, newGraph)
        ) revert NotAuthoritySuccessor(index);
    }

    function _checkAuthorityRelaySelection(Relay memory relay, uint256 index) private {
        uint256 sourceFork = _enterDestination(relay);
        if (block.chainid != relay.destinationChainId) revert WrongRelayChain(relay.destinationChainId, block.chainid);
        AuthoritySelection memory selection = IReceiverAuthority(relay.receiver).selection();
        if (selection.updateHead != relay.previousHead || selection.authorityHash != relay.previousAuthorityHash) {
            revert ReceiverSelectionChanged(index);
        }
        _leaveDestination(sourceFork);
    }

    /// @dev Virtual so a test can run every chain in one EVM.
    function _enterDestination(Relay memory relay) internal virtual returns (uint256 sourceFork) {
        sourceFork = vm.activeFork();
        string memory rpc = vm.envString(relay.destinationRpcEnv);
        bytes32 key = keccak256(abi.encode(rpc, relay.destinationBlock));
        uint256 id = _destinationForks[key];
        if (id == 0) {
            id = vm.createFork(rpc, relay.destinationBlock) + 1;
            _destinationForks[key] = id;
        }
        vm.selectFork(id - 1);
    }

    function _leaveDestination(uint256 sourceFork) internal virtual {
        vm.selectFork(sourceFork);
    }

    function _parseAuthorityRelays(string memory json) internal view returns (AuthorityRelays memory r) {
        r.header = ProposalJson.header(json, KIND);
        if (vm.keyExistsJson(json, ".multicall")) r.multicall = vm.parseJsonAddress(json, ".multicall");
        r.relays = new Relay[](vm.parseJsonArrayLength(json, ".relays"));
        for (uint256 i; i < r.relays.length; ++i) {
            string memory at = string.concat(".relays[", vm.toString(i), "]");
            Relay memory relay = r.relays[i];
            relay.transmitter = vm.parseJsonAddress(json, string.concat(at, ".transmitter"));
            relay.destinationChainId = vm.parseJsonUint(json, string.concat(at, ".destinationChainId"));
            relay.destinationBlock = vm.parseJsonUint(json, string.concat(at, ".destinationBlock"));
            relay.destinationRpcEnv = vm.parseJsonString(json, string.concat(at, ".destinationRpcEnv"));
            relay.receiver = vm.parseJsonAddress(json, string.concat(at, ".receiver"));
            relay.previousHead = vm.parseJsonBytes32(json, string.concat(at, ".previousHead"));
            relay.previousAuthorityHash = vm.parseJsonBytes32(json, string.concat(at, ".previousAuthorityHash"));
            relay.recipient = vm.parseJsonBytes(json, string.concat(at, ".recipient"));
            relay.submission = vm.parseJsonBytes(json, string.concat(at, ".submission"));
            relay.attributes = vm.parseJsonBytesArray(json, string.concat(at, ".attributes"));
        }
    }

    function _authorityRelaysJson(AuthorityRelays memory r) internal pure returns (string memory json) {
        json = ProposalJson.headerJson(KIND, r.header);
        if (r.multicall != address(0)) json = string.concat(json, ',"multicall":"', vm.toString(r.multicall), '"');
        json = string.concat(json, ',"relays":[');
        for (uint256 i; i < r.relays.length; ++i) {
            json = string.concat(json, i == 0 ? "" : ",", _relayJson(r.relays[i]));
        }
        json = string.concat(json, "]}");
    }

    function _relayJson(Relay memory relay) private pure returns (string memory) {
        return string.concat(
            string.concat(
                '{"transmitter":"',
                vm.toString(relay.transmitter),
                '","destinationChainId":"',
                vm.toString(relay.destinationChainId),
                '","destinationBlock":"',
                vm.toString(relay.destinationBlock),
                '","destinationRpcEnv":"',
                relay.destinationRpcEnv,
                '","receiver":"',
                vm.toString(relay.receiver)
            ),
            string.concat(
                '","previousHead":"',
                vm.toString(relay.previousHead),
                '","previousAuthorityHash":"',
                vm.toString(relay.previousAuthorityHash),
                '","recipient":"',
                vm.toString(relay.recipient),
                '","submission":"',
                vm.toString(relay.submission),
                '","attributes":',
                PlanJson.bytesArray(relay.attributes),
                "}"
            )
        );
    }
}
