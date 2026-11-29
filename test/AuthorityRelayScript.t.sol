// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthorityRelayScript, IAuthorityRelayMulticall} from "../contracts/AuthorityRelayScript.sol";
import {PlanJson} from "../contracts/PlanJson.sol";
import {ProposalJson} from "../contracts/ProposalJson.sol";
import {ProposalScript} from "../contracts/ProposalScript.sol";
import {SafeTx} from "../contracts/Types.sol";
import {SafeTxHash} from "../contracts/SafeTxHash.sol";
import {SignedDispatch} from "../contracts/SignedDispatch.sol";
import {ConduitChecks} from "../contracts/ConduitChecks.sol";
import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {AuthorityGraph, AuthorityNode} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {AuthorityUpdateEncoding} from "@crossecute/protocol/messaging/authority/AuthorityUpdateEncoding.sol";
import {ChildUpdate} from "@crossecute/protocol/messaging/authority/ChildUpdate.sol";
import {SafeAuthorityRecord, SafeOwner} from "@crossecute/protocol/messaging/signed/types/SafeAuthorityTypes.sol";
import {SafeTxEvidence} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {ISourceAuthorityGuard} from "@crossecute/protocol/safe-guard/authority/ISourceAuthorityGuard.sol";
import {AuthorityUpdate} from "@crossecute/protocol/safe-guard/authority/AuthorityUpdateTypes.sol";
import {MockTransceiver} from "./MockConduit.sol";
import {MockReceiverAuthority, MockRelayTransmitter} from "./MockSigned.sol";
import {ProposalFixture} from "./ProposalFixture.sol";

/// @dev Writes vectors/authority-relay-{single,batch}.json, which ts/test/authority.test.ts replays against the
///      SDK builders, and vectors/scaffold-authority-relay{,-batch}.json from full runs, which
///      ts/test/scaffold.test.ts replays against the scaffold. Destinations run in this EVM under their chain id.
contract AuthorityRelayScriptTest is ProposalFixture, AuthorityRelayScript {
    function _inputPath() internal view override(ProposalFixture, ProposalScript) returns (string memory) {
        return ProposalFixture._inputPath();
    }

    address constant MULTICALL = address(0x9999);
    address constant T0 = address(0x5678);
    address constant T1 = address(0x5679);
    address constant RECEIVER_1 = 0x7777777777777777777777777777777777777777;
    bytes32 constant HEAD = keccak256("head");
    bytes32 constant AUTHORITY = keccak256("authority");

    function _enterDestination(Relay memory relay) internal override returns (uint256 sourceFork) {
        sourceFork = block.chainid;
        vm.chainId(relay.destinationChainId);
    }

    function _leaveDestination(uint256 sourceFork) internal override {
        vm.chainId(sourceFork);
    }

    function _vectorHeader() internal pure returns (ProposalJson.Header memory) {
        return ProposalJson.Header(10, address(0x1234), 12, address(0));
    }

    function _relay(address transmitter, address receiver) internal pure returns (Relay memory relay) {
        relay.transmitter = transmitter;
        relay.destinationChainId = DEST;
        relay.destinationBlock = 27_000_000;
        relay.destinationRpcEnv = "BASE_RPC_URL";
        relay.receiver = receiver;
        relay.previousHead = HEAD;
        relay.previousAuthorityHash = AUTHORITY;
        relay.recipient = hex"0102";
        relay.submission = hex"aabb";
        relay.attributes = new bytes[](1);
        relay.attributes[0] = hex"1234";
    }

    /// @dev A relay conduit owned by SAFE, which REGISTRY's transceiver places under a salt of its own.
    function _quoter(address at, address payer, uint256 fee) internal {
        bytes32 salt = keccak256(abi.encode(at));
        vm.etch(at, address(new MockRelayTransmitter(payer, fee, TRANSCEIVER, SAFE, salt)).code);
        if (TRANSCEIVER.code.length != 0) MockTransceiver(TRANSCEIVER).setPredictedTransmitter(salt, at);
    }

    function _newGraph() internal pure returns (AuthorityGraph memory g) {
        SafeOwner[] memory owners = new SafeOwner[](1);
        owners[0] = SafeOwner(address(0xA11CE), 0);
        g.nodes = new AuthorityNode[](1);
        g.nodes[0] = AuthorityNode(SafeAuthorityRecord(SAFE, 1, owners), bytes32(0));
    }

    /// @dev A published-shape submission whose signed transaction is `data` sent to `to` with `operation`.
    function _submissionOf(address to, uint8 operation, bytes memory data) internal pure returns (bytes memory) {
        SafeTxEvidence memory e;
        e.signedSafeTx.safeTx = SignedDispatch.transaction(to, 3, data, 0);
        e.signedSafeTx.safeTx.operation = operation;
        e.signedSafeTx.signatures = hex"0102";
        return abi.encode(e, _newGraph(), new ChildUpdate[](0));
    }

    /// @dev `selectAuthority` from `previous` to the hash of `_newGraph()` on HOME.
    function _submission(bytes32 previous) internal pure returns (bytes memory) {
        AuthorityUpdate memory update = AuthorityUpdate(previous, AuthorityUpdateEncoding.graphHash(HOME, _newGraph()));
        return _submissionOf(GUARD, 0, abi.encodeCall(ISourceAuthorityGuard.selectAuthority, (update)));
    }

    function _receiver(address at, bytes32 head, bytes32 authority) internal {
        deployCodeTo("MockSigned.sol:MockReceiverAuthority", at);
        MockReceiverAuthority(at).select(head, authority);
    }

    function _batch() internal pure returns (Relay[] memory relays) {
        relays = new Relay[](2);
        relays[0] = _relay(T0, RECEIVER);
        relays[1] = _relay(T1, RECEIVER_1);
    }

    /// @dev Gives each relay the successor of HEAD, as a full run requires.
    function _relays(address multicall, Relay[] memory relays) internal pure returns (AuthorityRelays memory r) {
        for (uint256 i; i < relays.length; ++i) {
            relays[i].submission = _submission(HEAD);
        }
        r.header = _header();
        r.multicall = multicall;
        r.relays = relays;
    }

    function _single() internal pure returns (AuthorityRelays memory) {
        Relay[] memory relays = new Relay[](1);
        relays[0] = _relay(T0, RECEIVER);
        return _relays(address(0), relays);
    }

    function _run(string memory name, AuthorityRelays memory r) internal returns (bytes32) {
        _useInput(name, string.concat(_authorityRelaysJson(r), "\n"));
        return this.run();
    }

    function _fullSetUp(address payer) internal {
        _safe("1.4.1");
        _quoter(T0, payer, 17);
        _quoter(T1, payer, 23);
        _receiver(RECEIVER, HEAD, AUTHORITY);
        _receiver(RECEIVER_1, HEAD, AUTHORITY);
    }

    function _relayData(Relay memory relay) internal pure returns (bytes memory) {
        return abi.encodeCall(ISignedTransmitter.relayAuthority, (relay.recipient, relay.submission, relay.attributes));
    }

    function testWritesAttestableSafeRelay() public {
        _quoter(T0, address(0x1234), 17);
        Relay memory relay = _relay(T0, RECEIVER);
        SafeTx memory proposal = _authorityRelayTx(_vectorHeader(), relay, address(0x1234));

        assertEq(proposal.to, relay.transmitter);
        assertEq(proposal.nonce, 12);
        assertEq(proposal.operation, 0);
        assertEq(proposal.value, 17);
        assertEq(proposal.data, _relayData(relay));
        vm.writeFile("out/test-authority-relay-safe-tx.json", PlanJson.safeTxTypedData(10, address(0x1234), proposal));
        bytes32 single = SafeTxHash.hash(10, address(0x1234), proposal);
        vm.writeFile("out/test-authority-relay-safe-tx-hash.txt", vm.toString(single));
        _writeVector(single);
    }

    function testBatchQuotesAsMulticallAndSumsValue() public {
        _quoter(T0, MULTICALL, 17);
        _quoter(T1, MULTICALL, 23);
        Relay[] memory relays = _batch();
        SafeTx memory proposal = _authorityRelayBatchTx(_vectorHeader(), relays, MULTICALL);

        IAuthorityRelayMulticall.Call3Value[] memory calls = new IAuthorityRelayMulticall.Call3Value[](2);
        for (uint256 i; i < 2; ++i) {
            calls[i] = IAuthorityRelayMulticall.Call3Value(
                relays[i].transmitter, false, i == 0 ? 17 : 23, _relayData(relays[i])
            );
        }
        assertEq(proposal.to, MULTICALL);
        assertEq(proposal.operation, 0);
        assertEq(proposal.value, 40);
        assertEq(proposal.nonce, 12);
        assertEq(proposal.data, abi.encodeCall(IAuthorityRelayMulticall.aggregate3Value, (calls)));
        bytes32 hash = SafeTxHash.hash(10, address(0x1234), proposal);
        vm.writeFile(
            "out/test-authority-relay-batch-safe-tx.json", PlanJson.safeTxTypedData(10, address(0x1234), proposal)
        );
        vm.writeFile("out/test-authority-relay-batch-safe-tx-hash.txt", vm.toString(hash));
        _writeBatchVector(hash);
    }

    function testRunDerivesTheSingleRelayAndWritesItsVector() public {
        _fullSetUp(SAFE);
        AuthorityRelays memory r = _single();
        bytes32 hash = _run("authority-relay", r);
        _expectWritten("authority-relay", SignedDispatch.transaction(T0, NONCE, _relayData(r.relays[0]), 17), hash);
        _writeScaffoldVector("authority-relay", r, hash);
    }

    function testRunDerivesTheBatchAndWritesItsVector() public {
        _fullSetUp(MULTICALL);
        AuthorityRelays memory r = _relays(MULTICALL, _batch());
        bytes32 hash = _run("authority-relay-batch", r);
        IAuthorityRelayMulticall.Call3Value[] memory calls = new IAuthorityRelayMulticall.Call3Value[](2);
        calls[0] = IAuthorityRelayMulticall.Call3Value(T0, false, 17, _relayData(r.relays[0]));
        calls[1] = IAuthorityRelayMulticall.Call3Value(T1, false, 23, _relayData(r.relays[1]));
        _expectWritten(
            "authority-relay-batch",
            SignedDispatch.transaction(
                MULTICALL, NONCE, abi.encodeCall(IAuthorityRelayMulticall.aggregate3Value, (calls)), 40
            ),
            hash
        );
        _writeScaffoldVector("authority-relay-batch", r, hash);
    }

    function testRunRefusesAReceiverThatMovedOrIsOnAnotherChain() public {
        _fullSetUp(MULTICALL);
        MockReceiverAuthority(RECEIVER_1).select(keccak256("newer"), AUTHORITY);
        vm.expectRevert(abi.encodeWithSelector(ReceiverSelectionChanged.selector, 1));
        _run("authority-relay-batch-testRunRefusesAReceiverThatMovedOrIsOnAnotherChain", _relays(MULTICALL, _batch()));

        _fullSetUp(SAFE);
        AuthorityRelays memory r = _single();
        r.relays[0].previousAuthorityHash = keccak256("other");
        vm.expectRevert(abi.encodeWithSelector(ReceiverSelectionChanged.selector, 0));
        _run("authority-relay-testRunRefusesAReceiverThatMovedOrIsOnAnotherChain", r);
    }

    function testRunRefusesABadBatchShape() public {
        _fullSetUp(MULTICALL);
        vm.expectRevert(InvalidRelayBatch.selector);
        _run("authority-relay-batch-testRunRefusesABadBatchShape", _relays(MULTICALL, new Relay[](0)));

        vm.expectRevert(InvalidRelayBatch.selector);
        _run("authority-relay-testRunRefusesABadBatchShape", _relays(address(0), _batch()));

        Relay[] memory relays = _batch();
        relays[1].receiver = RECEIVER;
        vm.expectRevert(abi.encodeWithSelector(DuplicateRelayReceiver.selector, 1));
        _run("authority-relay-batch-testRunRefusesABadBatchShape", _relays(MULTICALL, relays));
    }

    function testRunRefusesATransmitterTheRegistryDoesNotPlace() public {
        _fullSetUp(SAFE);
        MockTransceiver(TRANSCEIVER).setPredictedTransmitter(keccak256(abi.encode(T0)), address(0xD00D));
        vm.expectRevert(
            abi.encodeWithSelector(ConduitChecks.TransmitterNotFromTransceiver.selector, T0, address(0xD00D))
        );
        _run("authority-relay-testRunRefusesATransmitterTheRegistryDoesNotPlace", _single());
    }

    function testRunRefusesASubmissionThatIsNotTheNextUpdate() public {
        _fullSetUp(SAFE);
        AuthorityRelays memory r = _single();
        r.relays[0].submission = _submission(keccak256("older"));
        vm.expectRevert(abi.encodeWithSelector(NotAuthoritySuccessor.selector, 0));
        _useInput(
            "authority-relay-testRunRefusesASubmissionThatIsNotTheNextUpdate",
            string.concat(_authorityRelaysJson(r), "\n")
        );
        this.run();

        // The update names HEAD but commits to another graph than the one submitted.
        AuthorityUpdate memory update = AuthorityUpdate(HEAD, keccak256("other graph"));
        r.relays[0].submission =
            _submissionOf(GUARD, 0, abi.encodeCall(ISourceAuthorityGuard.selectAuthority, (update)));
        vm.expectRevert(abi.encodeWithSelector(NotAuthoritySuccessor.selector, 0));
        _useInput(
            "authority-relay-testRunRefusesASubmissionThatIsNotTheNextUpdate",
            string.concat(_authorityRelaysJson(r), "\n")
        );
        this.run();

        // A transaction to another contract than the guard carries no authority update.
        r.relays[0].submission = _submissionOf(address(0xBAD), 0, hex"");
        vm.expectRevert(abi.encodeWithSelector(NotAuthoritySuccessor.selector, 0));
        _useInput(
            "authority-relay-testRunRefusesASubmissionThatIsNotTheNextUpdate",
            string.concat(_authorityRelaysJson(r), "\n")
        );
        this.run();
    }

    function testAcceptsAnOwnershipChangeSuccessor() public {
        _fullSetUp(SAFE);
        Call[] memory mutations = new Call[](1);
        mutations[0] = Call(SAFE, 0, abi.encodeWithSignature("changeThreshold(uint256)", 1));
        AuthorityUpdate memory update = AuthorityUpdate(HEAD, AuthorityUpdateEncoding.graphHash(HOME, _newGraph()));
        Relay memory relay = _relay(T0, RECEIVER);
        relay.submission = _submissionOf(
            address(0xA83c336B20401Af773B6219BA5027174338D1836),
            1,
            AuthorityUpdateEncoding.ownershipBatchData(GUARD, SAFE, update, mutations)
        );
        this.requireSuccessor(relay);
        relay.previousHead = keccak256("older");
        vm.expectRevert(abi.encodeWithSelector(NotAuthoritySuccessor.selector, 0));
        this.requireSuccessor(relay);
    }

    function requireSuccessor(Relay memory relay) external view {
        _requireSuccessor(relay, 0);
    }

    function testRejectsWrongSourceChainBeforeForking() public {
        AuthorityRelays memory r = _single();
        r.header.chainId = 1;
        vm.expectRevert(abi.encodeWithSelector(WrongRelayChain.selector, 1, block.chainid));
        this.relaysTx(r);
    }

    function testRunRefusesAZeroMulticallSpelledOut() public {
        _fullSetUp(SAFE);
        string memory input = _authorityRelaysJson(_single());
        input = vm.replace(input, '"nonce":"9"', '"nonce":"9","multicall":"0x0000000000000000000000000000000000000000"');
        _useInput("authority-relay-testRunRefusesAZeroMulticallSpelledOut", string.concat(input, "\n"));
        vm.expectRevert(
            abi.encodeWithSelector(
                ProposalJson.NonCanonicalInput.selector,
                "out/scaffold-authority-relay-testRunRefusesAZeroMulticallSpelledOut.json"
            )
        );
        this.run();
    }

    function relaysTx(AuthorityRelays memory r) external returns (SafeTx memory) {
        return _authorityRelaysTx(r);
    }

    function _writeScaffoldVector(string memory name, AuthorityRelays memory r, bytes32 hash) internal {
        string memory quoter = vm.toString(r.multicall == address(0) ? SAFE : r.multicall);
        _writeVector(
            name,
            _authorityRelaysJson(r),
            string.concat(_commonReads("1.4.1"), ',"quoteAccount":"', quoter, '","fees":["17","23"]'),
            hash
        );
    }

    function _writeVector(bytes32 single) internal {
        string memory obj = "single";
        vm.serializeUint(obj, "chainId", 10);
        vm.serializeAddress(obj, "safe", address(0x1234));
        vm.serializeUint(obj, "nonce", 12);
        vm.serializeAddress(obj, "transmitter", T0);
        vm.serializeBytes(obj, "recipient", hex"0102");
        vm.serializeBytes(obj, "submission", hex"aabb");
        vm.serializeBytes(obj, "attribute", hex"1234");
        vm.serializeUint(obj, "fee", 17);
        vm.writeFile("vectors/authority-relay-single.json", vm.serializeBytes32(obj, "safeTxHash", single));
    }

    function _writeBatchVector(bytes32 batch) internal {
        string memory obj = "batch";
        address[] memory transmitters = new address[](2);
        transmitters[0] = T0;
        transmitters[1] = T1;
        uint256[] memory fees = new uint256[](2);
        fees[0] = 17;
        fees[1] = 23;
        vm.serializeUint(obj, "chainId", 10);
        vm.serializeAddress(obj, "safe", address(0x1234));
        vm.serializeUint(obj, "nonce", 12);
        vm.serializeAddress(obj, "multicall", MULTICALL);
        vm.serializeAddress(obj, "transmitters", transmitters);
        vm.serializeUint(obj, "fees", fees);
        vm.serializeBytes(obj, "recipient", hex"0102");
        vm.serializeBytes(obj, "submission", hex"aabb");
        vm.serializeBytes(obj, "attribute", hex"1234");
        vm.writeFile("vectors/authority-relay-batch.json", vm.serializeBytes32(obj, "safeTxHash", batch));
    }
}
