// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {ISignedTransmitter} from "@crossecute/protocol/messaging/outbound/ISignedTransmitter.sol";
import {AuthorityUpdateEncoding} from "@crossecute/protocol/messaging/authority/AuthorityUpdateEncoding.sol";
import {AuthorityGraph, AuthorityNode} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {SafeAuthorityRecord, SafeOwner} from "@crossecute/protocol/messaging/signed/types/SafeAuthorityTypes.sol";
import {ProposalJson} from "../contracts/ProposalJson.sol";
import {ProposalScript} from "../contracts/ProposalScript.sol";
import {SafeChecks} from "../contracts/SafeChecks.sol";
import {ConduitChecks} from "../contracts/ConduitChecks.sol";
import {SignedDispatch} from "../contracts/SignedDispatch.sol";
import {SignedSendScript} from "../contracts/SignedSendScript.sol";
import {RegisterRootScript} from "../contracts/RegisterRootScript.sol";
import {SignedBootstrapScript} from "../contracts/SignedBootstrapScript.sol";
import {MerklePackages} from "../contracts/MerklePackage.sol";
import {MockRegistry, MockSafe, MockTransceiver} from "./MockConduit.sol";
import {MockAuthorityGuard, MockSignedTransmitter} from "./MockSigned.sol";
import {MerkleFixtures} from "./MerkleFixtures.sol";
import {ProposalFixture} from "./ProposalFixture.sol";

contract ProposalJsonTest is ProposalFixture {
    function outputPath(string memory input) external pure returns (string memory output, string memory directory) {
        return ProposalJson.outputPath(input);
    }

    function test_outputSitsUnderOutNextToTheInput() public view {
        (string memory output, string memory directory) = this.outputPath("proposals/relay-42/input.json");
        assertEq(output, "out/proposals/relay-42/input.safe-tx.json");
        assertEq(directory, "out/proposals/relay-42");
        (output, directory) = this.outputPath("send.v2.json");
        assertEq(output, "out/send.v2.safe-tx.json");
        assertEq(directory, "out");
    }

    function test_rejectsPathsThatLeaveOut() public {
        string[8] memory bad =
            ["../x.json", "/abs.json", "a/../x.json", "a//x.json", "./x.json", "x.toml", ".json", "a b.json"];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(ProposalJson.InvalidInputPath.selector, bad[i]));
            this.outputPath(bad[i]);
        }
    }
}

contract SignedSendScriptTest is ProposalFixture, SignedSendScript {
    function _inputPath() internal view override(ProposalFixture, ProposalScript) returns (string memory) {
        return ProposalFixture._inputPath();
    }

    MockSignedTransmitter transmitter = MockSignedTransmitter(payable(TRANSMITTER));

    function setUp() public {
        _safe("1.5.0");
        _signedConduit();
        transmitter.setReceiver(DEST, RECEIVER);
        vm.deal(TRANSMITTER, BALANCE);
    }

    function _send() internal pure returns (SignedSend memory s) {
        s.header = _header();
        s.transmitter = TRANSMITTER;
        s.destinationChainId = DEST;
        s.calls = new Call[](2);
        s.calls[0] = Call(address(0xC0FFEE), 0, hex"d09de08a");
        s.calls[1] = Call(address(0xBEEF), 1 ether, "");
        s.attributes = new bytes[](1);
        s.attributes[0] = hex"1234";
        s.feeBufferBps = 1000;
    }

    function _run(string memory name, SignedSend memory s) internal returns (bytes32) {
        _useInput(name, string.concat(_signedSendJson(s), "\n"));
        return this.run();
    }

    function test_derivesTheSendAndWritesItsVector() public {
        SignedSend memory s = _send();
        bytes32 hash = _run("signed-send", s);
        bytes memory data = SignedDispatch.sendMessageCalldataSigned(
            Erc7930.encodeEvm(DEST, RECEIVER), Payload.encodeCalls(s.calls), s.attributes
        );
        // 0.01 ether quoted, plus 10%, less the 0.004 ether balance.
        _expectWritten("signed-send", SignedDispatch.transaction(TRANSMITTER, NONCE, data, 0.007 ether), hash);
        _writeVector(
            "signed-send",
            _signedSendJson(s),
            string.concat(
                _commonReads("1.5.0"),
                ',"recipient":"',
                vm.toString(Erc7930.encodeEvm(DEST, RECEIVER)),
                '","threshold":"2","fee":"',
                vm.toString(transmitter.MESSAGE_FEE()),
                '","balance":"',
                vm.toString(BALANCE),
                '"'
            ),
            hash
        );
    }

    function test_noTopUpWhenTheBalanceCovers() public {
        vm.deal(TRANSMITTER, 1 ether);
        SignedSend memory s = _send();
        _run("signed-send-noTopUpWhenTheBalanceCovers", s);
        assertEq(
            vm.parseJsonString(
                vm.readFile("out/out/scaffold-signed-send-noTopUpWhenTheBalanceCovers.safe-tx.json"), ".message.value"
            ),
            "0"
        );
    }

    function test_refusesAnUnbootstrappedDestination() public {
        SignedSend memory s = _send();
        s.destinationChainId = 1;
        vm.expectRevert(MockSignedTransmitter.NotBootstrapped.selector);
        _run("signed-send-refusesAnUnbootstrappedDestination", s);
    }

    function test_refusesAConduitTheSafeDoesNotOwnOrThatIsUnsigned() public {
        SignedSend memory s = _send();
        s.header.safe = address(0xA11CE);
        vm.expectRevert(abi.encodeWithSelector(NotSignedConduit.selector, TRANSMITTER, address(0xA11CE)));
        _run("signed-send-refusesAConduitTheSafeDoesNotOwnOrThatIsUnsigned", s);

        transmitter.setSigned(false);
        vm.expectRevert(abi.encodeWithSelector(NotSignedConduit.selector, TRANSMITTER, SAFE));
        _run("signed-send-refusesAConduitTheSafeDoesNotOwnOrThatIsUnsigned", _send());
    }

    function test_refusesATransmitterTheRegistryDoesNotPlace() public {
        SignedSend memory s = _send();
        s.header.registry = address(new MockRegistry(address(0xD00D), MockTransceiver(TRANSCEIVER).messageProvider()));
        vm.expectRevert(
            abi.encodeWithSelector(ConduitChecks.TransceiverNotRegistered.selector, TRANSCEIVER, address(0xD00D))
        );
        _run("signed-send-refusesATransmitterTheRegistryDoesNotPlace", s);

        MockTransceiver(TRANSCEIVER).setPredictedTransmitter(address(0xD00D));
        vm.expectRevert(
            abi.encodeWithSelector(ConduitChecks.TransmitterNotFromTransceiver.selector, TRANSMITTER, address(0xD00D))
        );
        _run("signed-send-refusesATransmitterTheRegistryDoesNotPlace", _send());
    }

    function test_refusesAnotherChainASpentNonceOrAnOlderSafe() public {
        SignedSend memory s = _send();
        s.header.chainId = 1;
        vm.expectRevert(abi.encodeWithSelector(WrongChain.selector, 1, HOME));
        _run("signed-send-refusesAnotherChainASpentNonceOrAnOlderSafe", s);

        s = _send();
        s.header.nonce = SAFE_NONCE - 1;
        vm.expectRevert(abi.encodeWithSelector(SafeChecks.SafeNonceUsed.selector, SAFE_NONCE - 1, SAFE_NONCE));
        _run("signed-send-refusesAnotherChainASpentNonceOrAnOlderSafe", s);

        MockSafe(payable(SAFE)).configure("1.4.1", SAFE_NONCE, THRESHOLD, GUARD);
        vm.expectRevert(abi.encodeWithSelector(SafeChecks.WrongSafeVersion.selector, "1.5.0", "1.4.1"));
        _run("signed-send-refusesAnotherChainASpentNonceOrAnOlderSafe", _send());
    }

    function test_refusesInputThatIsNotCanonical() public {
        string memory canonical = _signedSendJson(_send());
        string memory path = "out/scaffold-signed-send-refusesInputThatIsNotCanonical.json";
        string[4] memory variants = [
            canonical, // no trailing newline
            string.concat(vm.replace(canonical, '"nonce":"9"', '"nonce":9'), "\n"),
            string.concat(vm.replace(canonical, "0xd09de08a", "0xD09DE08A"), "\n"),
            string.concat(vm.replace(canonical, '"feeBufferBps":"1000"}', '"feeBufferBps":"1000","extra":"1"}'), "\n")
        ];
        for (uint256 i; i < variants.length; ++i) {
            _useInput("signed-send-refusesInputThatIsNotCanonical", variants[i]);
            vm.expectRevert(abi.encodeWithSelector(ProposalJson.NonCanonicalInput.selector, path));
            this.run();
        }
        _useInput(
            "signed-send", string.concat(vm.replace(canonical, '"kind":"signed-send"', '"kind":"register-root"'), "\n")
        );
        vm.expectRevert(abi.encodeWithSelector(ProposalJson.WrongKind.selector, "signed-send", "register-root"));
        this.run();

        _usePath("../signed-send.json");
        vm.expectRevert(abi.encodeWithSelector(ProposalJson.InvalidInputPath.selector, "../signed-send.json"));
        this.run();
    }
}

contract RegisterRootScriptTest is ProposalFixture, MerkleFixtures, RegisterRootScript {
    function _inputPath() internal view override(ProposalFixture, ProposalScript) returns (string memory) {
        return ProposalFixture._inputPath();
    }

    MockSignedTransmitter transmitter = MockSignedTransmitter(payable(TRANSMITTER));

    function setUp() public {
        _safe("1.5.0");
        _signedConduit();
    }

    function _registration() internal pure returns (RegisterRoot memory r) {
        r.header = _header();
        r.transmitter = TRANSMITTER;
        r.merkle = MerklePackages.build(multiExecutionLeaves(), multiReceiverNonces());
    }

    function _run(string memory name, string memory text) internal returns (bytes32) {
        _useInput(name, text);
        return this.run();
    }

    function test_derivesTheRegistrationAndWritesItsVector() public {
        RegisterRoot memory r = _registration();
        MockAuthorityGuard(GUARD).publish(r.merkle.root);
        string memory input = _registerRootJson(r);
        bytes32 hash = _run("register-root", string.concat(input, "\n"));
        _expectWritten(
            "register-root",
            SignedDispatch.transaction(TRANSMITTER, NONCE, SignedDispatch.registerRootCalldata(r.merkle.root), 0),
            hash
        );
        _writeVector("register-root", input, _commonReads("1.5.0"), hash);
    }

    function test_refusesAnUnpublishedOrRegisteredRoot() public {
        RegisterRoot memory r = _registration();
        string memory input = string.concat(_registerRootJson(r), "\n");
        vm.expectRevert(abi.encodeWithSelector(ISignedTransmitter.RootNotPublished.selector, r.merkle.root));
        _run("register-root-refusesAnUnpublishedOrRegisteredRoot", input);

        MockAuthorityGuard(GUARD).publish(r.merkle.root);
        transmitter.setRootRegistered(r.merkle.root);
        vm.expectRevert(abi.encodeWithSelector(ISignedTransmitter.RootAlreadyRegistered.selector, r.merkle.root));
        _run("register-root-refusesAnUnpublishedOrRegisteredRoot", input);
    }

    function test_refusesARecordedRootOrPlanThePackageRulesReject() public {
        RegisterRoot memory r = _registration();
        MockAuthorityGuard(GUARD).publish(r.merkle.root);
        string memory input = _registerRootJson(r);
        string memory forged = vm.replace(input, vm.toString(r.merkle.root), vm.toString(bytes32(uint256(1))));
        vm.expectRevert(
            abi.encodeWithSelector(
                ProposalJson.NonCanonicalInput.selector,
                "out/scaffold-register-root-refusesARecordedRootOrPlanThePackageRulesReject.json"
            )
        );
        _run("register-root-refusesARecordedRootOrPlanThePackageRulesReject", string.concat(forged, "\n"));

        // Leaf 0 sits at nonce 3 for a receiver whose recorded next nonce becomes 4.
        string memory stale = vm.replace(input, '"nextNonce":"3"', '"nextNonce":"4"');
        vm.expectRevert(abi.encodeWithSelector(MerklePackages.StaleNonce.selector, 0, 3, 4));
        _run("register-root-refusesARecordedRootOrPlanThePackageRulesReject", string.concat(stale, "\n"));
    }
}

contract SignedBootstrapScriptTest is ProposalFixture, SignedBootstrapScript {
    function _inputPath() internal view override(ProposalFixture, ProposalScript) returns (string memory) {
        return ProposalFixture._inputPath();
    }

    bytes32 constant HEAD = keccak256("head");
    MockSignedTransmitter transmitter = MockSignedTransmitter(payable(TRANSMITTER));

    function setUp() public {
        _safe("1.5.0");
        _signedConduit();
        vm.deal(TRANSMITTER, BALANCE);
        MockAuthorityGuard(GUARD).select(SAFE, HEAD, AuthorityUpdateEncoding.graphHash(HOME, _graph()));
    }

    function _graph() internal pure returns (AuthorityGraph memory g) {
        SafeOwner[] memory owners = new SafeOwner[](2);
        owners[0] = SafeOwner(address(0xA11CE), 0);
        owners[1] = SafeOwner(address(0xB0B), 0);
        g.nodes = new AuthorityNode[](1);
        g.nodes[0] = AuthorityNode(SafeAuthorityRecord(SAFE, THRESHOLD, owners), bytes32(0));
    }

    function _bootstrap() internal pure returns (SignedBootstrapInput memory b) {
        b.header = _header();
        b.transmitter = TRANSMITTER;
        b.destinationChainId = DEST;
        b.setupCalls = new Call[](1);
        b.setupCalls[0] = Call(address(0xC0FFEE), 0, hex"d09de08a");
        b.attributes = new bytes[](0);
        b.feeBufferBps = 500;
        b.authority = _graph();
    }

    function _run(string memory name, SignedBootstrapInput memory b) internal returns (bytes32) {
        _useInput(name, string.concat(_signedBootstrapJson(b), "\n"));
        return this.run();
    }

    function test_derivesTheBootstrapAndWritesItsVector() public {
        SignedBootstrapInput memory b = _bootstrap();
        bytes32 hash = _run("signed-bootstrap", b);
        bytes memory body =
            SignedDispatch.bootstrapBodySigned(GUARD, HEAD, b.authority, Payload.encodeCalls(b.setupCalls));
        bytes memory data = SignedDispatch.bootstrapCalldataSigned(Erc7930.encodeEvmChain(DEST), body, b.attributes);
        // 0.05 ether quoted, plus 5%, less the 0.004 ether balance.
        _expectWritten("signed-bootstrap", SignedDispatch.transaction(TRANSMITTER, NONCE, data, 0.0485 ether), hash);
        _writeVector(
            "signed-bootstrap",
            _signedBootstrapJson(b),
            string.concat(
                _commonReads("1.5.0"),
                ',"guard":"',
                vm.toString(GUARD),
                '","updateHead":"',
                vm.toString(HEAD),
                '","authorityHash":"',
                vm.toString(AuthorityUpdateEncoding.graphHash(HOME, b.authority)),
                '","fee":"',
                vm.toString(transmitter.BOOTSTRAP_FEE()),
                '","balance":"',
                vm.toString(BALANCE),
                '"'
            ),
            hash
        );
    }

    function test_refusesABootstrappedDestination() public {
        transmitter.setReceiver(DEST, RECEIVER);
        vm.expectRevert(abi.encodeWithSelector(AlreadyBootstrapped.selector, DEST));
        _run("signed-bootstrap-refusesABootstrappedDestination", _bootstrap());
    }

    function test_refusesAGraphTheGuardDoesNotSelect() public {
        SignedBootstrapInput memory b = _bootstrap();
        b.authority.nodes[0].record.threshold = 1;
        vm.expectRevert(ISignedTransmitter.BootstrapAuthorityMismatch.selector);
        _run("signed-bootstrap-refusesAGraphTheGuardDoesNotSelect", b);

        MockAuthorityGuard(GUARD).select(SAFE, bytes32(0), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(ISignedTransmitter.NoSignedAuthority.selector, SAFE));
        _run("signed-bootstrap-refusesAGraphTheGuardDoesNotSelect", _bootstrap());
    }

    function test_refusesAnOwnerKindOutsideUint8() public {
        string memory input = vm.replace(_signedBootstrapJson(_bootstrap()), '"kind":"0"', '"kind":"256"');
        _useInput("signed-bootstrap-refusesAnOwnerKindOutsideUint8", string.concat(input, "\n"));
        vm.expectRevert(
            abi.encodeWithSelector(ProposalJson.NonCanonicalInput.selector, ".authority.nodes[0].record.owners[0]")
        );
        this.run();
    }

    function test_refusesAnotherSafeThanTheConduitOwner() public {
        SignedBootstrapInput memory b = _bootstrap();
        b.header.safe = address(0xA11CE);
        vm.expectRevert(abi.encodeWithSelector(NotSignedConduit.selector, TRANSMITTER, address(0xA11CE)));
        _run("signed-bootstrap-refusesAnotherSafeThanTheConduitOwner", b);
    }
}
