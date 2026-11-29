// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {SafeTxEvidence} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {PlanJson} from "./PlanJson.sol";
import {ProposalJson} from "./ProposalJson.sol";
import {ProposalScript} from "./ProposalScript.sol";
import {SignedDispatch} from "./SignedDispatch.sol";
import {SafeTx} from "./Types.sol";

/// @title SignedSendScript
/// @notice Forge Attest producer for a standalone signed `sendMessage` from the owner Safe.
/// @dev The recipient is the transmitter's `recipientOn`, which reverts until the destination is
///      bootstrapped. The value tops the transmitter up to `quoteMessageSigned` plus `feeBufferBps`;
///      see `_quoteEvidence` for what that quote covers. The calls are not simulated on the destination.
contract SignedSendScript is ProposalScript {
    string internal constant KIND = "signed-send";

    struct SignedSend {
        ProposalJson.Header header;
        address transmitter;
        uint256 destinationChainId;
        Call[] calls;
        bytes[] attributes;
        uint256 feeBufferBps;
    }

    function run() external returns (bytes32 safeTxHash) {
        (string memory path, string memory json) = _readInput();
        SignedSend memory s = _parseSignedSend(json);
        ProposalJson.requireCanonical(path, json, _signedSendJson(s));
        return _writeProposal(path, s.header, _signedSendTx(s), true);
    }

    function _signedSendTx(SignedSend memory s) internal returns (SafeTx memory t) {
        _requireChain(s.header.chainId);
        _requireSignedConduit(s.header.registry, s.transmitter, s.header.safe);
        bytes memory recipient = OwnableTransmitter(payable(s.transmitter)).recipientOn(s.destinationChainId);
        bytes memory data =
            SignedDispatch.sendMessageCalldataSigned(recipient, Payload.encodeCalls(s.calls), s.attributes);
        t = SignedDispatch.transaction(s.transmitter, s.header.nonce, data, 0);
        SafeTxEvidence memory evidence = _quoteEvidence(s.header.safe, t);
        vm.prank(s.header.safe);
        uint256 fee = ISignedTransmitter(s.transmitter).quoteMessageSigned(evidence);
        t.value = _topUp(s.transmitter, fee, s.feeBufferBps);
    }

    function _parseSignedSend(string memory json) internal pure returns (SignedSend memory s) {
        s.header = ProposalJson.header(json, KIND);
        s.transmitter = vm.parseJsonAddress(json, ".transmitter");
        s.destinationChainId = vm.parseJsonUint(json, ".destinationChainId");
        s.calls = ProposalJson.calls(json, ".calls");
        s.attributes = vm.parseJsonBytesArray(json, ".attributes");
        s.feeBufferBps = vm.parseJsonUint(json, ".feeBufferBps");
    }

    function _signedSendJson(SignedSend memory s) internal pure returns (string memory) {
        return string.concat(
            ProposalJson.headerJson(KIND, s.header),
            ',"transmitter":"',
            vm.toString(s.transmitter),
            '","destinationChainId":"',
            vm.toString(s.destinationChainId),
            '","calls":',
            ProposalJson.callsJson(s.calls),
            ',"attributes":',
            PlanJson.bytesArray(s.attributes),
            ',"feeBufferBps":"',
            vm.toString(s.feeBufferBps),
            '"}'
        );
    }
}
