// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExecutionLeaf} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {ICrossecuteGuard} from "@crossecute/protocol/safe-guard/ICrossecuteGuard.sol";
import {GuardDiscovery} from "@crossecute/protocol/safe-guard/GuardDiscovery.sol";
import {MerklePackage, MerklePackages, ReceiverNonce} from "./MerklePackage.sol";
import {MerklePackageJson} from "./MerklePackageJson.sol";
import {ProposalJson} from "./ProposalJson.sol";
import {ProposalScript} from "./ProposalScript.sol";
import {SignedDispatch} from "./SignedDispatch.sol";
import {SafeTx} from "./Types.sol";

/// @title RegisterRootScript
/// @notice Forge Attest producer for the owner Safe's signed `registerRoot` of a Merkle package.
/// @dev The root is rebuilt from the input's leaves and receiver nonces with `MerklePackages.build`,
///      and the canonical check requires the recorded root, hashes and proofs to be the rebuilt ones.
///      On the fork the Safe's guard must have published the root and the transmitter must not have
///      registered it, which `registerRoot` requires. Receiver nonces are as the package recorded
///      them; they are not re-read on the destinations.
contract RegisterRootScript is ProposalScript {
    string internal constant KIND = "register-root";

    struct RegisterRoot {
        ProposalJson.Header header;
        address transmitter;
        MerklePackage merkle;
    }

    function run() external returns (bytes32 safeTxHash) {
        (string memory path, string memory json) = _readInput();
        RegisterRoot memory r = _parseRegisterRoot(json);
        ProposalJson.requireCanonical(path, json, _registerRootJson(r));
        return _writeProposal(path, r.header, _registerRootTx(r), true);
    }

    function _registerRootTx(RegisterRoot memory r) internal view returns (SafeTx memory) {
        _requireChain(r.header.chainId);
        _requireSignedConduit(r.header.registry, r.transmitter, r.header.safe);
        bytes32 root = r.merkle.root;
        if (!ICrossecuteGuard(GuardDiscovery.transactionGuard(r.header.safe)).isPublished(root)) {
            revert ISignedTransmitter.RootNotPublished(root);
        }
        if (ISignedTransmitter(r.transmitter).isRootRegistered(root)) {
            revert ISignedTransmitter.RootAlreadyRegistered(root);
        }
        return SignedDispatch.transaction(r.transmitter, r.header.nonce, SignedDispatch.registerRootCalldata(root), 0);
    }

    function _parseRegisterRoot(string memory json) internal pure returns (RegisterRoot memory r) {
        r.header = ProposalJson.header(json, KIND);
        r.transmitter = vm.parseJsonAddress(json, ".transmitter");
        if (vm.parseJsonUint(json, ".merkle.version") != MerklePackages.VERSION) {
            revert ProposalJson.NonCanonicalInput(".merkle.version");
        }
        ReceiverNonce[] memory nonces = new ReceiverNonce[](vm.parseJsonArrayLength(json, ".merkle.receiverNonces"));
        for (uint256 i; i < nonces.length; ++i) {
            string memory at = string.concat(".merkle.receiverNonces[", vm.toString(i), "]");
            nonces[i] = ReceiverNonce(
                vm.parseJsonBytes(json, string.concat(at, ".destination")),
                vm.parseJsonUint(json, string.concat(at, ".nextNonce"))
            );
        }
        ExecutionLeaf[] memory leaves = new ExecutionLeaf[](vm.parseJsonArrayLength(json, ".merkle.leaves"));
        for (uint256 i; i < leaves.length; ++i) {
            string memory at = string.concat(".merkle.leaves[", vm.toString(i), "]");
            leaves[i] = ExecutionLeaf({
                destination: vm.parseJsonBytes(json, string.concat(at, ".destination")),
                nonce: vm.parseJsonUint(json, string.concat(at, ".nonce")),
                validAfter: vm.parseJsonUint(json, string.concat(at, ".validAfter")),
                deadline: vm.parseJsonUint(json, string.concat(at, ".deadline")),
                calls: vm.parseJsonBytes(json, string.concat(at, ".calls")),
                attributes: vm.parseJsonBytesArray(json, string.concat(at, ".attributes"))
            });
        }
        r.merkle = MerklePackages.build(leaves, nonces);
    }

    function _registerRootJson(RegisterRoot memory r) internal pure returns (string memory) {
        return string.concat(
            ProposalJson.headerJson(KIND, r.header),
            ',"transmitter":"',
            vm.toString(r.transmitter),
            '","merkle":',
            MerklePackageJson.toJson(r.merkle),
            "}"
        );
    }
}
