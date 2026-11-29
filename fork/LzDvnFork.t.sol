// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {LzDvn} from "@crossecute/sdk/LzDvn.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {ILzTransceiver, LzReleaseFixture, LzStack} from "./LzRelease.sol";

/// @notice `LzDvn` against the release's LayerZero transceiver and a plain conduit on each launch chain,
///         over LayerZero's live endpoint and send libraries, for every directed launch route (#94).
///         Its verdict must agree with the endpoint: a route it calls dead refuses the conduit's quote,
///         and one it calls live quotes.
/// @dev The transceiver sends the bootstrap, over the DVN governance pins where `layerzero.toml` pins
///      Fraxtal; the conduit sends every message after it, over the endpoint's default until its owner
///      calls `setDvn`. Each route is bootstrapped first, since a message quote needs the recorded
///      receiver.
contract LzDvnForkTest is LzReleaseFixture {
    address constant OWNER = address(0xA11CE);

    function test_fromEthereum() public {
        _check(LaunchChain.Ethereum);
    }

    function test_fromBase() public {
        _check(LaunchChain.Base);
    }

    function test_fromArbitrum() public {
        _check(LaunchChain.Arbitrum);
    }

    function test_fromFraxtal() public {
        _check(LaunchChain.Fraxtal);
    }

    function _check(LaunchChain local) internal {
        LaunchChains.fork(local);
        LzStack memory s = _lzStack(local);
        LaunchChain[] memory remotes = _others(local);
        address conduit = _createConduit(s, OWNER, bytes32(0), remotes);
        vm.deal(conduit, 100 ether);

        for (uint256 i; i < remotes.length; ++i) {
            LaunchChain remote = remotes[i];
            uint256 id = LaunchChains.chainId(remote);
            uint32 eid = _lzEid(remote);
            address pin = _lzDvn(local, remote);
            string memory route = string.concat(LaunchChains.name(local), " -> ", LaunchChains.name(remote));

            (bool dead, uint32 reported) = LzDvn.isDeadDvnRequired(s.transceiver, s.transceiver, id);
            assertFalse(dead, string.concat(route, ": the transceiver's bootstrap pathway is live"));
            assertEq(reported, eid, route);
            assertEq(ILzTransceiver(s.transceiver).dvnOf(eid), pin, string.concat(route, ": governance's pin"));
            bytes memory payload =
                Payload.encodeBootstrap(Erc7930.encodeEvmChain(id), Payload.encodeCalls(new Call[](0)));
            assertGt(OwnableTransmitter(payable(conduit)).quoteBootstrap(payload, new bytes[](0)), 0, route);
            vm.prank(OWNER);
            OwnableTransmitter(payable(conduit)).bootstrap(payload, new bytes[](0));

            (dead,) = LzDvn.isDeadDvnRequired(s.transceiver, conduit, id);
            assertEq(
                dead, pin != address(0), string.concat(route, ": the conduit's default is dead exactly when pinned")
            );
            if (dead) {
                vm.expectRevert();
                this.quoteMessage(conduit, id);
                _pinConduitDvn(conduit, OWNER, local, remote);
                (dead,) = LzDvn.isDeadDvnRequired(s.transceiver, conduit, id);
                assertFalse(dead, string.concat(route, ": live after the owner's setDvn"));
            }
            assertGt(this.quoteMessage(conduit, id), 0, route);
        }
    }

    /// @dev External so `expectRevert` sees the call.
    function quoteMessage(address conduit, uint256 chainId) external view returns (uint256) {
        OwnableTransmitter t = OwnableTransmitter(payable(conduit));
        return t.quoteMessage(t.recipientOn(chainId), Payload.encodeCalls(new Call[](0)), new bytes[](0));
    }

    function _others(LaunchChain local) internal pure returns (LaunchChain[] memory remotes) {
        LaunchChain[4] memory all = LaunchChains.all();
        remotes = new LaunchChain[](3);
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i] != local) remotes[n++] = all[i];
        }
    }
}
