// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {CrossecuteScript} from "@crossecute/sdk/CrossecuteScript.sol";
import {Plan, SafeTx} from "@crossecute/sdk/Types.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {LzReleaseFixture, LzStack} from "./LzRelease.sol";
import {ILiveSafe, SafeDeployment, SafeDeployments} from "./SafeDeployments.sol";
import {ConduitScript} from "./ForkScripts.sol";

/// @notice `CrossecuteScript` on a plain LayerZero conduit of the release, homed on Ethereum and owned
///         by a live Safe 1.5.0: `_verifyConduit` against the release registry, `_receiverOn` against
///         the release transceiver, simulation on Base, Arbitrum and Fraxtal forks, and `_plan`, whose
///         calls are checked against their encoding and whose fee against what the transmitter
///         actually charges when the Safe executes the plan through the live endpoint.
contract PlainConduitForkTest is LzReleaseFixture {
    uint256 constant OWNER_KEY = 0xA11CE;
    bytes32 constant PACKET_SENT = keccak256("PacketSent(bytes,bytes,address)");

    LzStack stack;
    ILiveSafe safe;
    address conduit;
    ConduitScript script;

    function setUp() public {
        LaunchChains.fork(HOME);
        stack = _lzStack(HOME);
        SafeDeployment memory d = SafeDeployments.all()[3];
        safe = SafeDeployments.create(d, d.singleton, vm.addr(OWNER_KEY), 0);
        assertEq(safe.VERSION(), "1.5.0");

        LaunchChain[] memory remotes = new LaunchChain[](3);
        (remotes[0], remotes[1], remotes[2]) = (LaunchChain.Base, LaunchChain.Arbitrum, LaunchChain.Fraxtal);
        conduit = _createConduit(stack, address(safe), bytes32(0), remotes);

        script = new ConduitScript();
        vm.makePersistent(address(script));
        script.useHome(stack.registry, conduit);
        for (uint256 i; i < remotes.length; ++i) {
            script.useDestination(LaunchChains.name(remotes[i]), LaunchChains.forkBlock(remotes[i]));
        }
    }

    /// @dev A view the receiver can call on every destination: the live endpoint's own eid.
    function _readEid() internal pure returns (Call[] memory calls) {
        calls = new Call[](1);
        calls[0] = Call(LZ_ENDPOINT, 0, abi.encodeWithSignature("eid()"));
    }

    function test_theReceiverIsTheConduitsAddressOnEveryDestination() public {
        assertEq(script.receiverOn(8453), conduit);
        assertEq(script.receiverOn(42161), conduit);
        assertEq(script.receiverOn(252), conduit);
    }

    function test_aFraxtalMessageNeedsTheOwnersSetDvnFirst() public {
        script.add(252, _readEid(), new bytes[](0));
        vm.expectRevert(abi.encodeWithSelector(CrossecuteScript.LzDeadDvn.selector, 252, _lzEid(LaunchChain.Fraxtal)));
        script.add(252, _readEid(), new bytes[](0));
    }

    function test_thePlanExecutesThroughTheSafeAndPaysExactlyItsFee() public {
        _pinConduitDvn(conduit, address(safe), HOME, LaunchChain.Fraxtal);
        uint256[5] memory dest = [uint256(8453), 8453, 252, 252, 42161];
        bool[5] memory bootstrap = [true, false, true, false, true];
        for (uint256 i; i < dest.length; ++i) {
            assertGt(script.add(dest[i], _readEid(), new bytes[](0)), 0, "simulated on the destination fork");
        }
        Plan memory p = script.plan();

        assertEq(p.homeChainId, 1);
        assertEq(p.owner, address(safe));
        assertEq(p.transmitter, conduit);
        assertEq(p.calls.length, dest.length);
        bytes memory body = Payload.encodeCalls(_readEid());
        OwnableTransmitter c = OwnableTransmitter(payable(conduit));
        for (uint256 i; i < dest.length; ++i) {
            assertEq(p.batches[i].bootstrap, bootstrap[i]);
            assertEq(p.batches[i].receiver, conduit);
            assertEq(p.calls[i].target, conduit);
            bytes memory expected = bootstrap[i]
                ? abi.encodeCall(
                    c.bootstrap, (Payload.encodeBootstrap(Erc7930.encodeEvmChain(dest[i]), body), new bytes[](0))
                )
                : abi.encodeCall(c.sendMessage, (Erc7930.encodeEvm(dest[i], conduit), body, new bytes[](0)));
            assertEq(p.calls[i].data, expected);
        }
        uint256 topUp = p.fee + p.fee * 1000 / 10_000;
        assertGt(p.fee, 0);
        assertEq(p.calls[0].value, topUp, "an empty transmitter is topped up to the fee and buffer");

        (SafeTx memory t, bytes32 h) = script.safeTx(p, safe.nonce());
        assertEq(
            h, safe.getTransactionHash(t.to, t.value, t.data, t.operation, 0, 0, 0, address(0), address(0), t.nonce)
        );
        vm.deal(address(safe), topUp);
        vm.recordLogs();
        SafeDeployments.exec(safe, t, OWNER_KEY);

        assertEq(conduit.balance, topUp - p.fee, "the transmitter paid exactly the planned fee");
        assertEq(_packets(vm.getRecordedLogs()), dest.length, "one LayerZero packet per call");
        assertTrue(c.isBootstrappedOn(8453) && c.isBootstrappedOn(42161) && c.isBootstrappedOn(252));
    }

    function _packets(Vm.Log[] memory logs) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == LZ_ENDPOINT && logs[i].topics[0] == PACKET_SENT) ++n;
        }
    }
}
