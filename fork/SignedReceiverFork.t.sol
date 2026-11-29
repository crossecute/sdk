// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {ChainKey} from "@crossecute/protocol/addressing/ChainKey.sol";
import {TransceiverBase} from "@crossecute/protocol/messaging/transceiver/TransceiverBase.sol";
import {TransceiverExtension} from "@crossecute/protocol/messaging/transceiver/TransceiverExtension.sol";
import {AuthorityGraph, AuthorityNode} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {AuthorityUpdateEncoding} from "@crossecute/protocol/messaging/authority/AuthorityUpdateEncoding.sol";
import {ChildUpdate} from "@crossecute/protocol/messaging/authority/ChildUpdate.sol";
import {
    OWNER_EOA,
    SafeAuthorityRecord,
    SafeOwner
} from "@crossecute/protocol/messaging/signed/types/SafeAuthorityTypes.sol";
import {NestedSafeApproval, SafeTxEvidence} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {ISignedReceiver} from "@crossecute/protocol/messaging/inbound/ISignedReceiver.sol";
import {ICrossecuteGuard} from "@crossecute/protocol/safe-guard/ICrossecuteGuard.sol";
import {ISourceAuthorityGuard} from "@crossecute/protocol/safe-guard/authority/ISourceAuthorityGuard.sol";
import {SafeTxHash} from "@crossecute/sdk/SafeTxHash.sol";
import {SignedDispatch} from "@crossecute/sdk/SignedDispatch.sol";
import {MerklePackage} from "@crossecute/sdk/MerklePackage.sol";
import {SafeTx} from "@crossecute/sdk/Types.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {LzReleaseFixture, LzStack, ILzTransmitter} from "./LzRelease.sol";
import {ProtocolRelease} from "./ProtocolRelease.sol";
import {ILiveSafe, ISafeProxyFactory, SafeDeployment, SafeDeployments} from "./SafeDeployments.sol";
import {ConduitScript} from "./ForkScripts.sol";

struct Origin {
    uint32 srcEid;
    bytes32 sender;
    uint64 nonce;
}

interface ILayerZeroReceiver {
    function lzReceive(
        Origin calldata origin,
        bytes32 guid,
        bytes calldata message,
        address executor,
        bytes calldata extraData
    ) external payable;
}

interface IPolicyGuard {
    struct Configuration {
        address target;
        bytes4 selector;
        uint8 operation;
        address policy;
        bytes data;
    }

    function configureImmediately(Configuration[] calldata configurations) external;
}

interface IMultiSend {
    function multiSend(bytes memory transactions) external payable;
}

/// @dev Runs calls inside one call: the guard's `stageUpdate` holds what it stages in transient storage
///      for the current transaction only, and Forge clears it between a test's top-level calls.
contract Multicall {
    function run(address[] calldata targets, bytes[] calldata data) external {
        for (uint256 i; i < targets.length; ++i) {
            (bool ok, bytes memory reason) = targets[i].call(data[i]);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(reason, 0x20), mload(reason))
                }
            }
        }
    }
}

/// @notice `MerklePackageScript` against a signed receiver of the release on Base, bootstrapped from a
///         live Safe 1.5.0 on Ethereum that runs the release `CrossecuteGuard` with authority activated.
///         The bootstrap leaves through the live endpoint and is delivered by calling the destination
///         transceiver's `lzReceive` as Base's endpoint. The script must read the receiver's real
///         `nextNonce`, and `submitLeaf` must accept its drafted leaves in order, in two packages.
/// @dev Every Safe transaction carries real owner signatures over the SDK's hash. Delivery skips
///      LayerZero's DVNs, executor and the destination endpoint's own checks.
contract SignedReceiverForkTest is LzReleaseFixture {
    uint256 constant KEY_A = 0xA11CE;
    uint256 constant KEY_B = 0xB0B;
    uint256 constant BASE = 8453;
    bytes32 constant PACKET_SENT = keccak256("PacketSent(bytes,bytes,address)");

    uint256 homeFork;
    uint256 baseFork;
    LzStack home;
    LzStack base;
    address guard;
    ILiveSafe safe;
    /// abi.encode(AuthorityGraph): legacy codegen cannot copy its nested arrays to storage.
    bytes graphEncoded;
    address conduit;
    address receiver;

    function setUp() public {
        baseFork = LaunchChains.fork(LaunchChain.Base);
        base = _lzStack(LaunchChain.Base);

        homeFork = LaunchChains.fork(HOME);
        home = _lzStack(HOME);
        guard = home.guard;
        _guardedSafe();
        _activate();

        bytes32 salt = keccak256("signed conduit");
        _execSigned(home.transceiver, abi.encodeCall(TransceiverBase.createTransmitter, (salt)));
        conduit =
            TransceiverExtension(payable(home.transceiver)).predictConduit(address(safe), salt, ChainKey.forEvm(1));
        assertTrue(ISignedTransmitterView(conduit).isSigned(), "a guarded Safe's conduit is signed");
        vm.prank(address(safe));
        ILzTransmitter(conduit).setPeer(_lzEid(LaunchChain.Base), bytes32(uint256(uint160(conduit))));
        vm.deal(conduit, 10 ether);
        receiver = address(
            bytes20(
                TransceiverBase(payable(home.transceiver)).predictReceiver(ChainKey.forEvm(BASE), address(safe), salt)
            )
        );
        assertEq(receiver, conduit, "parity: the receiver sits at the conduit's address");

        _bootstrapBase();
    }

    /* ================================== source Safe ================================== */

    function _guardedSafe() internal {
        SafeDeployment memory d = SafeDeployments.all()[3];
        address[] memory owners = new address[](2);
        (owners[0], owners[1]) = (vm.addr(KEY_A), vm.addr(KEY_B));
        bytes memory setup = abi.encodeCall(
            ILiveSafe.setup, (owners, 2, address(0), "", d.fallbackHandler, address(0), 0, payable(address(0)))
        );
        safe = ILiveSafe(ISafeProxyFactory(d.factory).createProxyWithNonce(d.singleton, setup, 1));

        // Owner-side policy as the guard's own tests configure it: any CALL, and MultiSendCallOnly and
        // SignMessageLib by delegatecall, each allowed by the release AllowPolicy.
        address allow = ProtocolRelease.deploy(ProtocolRelease.artifact(ProtocolRelease.GUARD_OUT, "AllowPolicy"), "");
        IPolicyGuard.Configuration[] memory configs = new IPolicyGuard.Configuration[](3);
        configs[0] = IPolicyGuard.Configuration(address(0), bytes4(0), 0, allow, "");
        configs[1] = IPolicyGuard.Configuration(
            _guardConfig(".multi_send_call_only.address"), IMultiSend.multiSend.selector, 1, allow, ""
        );
        configs[2] = IPolicyGuard.Configuration(
            _guardConfig(".sign_message_lib.address"), bytes4(keccak256("signMessage(bytes)")), 1, allow, ""
        );
        bytes memory batch = bytes.concat(
            _entry(guard, abi.encodeCall(IPolicyGuard.configureImmediately, (configs))),
            _entry(address(safe), abi.encodeCall(ILiveSafe.setGuard, (guard))),
            _entry(address(safe), abi.encodeCall(ILiveSafe.setModuleGuard, (guard)))
        );
        SafeTx memory t =
            _tx(_guardConfig(".multi_send_call_only.address"), abi.encodeCall(IMultiSend.multiSend, (batch)));
        t.operation = 1;
        _exec(t, _sign(t));
    }

    function _entry(address to, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), to, uint256(0), data.length, data);
    }

    /// @dev The first selection: the Safe's own record, staged and executed in one transaction.
    function _activate() internal {
        SafeAuthorityRecord memory record;
        record.safe = address(safe);
        record.threshold = safe.getThreshold();
        address[] memory owners = safe.getOwners();
        record.owners = new SafeOwner[](owners.length);
        for (uint256 i; i < owners.length; ++i) {
            record.owners[i] = SafeOwner(owners[i], OWNER_EOA);
        }
        AuthorityGraph memory graph;
        graph.nodes = new AuthorityNode[](1);
        graph.nodes[0] = AuthorityNode(record, bytes32(0));
        graphEncoded = abi.encode(graph);
        bytes32 authorityHash = AuthorityUpdateEncoding.graphHash(block.chainid, graph);

        SafeTx memory t = _tx(guard, abi.encodeCall(ISourceAuthorityGuard.activate, (authorityHash)));
        bytes memory signatures = _sign(t);
        address[] memory targets = new address[](2);
        bytes[] memory data = new bytes[](2);
        (targets[0], targets[1]) = (guard, address(safe));
        data[0] = abi.encodeCall(
            ISourceAuthorityGuard.stageUpdate,
            (
                address(safe),
                AuthorityGraph(new AuthorityNode[](0)),
                graph,
                new ChildUpdate[](0),
                signatures,
                new NestedSafeApproval[](0)
            )
        );
        data[1] = _execCalldata(t, signatures);
        new Multicall().run(targets, data);
        assertEq(ISourceAuthorityGuard(guard).selection(address(safe)).authorityHash, authorityHash, "activated");
    }

    function _graph() internal view returns (AuthorityGraph memory) {
        return abi.decode(graphEncoded, (AuthorityGraph));
    }

    function _tx(address to, bytes memory data) internal view returns (SafeTx memory t) {
        return SignedDispatch.transaction(to, safe.nonce(), data, 0);
    }

    /// @dev Both owners' ECDSA signatures over the SDK's hash, in the ascending owner order Safe requires.
    function _sign(SafeTx memory t) internal view returns (bytes memory) {
        bytes32 h = SafeTxHash.hash(block.chainid, address(safe), t);
        (uint256 first, uint256 second) = vm.addr(KEY_A) < vm.addr(KEY_B) ? (KEY_A, KEY_B) : (KEY_B, KEY_A);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(first, h);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(second, h);
        return abi.encodePacked(r1, s1, v1, r2, s2, v2);
    }

    function _execCalldata(SafeTx memory t, bytes memory signatures) internal pure returns (bytes memory) {
        return abi.encodeCall(
            ILiveSafe.execTransaction,
            (t.to, t.value, t.data, t.operation, 0, 0, 0, address(0), payable(address(0)), signatures)
        );
    }

    function _exec(SafeTx memory t, bytes memory signatures) internal {
        (bool ok, bytes memory reason) = address(safe).call(_execCalldata(t, signatures));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 0x20), mload(reason))
            }
        }
    }

    /// @notice A signed CALL executed through the guard; returns its evidence.
    function _execSigned(address to, bytes memory data) internal returns (SafeTxEvidence memory e) {
        SafeTx memory t = _tx(to, data);
        e.signedSafeTx.safeTx = t;
        e.signedSafeTx.signatures = _sign(t);
        _exec(t, e.signedSafeTx.signatures);
    }

    /* =================================== bootstrap =================================== */

    function _bootstrapBase() internal {
        bytes memory body = SignedDispatch.bootstrapBodySigned(
            guard, ISourceAuthorityGuard(guard).selection(address(safe)).updateHead, _graph(), abi.encode(new Call[](0))
        );
        vm.recordLogs();
        _execSigned(conduit, SignedDispatch.bootstrapCalldataSigned(Erc7930.encodeEvmChain(BASE), body, new bytes[](0)));
        bytes memory packet = _packet(vm.getRecordedLogs());

        vm.selectFork(baseFork);
        assertEq(receiver.code.length, 0);
        vm.prank(LZ_ENDPOINT);
        ILayerZeroReceiver(base.transceiver)
            .lzReceive(
                Origin(_lzEid(HOME), bytes32(uint256(uint160(home.transceiver))), uint64(bytes8(_slice(packet, 1, 8)))),
                bytes32(_slice(packet, 81, 32)),
                _slice(packet, 113, packet.length - 113),
                address(0),
                ""
            );
        assertGt(receiver.code.length, 0, "the bootstrap created the receiver");
        assertEq(ISignedReceiverView(receiver).authorityGraph(), AuthorityUpdateEncoding.graphHash(1, _graph()));
        assertEq(ISignedReceiver(receiver).nextNonce(), 0);
        vm.selectFork(homeFork);
    }

    /// @dev The one LayerZero packet the endpoint emitted: version, nonce, srcEid, sender, dstEid,
    ///      receiver (81 bytes), guid (32), then the message.
    function _packet(Vm.Log[] memory logs) internal view returns (bytes memory packet) {
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == LZ_ENDPOINT && logs[i].topics[0] == PACKET_SENT) {
                (packet,,) = abi.decode(logs[i].data, (bytes, bytes, address));
                ++n;
            }
        }
        assertEq(n, 1, "one packet");
        assertEq(
            bytes32(_slice(packet, 13, 32)), bytes32(uint256(uint160(home.transceiver))), "sent by the transceiver"
        );
    }

    function _slice(bytes memory b, uint256 start, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i; i < length; ++i) {
            out[i] = b[start + i];
        }
    }

    /* ================================ Merkle packages ================================ */

    /// @dev A call the receiver can make on Base: the live endpoint's own eid.
    function _readEid() internal pure returns (Call[] memory calls) {
        calls = new Call[](1);
        calls[0] = Call(LZ_ENDPOINT, 0, abi.encodeWithSignature("eid()"));
    }

    /// @notice Drafts `count` leaves for Base with a fresh script, registers the root through the
    ///         guarded Safe, and submits every leaf on Base in package order.
    function _package(uint256 count) internal returns (MerklePackage memory pkg) {
        vm.selectFork(baseFork);
        uint256 next = ISignedReceiver(receiver).nextNonce();
        vm.selectFork(homeFork);

        ConduitScript script = new ConduitScript();
        vm.makePersistent(address(script));
        script.useHome(home.registry, conduit);
        script.setDestinationFork(BASE, baseFork);
        for (uint256 i; i < count; ++i) {
            (uint256 nonce,) = script.addLeaf(BASE, 0, type(uint40).max, _readEid(), new bytes[](0));
            assertEq(nonce, next + i, "the script drafts from the receiver's nextNonce");
        }
        pkg = script.merklePackage();
        assertEq(pkg.receiverNonces.length, 1);
        assertEq(pkg.receiverNonces[0].destination, Erc7930.encodeEvm(BASE, receiver));
        assertEq(pkg.receiverNonces[0].nextNonce, next, "observed on the destination fork");

        vm.selectFork(homeFork);
        bytes[] memory leaves = new bytes[](count);
        for (uint256 i; i < count; ++i) {
            leaves[i] = SignedDispatch.encodeLeaf(pkg.leaves[i].leaf);
        }
        assertEq(ICrossecuteGuard(guard).publishLeaves(leaves), pkg.root, "the guard's tree is the package's");
        SafeTxEvidence memory e = _execSigned(conduit, SignedDispatch.registerRootCalldata(pkg.root));

        vm.selectFork(baseFork);
        // The receiver enforces the order the package follows.
        vm.expectRevert(abi.encodeWithSelector(ISignedReceiver.NonceNotNext.selector, next + count - 1, next));
        ISignedReceiver(receiver).submitLeaf(e, pkg.leaves[count - 1].leaf, pkg.leaves[count - 1].proof);
        for (uint256 i; i < count; ++i) {
            ISignedReceiver(receiver).submitLeaf(e, pkg.leaves[i].leaf, pkg.leaves[i].proof);
            assertEq(ISignedReceiver(receiver).nextNonce(), next + i + 1);
        }
        vm.selectFork(homeFork);
    }

    function test_draftedLeavesAreAcceptedInOrderFromTheRealNextNonce() public {
        _package(3);
        _package(2);
        vm.selectFork(baseFork);
        assertEq(ISignedReceiver(receiver).nextNonce(), 5);
    }
}

interface ISignedTransmitterView {
    function isSigned() external view returns (bool);
}

interface ISignedReceiverView {
    function authorityGraph() external view returns (bytes32);
}
