// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {ISignedTransmitterInit} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {SafeTxEvidence} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {ConduitChecks} from "./ConduitChecks.sol";
import {ISafe} from "./ISafe.sol";
import {PlanJson} from "./PlanJson.sol";
import {ProposalJson} from "./ProposalJson.sol";
import {SafeChecks} from "./SafeChecks.sol";
import {SafeTx} from "./Types.sol";

/// @title ProposalScript
/// @notice The skeleton of the SDK's Forge Attest producers. Each kind runs on the Safe's chain
///         (`--fork-url`, pinned by the claim's `fork_block`), reads the committed input that
///         `CROSSECUTE_INPUT` names, derives one Safe transaction from it and the fork's state, and
///         writes Forge Attest's `safe-eip712` input to `ProposalJson.outputPath(input)`.
/// @dev The input supplies only what chain state cannot: the reviewed intent (calls, leaves, the
///      graph, the relayed submission), the Safe and nonce, and the registry every transmitter is
///      checked against. Fees, routes, guard selections and
///      the Safe's own hash come from the fork, so the attested file is a function of the input and
///      the pinned block.
abstract contract ProposalScript is Script {
    string internal constant INPUT_ENV = "CROSSECUTE_INPUT";
    /// The Safe version the guard and transmitter verify signed dispatch against.
    string internal constant SIGNED_SAFE_VERSION = "1.5.0";

    error WrongChain(uint256 expected, uint256 actual);
    error NotSignedConduit(address transmitter, address safe);

    function _readInput() internal view returns (string memory path, string memory json) {
        path = _inputPath();
        ProposalJson.outputPath(path);
        json = vm.readFile(path);
    }

    /// @dev Virtual so tests running in parallel need not share one process environment.
    function _inputPath() internal view virtual returns (string memory) {
        return vm.envString(INPUT_ENV);
    }

    function _requireChain(uint256 chainId) internal view {
        if (block.chainid != chainId) revert WrongChain(chainId, block.chainid);
    }

    /// @notice `ConduitChecks.verify`, then the signed mode and owner that signed `sendMessage`,
    ///         `bootstrap` and `registerRoot` require.
    function _requireSignedConduit(address registry, address transmitter, address safe) internal view {
        ConduitChecks.verify(registry, transmitter);
        if (!ISignedTransmitterInit(transmitter).isSigned() || OwnableTransmitter(payable(transmitter)).owner() != safe)
        {
            revert NotSignedConduit(transmitter, safe);
        }
    }

    /// @notice Value that tops the transmitter's balance up to `fee` plus `bufferBps`, as
    ///         `CrossecuteScript._plan` does. Signed sends and bootstraps are paid from that balance.
    function _topUp(address transmitter, uint256 fee, uint256 bufferBps) internal view returns (uint256) {
        uint256 needed = fee + fee * bufferBps / 10_000;
        uint256 balance = transmitter.balance;
        return needed > balance ? needed - balance : 0;
    }

    /// @notice Evidence for pricing `t` before anyone signs: `threshold` EOA-shaped signatures with zero
    ///         `r` and `s`. The quote prices that length and no nested approvals, so a quorum that signs
    ///         through nested Safes sends more bytes than were quoted, which `feeBufferBps` must cover.
    function _quoteEvidence(address safe, SafeTx memory t) internal view returns (SafeTxEvidence memory evidence) {
        uint256 threshold = ISafe(safe).getThreshold();
        bytes memory signatures = new bytes(threshold * 65);
        for (uint256 i; i < threshold; ++i) {
            signatures[i * 65 + 64] = 0x1b;
        }
        evidence.signedSafeTx.safeTx = t;
        evidence.signedSafeTx.signatures = signatures;
    }

    /// @notice Checks `t` against the Safe on this fork and writes it next to the input's path.
    /// @param signed Whether `t` is a signed dispatch, which requires a Safe at `SIGNED_SAFE_VERSION`.
    function _writeProposal(string memory inputPath, ProposalJson.Header memory h, SafeTx memory t, bool signed)
        internal
        returns (bytes32 safeTxHash)
    {
        _requireChain(h.chainId);
        if (signed) SafeChecks.requireVersion(h.safe, SIGNED_SAFE_VERSION);
        safeTxHash = SafeChecks.requireUnspent(h.safe, t);
        (string memory output, string memory directory) = ProposalJson.outputPath(inputPath);
        vm.createDir(directory, true);
        vm.writeFile(output, PlanJson.safeTxTypedData(h.chainId, h.safe, t));
    }
}
