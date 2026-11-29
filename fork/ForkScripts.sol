// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {CrossecuteScript} from "@crossecute/sdk/CrossecuteScript.sol";
import {MerklePackageScript} from "@crossecute/sdk/MerklePackageScript.sol";
import {MerklePackage} from "@crossecute/sdk/MerklePackage.sol";
import {Plan, SafeTx} from "@crossecute/sdk/Types.sol";

/// @notice `CrossecuteScript`'s Safe sinks on the one chain a test has forked.
/// @dev `_selectHome` keeps the active fork, so no conduit or `_useHome` is needed.
contract SafeTxScript is CrossecuteScript {
    function _selectHome() internal override {}

    function safeTx(Plan memory p, uint256 nonce) external returns (SafeTx memory t, bytes32 safeTxHash) {
        return _safeTx(p, nonce);
    }

    function writeSafeTx(Plan memory p, uint256 nonce, string memory path) external returns (bytes32) {
        return _writeSafeTx(p, nonce, path);
    }
}

/// @notice `MerklePackageScript` (and through it `CrossecuteScript`) across real forks.
/// @dev Must be made persistent: it holds the fork ids and runs on every fork. A destination registered
///      with `setDestinationFork` is the test's own fork, which carries what the test deployed there;
///      any other comes from `_useDestination`, which forks it afresh.
contract ConduitScript is MerklePackageScript {
    mapping(uint256 chainId => uint256 forkPlusOne) private _heldForks;

    function useHome(address registry, address transmitter_) external {
        _useHome(registry, transmitter_);
    }

    function useDestination(string memory rpcAlias, uint256 blockNumber) external returns (uint256) {
        return _useDestination(rpcAlias, blockNumber);
    }

    function setDestinationFork(uint256 chainId, uint256 fork) external {
        _heldForks[chainId] = fork + 1;
    }

    function _selectDestination(uint256 chainId) internal override {
        uint256 held = _heldForks[chainId];
        if (held == 0) return super._selectDestination(chainId);
        vm.selectFork(held - 1);
    }

    function receiverOn(uint256 chainId) external returns (address) {
        return _receiverOn(chainId);
    }

    function add(uint256 chainId, Call[] memory calls, bytes[] memory attributes) external returns (uint256) {
        return _add(chainId, calls, attributes);
    }

    function plan() external returns (Plan memory) {
        return _plan();
    }

    function writeSafeTx(Plan memory p, uint256 nonce, string memory path) external returns (bytes32) {
        return _writeSafeTx(p, nonce, path);
    }

    function safeTx(Plan memory p, uint256 nonce) external returns (SafeTx memory t, bytes32 safeTxHash) {
        return _safeTx(p, nonce);
    }

    function addLeaf(
        uint256 chainId,
        uint256 validAfter,
        uint256 deadline,
        Call[] memory calls,
        bytes[] memory attributes
    ) external returns (uint256 nonce, uint256 gasUsed) {
        return _addLeaf(chainId, validAfter, deadline, calls, attributes);
    }

    function merklePackage() external view returns (MerklePackage memory) {
        return _merklePackage();
    }
}
