// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {LzReleaseFixture, LzStack} from "./LzRelease.sol";
import {ILiveSafe, SafeDeployment, SafeDeployments} from "./SafeDeployments.sol";

/// @notice The contract the walkthrough transfers.
contract LocalTarget is Ownable {
    constructor(address owner_) Ownable(owner_) {}
}

/// @notice What `script/Example.s.sol` needs, on local anvil forks of Ethereum, Base and Arbitrum:
///         on Ethereum the release's LayerZero stack as `LzReleaseFixture` deploys it, a 1-of-1 Safe 1.5.0
///         and that Safe's plain conduit; on Base and Arbitrum a `LocalTarget` owned by the conduit's
///         receiver. Run by `scripts/local-stack.sh`, which loads each fork's state dump into its node.
/// @dev Deploys with cheatcodes into Forge's copy of each node, then writes the touched accounts with
///      `vm.dumpState`; nothing is broadcast. No destination stack is deployed and nothing relays between
///      the nodes, so a plan can be checked but its messages are never delivered.
contract LocalStack is LzReleaseFixture {
    /// anvil's first and second default accounts.
    address constant SAFE_OWNER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;
    address constant NEW_OWNER = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    /// Keeps the Safe off any address the live factory already filled for the same owner.
    uint256 constant SAFE_SALT_NONCE = uint256(keccak256("crossecute local stack"));

    string constant DUMPS = "out/local-stack/";

    /// @dev Plain mode reads no guard, and skipping it skips the guard's build.
    function _deploysGuard(LaunchChain) internal pure override returns (bool) {
        return false;
    }

    function run() external {
        string memory homeRpc = vm.envString("LOCAL_RPC_ETHEREUM");
        string memory baseRpc = vm.envString("LOCAL_RPC_BASE");
        string memory arbitrumRpc = vm.envString("LOCAL_RPC_ARBITRUM");

        _select(homeRpc, LaunchChain.Ethereum);
        LzStack memory stack = _lzStack(LaunchChain.Ethereum);
        SafeDeployment memory d = SafeDeployments.all()[3];
        ILiveSafe safe = SafeDeployments.create(d, d.singleton, SAFE_OWNER, SAFE_SALT_NONCE);
        // Covers a plan's top-up of the transmitter, which the Safe pays when it executes.
        vm.deal(address(safe), 1 ether);
        LaunchChain[] memory remotes = new LaunchChain[](2);
        (remotes[0], remotes[1]) = (LaunchChain.Base, LaunchChain.Arbitrum);
        address conduit = _createConduit(stack, address(safe), bytes32(0), remotes);
        vm.dumpState(string.concat(DUMPS, "ethereum.json"));

        address baseTarget = _target(baseRpc, LaunchChain.Base, conduit);
        address arbitrumTarget = _target(arbitrumRpc, LaunchChain.Arbitrum, conduit);

        vm.writeFile(
            "out/local-stack.env",
            string.concat(
                _line("MAINNET_RPC_URL", homeRpc),
                _line("BASE_RPC_URL", baseRpc),
                _line("ARBITRUM_RPC_URL", arbitrumRpc),
                _line("CROSSECUTE_REGISTRY", vm.toString(stack.registry)),
                _line("CROSSECUTE_TRANSMITTER", vm.toString(conduit)),
                _line("BASE_TARGET", vm.toString(baseTarget)),
                _line("ARBITRUM_TARGET", vm.toString(arbitrumTarget)),
                _line("NEW_OWNER", vm.toString(NEW_OWNER)),
                _line("SAFE_NONCE", "0")
            )
        );
    }

    function _select(string memory rpc, LaunchChain c) private returns (uint256 fork) {
        fork = vm.createSelectFork(rpc);
        require(block.chainid == LaunchChains.chainId(c), string.concat(LaunchChains.name(c), ": wrong chain"));
    }

    /// @dev Also loads the receiver's account, so the dump carries it and the node serves it without
    ///      asking its upstream RPC for state at the fork block, which a pruned node drops within minutes.
    function _target(string memory rpc, LaunchChain c, address receiver) private returns (address target) {
        _select(rpc, c);
        target = address(new LocalTarget(receiver));
        require(receiver.code.length == 0, "the receiver's address already has code");
        vm.dumpState(string.concat(DUMPS, LaunchChains.name(c), ".json"));
    }

    function _line(string memory name, string memory value) private pure returns (string memory) {
        return string.concat("export ", name, "=", value, "\n");
    }
}
