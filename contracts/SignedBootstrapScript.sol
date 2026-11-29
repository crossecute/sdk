// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {ChainKey} from "@crossecute/protocol/addressing/ChainKey.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {GuardDiscovery} from "@crossecute/protocol/safe-guard/GuardDiscovery.sol";
import {ISourceAuthorityGuard} from "@crossecute/protocol/safe-guard/authority/ISourceAuthorityGuard.sol";
import {AuthoritySelection} from "@crossecute/protocol/safe-guard/authority/AuthorityUpdateTypes.sol";
import {AuthorityUpdateEncoding} from "@crossecute/protocol/messaging/authority/AuthorityUpdateEncoding.sol";
import {AuthorityGraph, AuthorityNode} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {SafeAuthorityRecord, SafeOwner} from "@crossecute/protocol/messaging/signed/types/SafeAuthorityTypes.sol";
import {PlanJson} from "./PlanJson.sol";
import {ProposalJson} from "./ProposalJson.sol";
import {ProposalScript} from "./ProposalScript.sol";
import {SignedDispatch} from "./SignedDispatch.sol";
import {SafeTx} from "./Types.sol";

/// @title SignedBootstrapScript
/// @notice Forge Attest producer for the owner Safe's signed `bootstrap` of one EVM destination.
/// @dev The guard and update head come from the fork: the Safe's installed guard and its selection.
///      The input's graph must hash to that selection's `authorityHash`. The value tops the transmitter
///      up to `quoteBootstrap` plus `feeBufferBps`. The setup calls are not simulated on the destination.
contract SignedBootstrapScript is ProposalScript {
    string internal constant KIND = "signed-bootstrap";

    struct SignedBootstrapInput {
        ProposalJson.Header header;
        address transmitter;
        uint256 destinationChainId;
        Call[] setupCalls;
        bytes[] attributes;
        uint256 feeBufferBps;
        AuthorityGraph authority;
    }

    error AlreadyBootstrapped(uint256 destinationChainId);

    function run() external returns (bytes32 safeTxHash) {
        (string memory path, string memory json) = _readInput();
        SignedBootstrapInput memory b = _parseSignedBootstrap(json);
        ProposalJson.requireCanonical(path, json, _signedBootstrapJson(b));
        return _writeProposal(path, b.header, _signedBootstrapTx(b), true);
    }

    function _signedBootstrapTx(SignedBootstrapInput memory b) internal returns (SafeTx memory t) {
        _requireChain(b.header.chainId);
        address safe = b.header.safe;
        _requireSignedConduit(b.header.registry, b.transmitter, safe);
        if (OwnableTransmitter(payable(b.transmitter)).isBootstrapped(ChainKey.forEvm(b.destinationChainId))) {
            revert AlreadyBootstrapped(b.destinationChainId);
        }
        address guard = GuardDiscovery.transactionGuard(safe);
        AuthoritySelection memory selected = ISourceAuthorityGuard(guard).selection(safe);
        if (selected.authorityHash == bytes32(0)) revert ISignedTransmitter.NoSignedAuthority(safe);
        if (AuthorityUpdateEncoding.graphHash(block.chainid, b.authority) != selected.authorityHash) {
            revert ISignedTransmitter.BootstrapAuthorityMismatch();
        }
        bytes memory identifier = Erc7930.encodeEvmChain(b.destinationChainId);
        bytes memory body = SignedDispatch.bootstrapBodySigned(
            guard, selected.updateHead, b.authority, Payload.encodeCalls(b.setupCalls)
        );
        t = SignedDispatch.transaction(
            b.transmitter, b.header.nonce, SignedDispatch.bootstrapCalldataSigned(identifier, body, b.attributes), 0
        );
        bytes memory payload = Payload.encodeBootstrap(identifier, body);
        vm.prank(safe);
        uint256 fee = OwnableTransmitter(payable(b.transmitter)).quoteBootstrap(payload, b.attributes);
        t.value = _topUp(b.transmitter, fee, b.feeBufferBps);
    }

    function _parseSignedBootstrap(string memory json) internal pure returns (SignedBootstrapInput memory b) {
        b.header = ProposalJson.header(json, KIND);
        b.transmitter = vm.parseJsonAddress(json, ".transmitter");
        b.destinationChainId = vm.parseJsonUint(json, ".destinationChainId");
        b.setupCalls = ProposalJson.calls(json, ".setupCalls");
        b.attributes = vm.parseJsonBytesArray(json, ".attributes");
        b.feeBufferBps = vm.parseJsonUint(json, ".feeBufferBps");
        b.authority.nodes = new AuthorityNode[](vm.parseJsonArrayLength(json, ".authority.nodes"));
        for (uint256 i; i < b.authority.nodes.length; ++i) {
            string memory node = string.concat(".authority.nodes[", vm.toString(i), "]");
            string memory record = string.concat(node, ".record");
            SafeOwner[] memory owners = new SafeOwner[](vm.parseJsonArrayLength(json, string.concat(record, ".owners")));
            for (uint256 j; j < owners.length; ++j) {
                string memory owner = string.concat(record, ".owners[", vm.toString(j), "]");
                uint256 kind = vm.parseJsonUint(json, string.concat(owner, ".kind"));
                if (kind > type(uint8).max) revert ProposalJson.NonCanonicalInput(owner);
                // forge-lint: disable-next-line(unsafe-typecast) bounded above
                owners[j] = SafeOwner(vm.parseJsonAddress(json, string.concat(owner, ".owner")), uint8(kind));
            }
            b.authority.nodes[i] = AuthorityNode(
                SafeAuthorityRecord(
                    vm.parseJsonAddress(json, string.concat(record, ".safe")),
                    vm.parseJsonUint(json, string.concat(record, ".threshold")),
                    owners
                ),
                vm.parseJsonBytes32(json, string.concat(node, ".position"))
            );
        }
    }

    function _signedBootstrapJson(SignedBootstrapInput memory b) internal pure returns (string memory) {
        return string.concat(
            ProposalJson.headerJson(KIND, b.header),
            ',"transmitter":"',
            vm.toString(b.transmitter),
            '","destinationChainId":"',
            vm.toString(b.destinationChainId),
            '","setupCalls":',
            ProposalJson.callsJson(b.setupCalls),
            ',"attributes":',
            PlanJson.bytesArray(b.attributes),
            ',"feeBufferBps":"',
            vm.toString(b.feeBufferBps),
            '","authority":',
            _graphJson(b.authority),
            "}"
        );
    }

    /// @dev `{"nodes":[{"record":{"safe","threshold","owners":[{"owner","kind"}]},"position"}]}`, the
    ///      member order of the protocol's `AuthorityGraph`.
    function _graphJson(AuthorityGraph memory g) internal pure returns (string memory json) {
        json = '{"nodes":[';
        for (uint256 i; i < g.nodes.length; ++i) {
            SafeAuthorityRecord memory r = g.nodes[i].record;
            json = string.concat(
                json,
                i == 0 ? "" : ",",
                '{"record":{"safe":"',
                vm.toString(r.safe),
                '","threshold":"',
                vm.toString(r.threshold),
                '","owners":['
            );
            for (uint256 j; j < r.owners.length; ++j) {
                json = string.concat(
                    json,
                    j == 0 ? "" : ",",
                    '{"owner":"',
                    vm.toString(r.owners[j].owner),
                    '","kind":"',
                    vm.toString(r.owners[j].kind),
                    '"}'
                );
            }
            json = string.concat(json, ']},"position":"', vm.toString(g.nodes[i].position), '"}');
        }
        json = string.concat(json, "]}");
    }
}
