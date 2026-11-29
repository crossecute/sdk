// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

enum LaunchChain {
    Ethereum,
    Base,
    Arbitrum,
    Fraxtal
}

/// @notice The four launch chains (crossecute/protocol#118) at pinned blocks.
/// @dev The blocks are the protocol's provider fork blocks at the release revision
///      (`contracts/evm/script/check-provider-forks.sh`), so this suite and the protocol's fork
///      checks read the same state. Each alias is a `[profile.fork.rpc_endpoints]` entry.
library LaunchChains {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function all() internal pure returns (LaunchChain[4] memory) {
        return [LaunchChain.Ethereum, LaunchChain.Base, LaunchChain.Arbitrum, LaunchChain.Fraxtal];
    }

    function chainId(LaunchChain c) internal pure returns (uint256) {
        if (c == LaunchChain.Ethereum) return 1;
        if (c == LaunchChain.Base) return 8453;
        if (c == LaunchChain.Arbitrum) return 42161;
        return 252;
    }

    function name(LaunchChain c) internal pure returns (string memory) {
        if (c == LaunchChain.Ethereum) return "ethereum";
        if (c == LaunchChain.Base) return "base";
        if (c == LaunchChain.Arbitrum) return "arbitrum";
        return "fraxtal";
    }

    function forkBlock(LaunchChain c) internal pure returns (uint256) {
        if (c == LaunchChain.Ethereum) return 26_458_714;
        if (c == LaunchChain.Base) return 60_020_248;
        if (c == LaunchChain.Arbitrum) return 526_037_294;
        return 44_198_047;
    }

    /// @notice Forks `c` at its pinned block and selects it. Reverts if the RPC serves another chain.
    function fork(LaunchChain c) internal returns (uint256 id) {
        id = VM.createSelectFork(name(c), forkBlock(c));
        require(block.chainid == chainId(c), string.concat(name(c), ": the RPC serves another chain"));
    }
}
