// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {PlanJson} from "./PlanJson.sol";

/// @title ProposalJson
/// @notice The input file a proposal script reads and the path it writes to. An input is compact JSON
///         with decimal-string integers, checksummed addresses and lowercase hex, followed by one newline,
///         the form `serializeScaffoldInput` in the TypeScript SDK writes. A script re-serializes the
///         values it parsed and refuses any file that is not exactly that text, so reviewers read the
///         values the script used: no unknown or repeated keys, and no second spelling of a value.
library ProposalJson {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice The Safe transaction's domain and nonce, and the registry that places every transmitter
    ///         the input names, which every input starts with.
    struct Header {
        uint256 chainId;
        address safe;
        uint256 nonce;
        address registry;
    }

    error WrongKind(string expected, string actual);
    error NonCanonicalInput(string path);
    error InvalidInputPath(string path);

    function header(string memory json, string memory kind) internal pure returns (Header memory h) {
        string memory actual = vm.parseJsonString(json, ".kind");
        if (keccak256(bytes(actual)) != keccak256(bytes(kind))) revert WrongKind(kind, actual);
        h.chainId = vm.parseJsonUint(json, ".chainId");
        h.safe = vm.parseJsonAddress(json, ".safe");
        h.nonce = vm.parseJsonUint(json, ".nonce");
        h.registry = vm.parseJsonAddress(json, ".registry");
    }

    /// @notice The header fields, with the object left open for the kind's own.
    function headerJson(string memory kind, Header memory h) internal pure returns (string memory) {
        return string.concat(
            '{"kind":"',
            kind,
            '","chainId":"',
            vm.toString(h.chainId),
            '","safe":"',
            vm.toString(h.safe),
            '","nonce":"',
            vm.toString(h.nonce),
            '","registry":"',
            vm.toString(h.registry),
            '"'
        );
    }

    /// @notice Reads the `[{"target","value","data"}]` that `PlanJson.calls` writes.
    function calls(string memory json, string memory key) internal pure returns (Call[] memory items) {
        items = new Call[](vm.parseJsonArrayLength(json, key));
        for (uint256 i; i < items.length; ++i) {
            string memory at = string.concat(key, "[", vm.toString(i), "]");
            items[i] = Call(
                vm.parseJsonAddress(json, string.concat(at, ".target")),
                vm.parseJsonUint(json, string.concat(at, ".value")),
                vm.parseJsonBytes(json, string.concat(at, ".data"))
            );
        }
    }

    function callsJson(Call[] memory items) internal pure returns (string memory) {
        return PlanJson.calls(items);
    }

    function requireCanonical(string memory path, string memory json, string memory canonical) internal pure {
        if (keccak256(bytes(json)) != keccak256(bytes(string.concat(canonical, "\n")))) {
            revert NonCanonicalInput(path);
        }
    }

    /// @notice `out/<input without .json>.safe-tx.json` and its directory, so each input has its own
    ///         output. The input must be a relative path of `[A-Za-z0-9._-]` segments, none `.` or `..`,
    ///         ending in `.json`, which keeps the output inside `out/`.
    function outputPath(string memory input) internal pure returns (string memory output, string memory directory) {
        bytes memory b = bytes(input);
        uint256 n = b.length;
        if (n <= 5 || keccak256(_slice(b, n - 5, n)) != keccak256(".json")) revert InvalidInputPath(input);
        uint256 segment;
        uint256 lastSlash;
        for (uint256 i; i <= n; ++i) {
            if (i == n || b[i] == "/") {
                uint256 length = i - segment;
                if (length == 0 || (length <= 2 && _dots(b, segment, i))) revert InvalidInputPath(input);
                if (i < n) lastSlash = i + 1;
                segment = i + 1;
            } else if (!_pathChar(b[i])) {
                revert InvalidInputPath(input);
            }
        }
        output = string.concat("out/", string(_slice(b, 0, n - 5)), ".safe-tx.json");
        directory = lastSlash == 0 ? "out" : string.concat("out/", string(_slice(b, 0, lastSlash - 1)));
    }

    function _pathChar(bytes1 c) private pure returns (bool) {
        return
            (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c == "_" || c == "-"
                || c == ".";
    }

    function _dots(bytes memory b, uint256 from, uint256 to) private pure returns (bool) {
        for (uint256 i = from; i < to; ++i) {
            if (b[i] != ".") return false;
        }
        return true;
    }

    function _slice(bytes memory b, uint256 from, uint256 to) private pure returns (bytes memory out) {
        out = new bytes(to - from);
        for (uint256 i = from; i < to; ++i) {
            out[i - from] = b[i];
        }
    }
}
