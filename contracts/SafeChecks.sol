// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {ISafe} from "./ISafe.sol";
import {SafeTx} from "./Types.sol";
import {SafeTxHash} from "./SafeTxHash.sol";

/// @notice Checks a drafted Safe transaction against the Safe on the selected fork.
library SafeChecks {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    error SafeNonceUsed(uint256 nonce, uint256 current);
    error SafeTxHashMismatch(bytes32 safe, bytes32 local);
    error WrongSafeVersion(string expected, string actual);

    /// @notice Reverts if the Safe has spent `t.nonce` or its own `getTransactionHash` disagrees with
    ///         `SafeTxHash` under this chain's domain, then logs the hashes a signer's device shows.
    function requireUnspent(address safe, SafeTx memory t) internal view returns (bytes32 safeTxHash) {
        uint256 current = ISafe(safe).nonce();
        if (t.nonce < current) revert SafeNonceUsed(t.nonce, current);
        safeTxHash = SafeTxHash.hash(block.chainid, safe, t);
        bytes32 live = ISafe(safe)
            .getTransactionHash(
                t.to,
                t.value,
                t.data,
                t.operation,
                t.safeTxGas,
                t.baseGas,
                t.gasPrice,
                t.gasToken,
                t.refundReceiver,
                t.nonce
            );
        if (live != safeTxHash) revert SafeTxHashMismatch(live, safeTxHash);

        console2.log("Safe %s on chain %s, nonce %s", safe, block.chainid, t.nonce);
        console2.log("domain hash:  %s", vm.toString(SafeTxHash.domainSeparator(block.chainid, safe)));
        console2.log("message hash: %s", vm.toString(SafeTxHash.structHash(t)));
        console2.log("safeTxHash:   %s", vm.toString(safeTxHash));
    }

    function requireVersion(address safe, string memory expected) internal view {
        string memory actual = ISafe(safe).VERSION();
        if (keccak256(bytes(actual)) != keccak256(bytes(expected))) revert WrongSafeVersion(expected, actual);
    }
}
