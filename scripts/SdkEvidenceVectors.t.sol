// SPDX-License-Identifier: MIT
pragma solidity =0.8.30;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {Safe} from "safe-smart-account/Safe.sol";
import {Enum} from "safe-smart-account/libraries/Enum.sol";
import {ICrossecuteGuard} from "../src/ICrossecuteGuard.sol";
import {SafeHashes} from "../src/SafeHashes.sol";
import {AuthorityUpdate} from "../src/authority/AuthorityUpdateTypes.sol";
import {ISourceAuthorityGuard} from "../src/authority/ISourceAuthorityGuard.sol";
import {AuthorityGraph, AuthorityNode} from "crossecute/messaging/authority/AuthorityGraph.sol";
import {AuthorityUpdateEncoding} from "crossecute/messaging/authority/AuthorityUpdateEncoding.sol";
import {ChildUpdate} from "crossecute/messaging/authority/ChildUpdate.sol";
import {Call} from "crossecute/messaging/Call.sol";
import {SignedReceiver} from "crossecute/messaging/inbound/SignedReceiver.sol";
import {ISignedTransmitter} from "crossecute/messaging/outbound/ISignedTransmitter.sol";
import {OrderedMerkle} from "crossecute/messaging/OrderedMerkle.sol";
import {NestedApprovalCollector} from "crossecute/messaging/signed/NestedApprovalCollector.sol";
import {SafeSignaturesUtils} from "crossecute/messaging/signed/SafeSignaturesUtils.sol";
import {
    SafeTxEvidence,
    ExecutionLeaf,
    NestedSafeApproval
} from "crossecute/messaging/signed/types/SignedDispatchTypes.sol";
import {Batch} from "./Batch.sol";
import {Sink, TestTransmitter} from "./TestTransmitter.sol";
import {SignedDispatchIntegrationTest} from "./SignedDispatchIntegration.t.sol";

/// @notice Writes the SDK's `vectors/evidence.json`: the guard logs and contract reads of one signed-mode
///         history, and the delivery calldata real contracts accepted for the evidence recovered from it.
///         `scripts/evidence-vectors.py` runs it inside a protocol checkout.
/// @dev One line per record: `log <block> <index> <topics> <data>`, `call <to> <data> <ok> <result>` or
///      `value <name> <hex>`. Only guard logs are recorded.
contract SdkEvidenceVectors is SignedDispatchIntegrationTest {
    uint256 private _logIndex;
    bytes32[2] private _successorHeads;

    function test_sdkEvidenceVectors() public {
        // `a` approves by cached `signMessage`; `b` signs inline.
        Safe a = _guardedChild();
        Safe b = _guardedChild();
        safe = _parent(a, b);
        cached[address(a)] = true;
        vm.recordLogs();
        _create();
        bytes32 activationHead = guard.selection(address(safe)).updateHead;
        _value("activationGraph", selectedGraphs[address(safe)]);
        _flush();

        Safe lone = _activateWithReplacedStage();
        _flush();

        _updateAuthority(a, activationHead);
        _bootstrap(BASE);
        _flush();

        ExecutionLeaf memory first = _leaf(BASE, 0);
        ExecutionLeaf memory second = _leaf(BASE, 1);
        bytes[] memory leaves = new bytes[](3);
        leaves[0] = _encode(first);
        leaves[1] = hex"deadbeef";
        leaves[2] = _encode(second);
        // Two publications in one transaction, then a third in a later block.
        Batch.Call[] memory publications = new Batch.Call[](2);
        publications[0] = Batch.Call(address(guard), abi.encodeCall(ICrossecuteGuard.publishLeaves, (leaves)), false);
        publications[1] = publications[0];
        bytes32 root = abi.decode(batch.run(publications)[0], (bytes32));
        _flush();
        guard.publishLeaves(leaves);
        _flush();

        SafeTxEvidence memory registration =
            _evidence(address(st), abi.encodeCall(ISignedTransmitter.registerRoot, (root)), safe.nonce());
        _execute(registration);
        _flush();

        // A newer record for the same Safe and root, signed for another target.
        TestTransmitter other = new TestTransmitter(address(safe), new Sink());
        _execute(_evidence(address(other), abi.encodeCall(ISignedTransmitter.registerRoot, (root)), safe.nonce()));
        _flush();

        _recordDelivery(a, root, leaves, first, second);
        bytes32 approvedRoot = _registerWithApprovedHash(a, b);
        _flush();

        _read(address(guard), abi.encodeCall(guard.selection, (address(b))));
        _recordReads(a, lone, activationHead, root, approvedRoot);
    }

    /// @dev Two stages precede the activation in one transaction. The guard keeps the later one.
    function _activateWithReplacedStage() private returns (Safe lone) {
        lone = _guardedChild();
        bytes memory install = abi.encodeCall(lone.setModuleGuard, (address(guard)));
        bytes32 digest = _txHash(lone, address(lone), 0, install, Enum.Operation.Call);
        assertTrue(_execWith(lone, address(lone), 0, install, Enum.Operation.Call, _graphSign(lone, digest)));
        AuthorityGraph memory graph = _liveGraph(lone);
        (SafeTxEvidence memory e, Batch.Call[] memory calls) = _authorityCalls(
            lone,
            address(guard),
            abi.encodeCall(ISourceAuthorityGuard.activate, (AuthorityUpdateEncoding.graphHash(SOURCE, graph))),
            Enum.Operation.Call,
            graph,
            new ChildUpdate[](0)
        );
        AuthorityGraph memory replaced = _liveGraph(lone);
        replaced.nodes[0].record.threshold = 1;
        Batch.Call[] memory staged = new Batch.Call[](3);
        staged[0] = Batch.Call(
            address(guard),
            abi.encodeCall(
                guard.stageUpdate,
                (
                    address(lone),
                    AuthorityGraph(new AuthorityNode[](0)),
                    replaced,
                    new ChildUpdate[](0),
                    e.signedSafeTx.signatures,
                    e.nestedApprovals
                )
            ),
            false
        );
        (staged[1], staged[2]) = (calls[0], calls[1]);
        batch.run(staged);
        _value("loneGraph", abi.encode(graph));
    }

    /// @dev `child` lowers its threshold, the parent adopts it, then selects the same graph again.
    function _updateAuthority(Safe child, bytes32 activationHead) private {
        AuthorityGraph memory childGraph = _liveGraph(child);
        childGraph.nodes[0].record.threshold = 1;
        Call[] memory mutations = new Call[](1);
        mutations[0] = Call(address(child), 0, abi.encodeCall(child.changeThreshold, (1)));
        SafeTxEvidence memory change = _authorityTransaction(
            child,
            address(multiSend),
            AuthorityUpdateEncoding.ownershipBatchData(
                address(guard),
                address(child),
                AuthorityUpdate(
                    guard.selection(address(child)).updateHead, AuthorityUpdateEncoding.graphHash(SOURCE, childGraph)
                ),
                mutations
            ),
            Enum.Operation.DelegateCall,
            childGraph
        );
        AuthorityGraph memory next = abi.decode(selectedGraphs[address(safe)], (AuthorityGraph));
        for (uint256 i = 1; i < next.nodes.length; ++i) {
            if (next.nodes[i].record.safe != address(child)) continue;
            next.nodes[i] = AuthorityNode(childGraph.nodes[0].record, guard.selection(address(child)).updateHead);
        }
        ChildUpdate[] memory children = new ChildUpdate[](1);
        children[0] = ChildUpdate(
            address(child), change, childGraph.nodes[0].record, AuthorityUpdateEncoding.entries(childGraph)
        );
        _value("successor0", _select(next, children));
        _successorHeads[0] = guard.selection(address(safe)).updateHead;
        _value("successor0Head", abi.encode(_successorHeads[0]));
        _value("successor1", _select(next, new ChildUpdate[](0)));
        _successorHeads[1] = guard.selection(address(safe)).updateHead;
        _value("successor1Head", abi.encode(_successorHeads[1]));
        _value("activationHead", abi.encode(activationHead));
    }

    function _select(AuthorityGraph memory next, ChildUpdate[] memory children) private returns (bytes memory) {
        SafeTxEvidence memory e = _authorityTransaction(
            safe,
            address(guard),
            abi.encodeCall(
                guard.selectAuthority,
                (AuthorityUpdate(
                        guard.selection(address(safe)).updateHead, AuthorityUpdateEncoding.graphHash(SOURCE, next)
                    ))
            ),
            Enum.Operation.Call,
            next,
            children
        );
        return abi.encode(e, next, children);
    }

    /// @dev Rebuilds the evidence from the guard alone, as the SDK does, and delivers one leaf directly
    ///      and the other through the source relay.
    function _recordDelivery(
        Safe a,
        bytes32 root,
        bytes[] memory leaves,
        ExecutionLeaf memory first,
        ExecutionLeaf memory second
    ) private {
        bytes32[] memory hashes = new bytes32[](leaves.length);
        for (uint256 i = 0; i < leaves.length; ++i) {
            hashes[i] = OrderedMerkle.leafHash(leaves[i]);
        }
        SafeTxEvidence memory e;
        e.signedSafeTx.safeTx.to = address(st);
        e.signedSafeTx.safeTx.data = abi.encodeCall(ISignedTransmitter.registerRoot, (root));
        // The wrong-target record consumed one nonce after the registration.
        e.signedSafeTx.safeTx.nonce = safe.nonce() - 2;
        bytes32 digest = SafeHashes.transactionHash(e.signedSafeTx.safeTx, address(safe), SOURCE);
        e.signedSafeTx.signatures = _graphSign(safe, digest);
        e.nestedApprovals = NestedApprovalCollector.collect(address(safe), digest, e.signedSafeTx.signatures);
        assertEq(e.nestedApprovals.length, 1);
        _readApproval(a, digest);

        bytes32[] memory proof = OrderedMerkle.proof(hashes, 0);
        _value("submitCalldata", abi.encodeCall(SignedReceiver.submitLeaf, (e, first, proof)));
        SignedReceiver receiver = _receiver(BASE);
        vm.chainId(BASE);
        receiver.submitLeaf(e, first, proof);
        vm.chainId(SOURCE);

        proof = OrderedMerkle.proof(hashes, 2);
        _value("relayCalldata", abi.encodeCall(ISignedTransmitter.relayLeaf, (e, second, proof)));
        // forge-lint: disable-next-line(arbitrary-send-eth) the fixture-created transmitter and exact quoted fee
        st.relayLeaf{value: st.quoteLeaf(e, second, proof)}(e, second, proof);
        _deliverMessage(BASE, mailbox.sentLength() - 1);
        assertEq(effect.hits(), 2);
        _value("receiverGraph", abi.encode(receiver.graph(receiver.selection().authorityHash)));
        _value("firstLeafHash", abi.encode(hashes[0]));
        _value("junkLeafHash", abi.encode(hashes[1]));
        _value("secondLeafHash", abi.encode(hashes[2]));
    }

    /// @dev The source accepts `b`'s `approveHash` as a `v = 1` entry, and the receiver refuses it.
    function _registerWithApprovedHash(Safe a, Safe b) private returns (bytes32 root) {
        ExecutionLeaf memory leaf = _leaf(BASE, 2);
        bytes[] memory leaves = new bytes[](1);
        leaves[0] = _encode(leaf);
        root = guard.publishLeaves(leaves);
        SafeTxEvidence memory e =
            _evidence(address(st), abi.encodeCall(ISignedTransmitter.registerRoot, (root)), safe.nonce());
        _prepare(e);
        bytes32 digest = SafeHashes.transactionHash(e.signedSafeTx.safeTx, address(safe), SOURCE);
        bytes memory approve = abi.encodeCall(safe.approveHash, (digest));
        bytes32 approveDigest = _txHash(b, address(safe), 0, approve, Enum.Operation.Call);
        assertTrue(_execWith(b, address(safe), 0, approve, Enum.Operation.Call, _graphSign(b, approveDigest)));

        bytes memory cachedEntry = abi.encodePacked(uint256(uint160(address(a))), uint256(130), uint8(0));
        bytes memory approvedEntry = abi.encodePacked(uint256(uint160(address(b))), uint256(0), uint8(1));
        e.signedSafeTx.signatures = address(a) < address(b)
            ? abi.encodePacked(cachedEntry, approvedEntry, uint256(0))
            : abi.encodePacked(approvedEntry, cachedEntry, uint256(0));
        assertTrue(
            _execWith(safe, address(st), 0, e.signedSafeTx.safeTx.data, Enum.Operation.Call, e.signedSafeTx.signatures)
        );
        assertTrue(st.isRootRegistered(root));
        _readApproval(a, digest);
        _value("approvedRoot", abi.encode(root));
        _value("approvedLeafHash", abi.encode(OrderedMerkle.leafHash(leaves[0])));

        // Supply `a`'s approval, so the `v = 1` entry is the only reason to refuse.
        bytes32 messageHash = SafeSignaturesUtils.nestedHash(digest, address(a), SOURCE);
        e.nestedApprovals = new NestedSafeApproval[](1);
        e.nestedApprovals[0] = NestedSafeApproval(address(a), messageHash, guard.getApproval(address(a), messageHash));
        SignedReceiver receiver = _receiver(BASE);
        vm.chainId(BASE);
        vm.expectRevert(abi.encodeWithSelector(SafeSignaturesUtils.ApprovedHashUnsupported.selector, address(safe)));
        receiver.submitLeaf(e, leaf, new bytes32[](0));
        vm.chainId(SOURCE);
    }

    function _recordReads(Safe a, Safe lone, bytes32 activationHead, bytes32 root, bytes32 approvedRoot) private {
        _address("guard", address(guard));
        _address("safe", address(safe));
        _address("child", address(a));
        _address("lone", address(lone));
        _address("transmitter", address(st));
        _value("root", abi.encode(root));
        _read(address(st), abi.encodeCall(st.owner, ()));
        _read(address(st), abi.encodeCall(st.isRootRegistered, (root)));
        _read(address(st), abi.encodeCall(st.isRootRegistered, (approvedRoot)));
        _read(address(guard), abi.encodeCall(guard.isPublished, (root)));
        _read(address(guard), abi.encodeCall(guard.isPublished, (approvedRoot)));
        _read(address(guard), abi.encodeCall(guard.selection, (address(safe))));
        _read(address(guard), abi.encodeCall(guard.selection, (address(lone))));
        _read(address(guard), abi.encodeCall(guard.selection, (address(a))));
        _read(
            address(guard),
            abi.encodeCall(guard.publishedAuthority, (address(a), guard.selection(address(a)).updateHead))
        );
        _read(address(guard), abi.encodeCall(guard.publishedAuthority, (address(safe), activationHead)));
        _read(
            address(guard),
            abi.encodeCall(guard.publishedAuthority, (address(lone), guard.selection(address(lone)).updateHead))
        );
        _read(address(guard), abi.encodeCall(guard.publishedAuthority, (address(safe), _successorHeads[0])));
        _read(address(guard), abi.encodeCall(guard.publishedAuthority, (address(safe), _successorHeads[1])));
        _read(address(guard), abi.encodeCall(guard.getApproval, (address(a), bytes32(uint256(1)))));
    }

    function _readApproval(Safe child, bytes32 parentDigest) private view {
        bytes32 messageHash = SafeSignaturesUtils.nestedHash(parentDigest, address(child), SOURCE);
        _read(address(guard), abi.encodeCall(guard.getApproval, (address(child), messageHash)));
    }

    function _encode(ExecutionLeaf memory leaf) private pure returns (bytes memory) {
        return abi.encode(leaf.destination, leaf.nonce, leaf.validAfter, leaf.deadline, leaf.calls, leaf.attributes);
    }

    /// @dev Records the guard's logs since the last flush as one block, with the approval each
    ///      `NestedSafeApprovalCached` among them announces, then moves to the next.
    function _flush() private {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter != address(guard)) continue;
            if (logs[i].topics[0] == ICrossecuteGuard.NestedSafeApprovalCached.selector) {
                address child = address(uint160(uint256(logs[i].topics[1])));
                _read(address(guard), abi.encodeCall(guard.getApproval, (child, logs[i].topics[2])));
            }
            string memory topics = vm.toString(logs[i].topics[0]);
            for (uint256 j = 1; j < logs[i].topics.length; ++j) {
                topics = string.concat(topics, ",", vm.toString(logs[i].topics[j]));
            }
            console2.log(
                string.concat(
                    "log ",
                    vm.toString(block.number),
                    " ",
                    vm.toString(_logIndex++),
                    " ",
                    topics,
                    " ",
                    vm.toString(logs[i].data)
                )
            );
        }
        _logIndex = 0;
        vm.roll(block.number + 1);
    }

    function _read(address to, bytes memory data) private view {
        (bool ok, bytes memory result) = to.staticcall(data);
        console2.log(
            string.concat("call ", vm.toString(to), " ", vm.toString(data), ok ? " 1 " : " 0 ", vm.toString(result))
        );
    }

    function _value(string memory name, bytes memory value) private pure {
        console2.log(string.concat("value ", name, " ", vm.toString(value)));
    }

    function _address(string memory name, address value) private pure {
        _value(name, abi.encodePacked(value));
    }
}
