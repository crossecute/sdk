// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ProposalJson} from "../contracts/ProposalJson.sol";
import {PlanJson} from "../contracts/PlanJson.sol";
import {SafeTxHash} from "../contracts/SafeTxHash.sol";
import {SafeTx} from "../contracts/Types.sol";
import {ProposalScript} from "../contracts/ProposalScript.sol";
import {MockSafe, MockTransceiver} from "./MockConduit.sol";

/// @dev Mocks at fixed addresses on chain 10, so the inputs and vectors the proposal-script tests write
///      are the same on every run. A run reads `out/scaffold-<name>.json` and writes
///      `out/out/scaffold-<name>.safe-tx.json`, which scripts/check-forge-attest.sh reads for the vector runs.
///      Tests run in parallel, so each test function uses its own names.
abstract contract ProposalFixture is Test, ProposalScript {
    uint256 constant HOME = 10;
    uint256 constant DEST = 8453;
    address constant SAFE = 0x1111111111111111111111111111111111111111;
    address constant GUARD = 0x4444444444444444444444444444444444444444;
    address constant TRANSMITTER = 0x5555555555555555555555555555555555555555;
    address constant RECEIVER = 0x6666666666666666666666666666666666666666;
    address constant REGISTRY = 0x8888888888888888888888888888888888888888;
    address constant TRANSCEIVER = 0x9999999999999999999999999999999999999999;
    uint256 constant SAFE_NONCE = 7;
    uint256 constant NONCE = 9;
    uint256 constant THRESHOLD = 2;
    uint256 constant BALANCE = 0.004 ether;

    function _safe(string memory version) internal {
        vm.chainId(HOME);
        deployCodeTo("MockConduit.sol:MockSafe", SAFE);
        MockSafe(payable(SAFE)).configure(version, SAFE_NONCE, THRESHOLD, GUARD);
        deployCodeTo("MockSigned.sol:MockAuthorityGuard", GUARD);
        deployCodeTo("MockConduit.sol:MockTransceiver", abi.encode(RECEIVER), TRANSCEIVER);
        deployCodeTo(
            "MockConduit.sol:MockRegistry",
            abi.encode(TRANSCEIVER, MockTransceiver(TRANSCEIVER).messageProvider()),
            REGISTRY
        );
    }

    /// @dev The signed conduit at TRANSMITTER, owned by SAFE and placed by REGISTRY's transceiver.
    function _signedConduit() internal {
        deployCodeTo("MockSigned.sol:MockSignedTransmitter", abi.encode(SAFE, TRANSCEIVER), TRANSMITTER);
        MockTransceiver(TRANSCEIVER).setPredictedTransmitter(TRANSMITTER);
    }

    function _header() internal pure returns (ProposalJson.Header memory) {
        return ProposalJson.Header(HOME, SAFE, NONCE, REGISTRY);
    }

    string private _input;

    function _inputPath() internal view virtual override returns (string memory) {
        return _input;
    }

    function _useInput(string memory name, string memory text) internal returns (string memory path) {
        path = string.concat("out/scaffold-", name, ".json");
        vm.writeFile(path, text);
        _input = path;
    }

    function _usePath(string memory path) internal {
        _input = path;
    }

    /// @dev Checks the file the run wrote against `expected`, built by the test.
    function _expectWritten(string memory name, SafeTx memory expected, bytes32 returned) internal view {
        assertEq(returned, SafeTxHash.hash(HOME, SAFE, expected));
        assertEq(
            vm.readFile(string.concat("out/out/scaffold-", name, ".safe-tx.json")),
            PlanJson.safeTxTypedData(HOME, SAFE, expected)
        );
    }

    function _commonReads(string memory version) internal pure returns (string memory) {
        return string.concat('"safeVersion":"', version, '","safeNonce":"', vm.toString(SAFE_NONCE), '"');
    }

    /// @dev `vectors/scaffold-<name>.json`: the input as written, the mocked chain reads, and the hash the
    ///      script derived. ts/test/scaffold.test.ts re-serializes the input and derives the same hash.
    function _writeVector(string memory name, string memory input, string memory reads, bytes32 safeTxHash) internal {
        vm.writeFile(
            string.concat("vectors/scaffold-", name, ".json"),
            string.concat('{"input":', input, ',"reads":{', reads, '},"safeTxHash":"', vm.toString(safeTxHash), '"}\n')
        );
    }
}
