// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

Vm constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
address constant ARACHNID = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

/// @notice Reads release artifacts and links them. Each entry point runs in its own call frame, so the
///         artifact JSON it loads does not accumulate in the caller's memory, whose cost is quadratic.
/// @dev The safe-guard build writes each evm library twice, under relative and absolute source names.
///      The copies' code is identical; their link placeholders hash the source name, so a library is
///      read from the artifact compiled from the exact source its caller names.
contract ReleaseArtifacts {
    error ArachnidDeployFailed(address expected);

    /// @notice The artifact's creation bytecode with every library linked and deployed.
    function initCode(string memory path) public returns (bytes memory) {
        string memory json = VM.readFile(path);
        string memory code = VM.parseJsonString(json, ".bytecode.object");
        string memory refs = ".bytecode.linkReferences";
        if (VM.keyExistsJson(json, refs)) {
            string memory out = _outDir(path);
            string[] memory files = VM.parseJsonKeys(json, refs);
            for (uint256 i; i < files.length; ++i) {
                string[] memory libs = VM.parseJsonKeys(json, string.concat(refs, "['", files[i], "']"));
                for (uint256 j; j < libs.length; ++j) {
                    address lib = this.arachnid(this.initCode(libraryArtifact(out, files[i], libs[j])), bytes32(0));
                    code = VM.replace(code, _placeholder(files[i], libs[j]), _hex(lib));
                }
            }
        }
        return VM.parseBytes(code);
    }

    function deploy(string memory path, bytes memory args) external returns (address at) {
        bytes memory code = bytes.concat(this.initCode(path), args);
        assembly ("memory-safe") {
            at := create(0, add(code, 0x20), mload(code))
        }
        require(at != address(0), string.concat("deploy failed: ", path));
    }

    /// @notice `code` through Arachnid's factory at `salt`, unless already there.
    function arachnid(bytes memory code, bytes32 salt) external returns (address at) {
        at = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), ARACHNID, salt, keccak256(code))))));
        if (at.code.length != 0) return at;
        (bool ok,) = ARACHNID.call(abi.encodePacked(salt, code));
        if (!ok || at.code.length == 0) revert ArachnidDeployFailed(at);
    }

    /// @notice The artifact of `lib` compiled from `file`. Forge writes a name compiled from several
    ///         sources under directories named after more of each path, so each suffix of `file` is tried.
    function libraryArtifact(string memory out, string memory file, string memory lib)
        public
        view
        returns (string memory)
    {
        string[] memory parts = VM.split(file, "/");
        string memory dir = parts[parts.length - 1];
        for (uint256 i = parts.length - 1;; --i) {
            string memory path = string.concat(out, dir, "/", lib, ".json");
            if (VM.exists(path) && _compiledFrom(path, file)) return path;
            if (i == 0 || bytes(parts[i - 1]).length == 0 || keccak256(bytes(parts[i - 1])) == keccak256("..")) break;
            dir = string.concat(parts[i - 1], "/", dir);
        }
        revert(string.concat("no artifact of ", file, ":", lib));
    }

    function _compiledFrom(string memory path, string memory file) private view returns (bool) {
        string[] memory target = VM.parseJsonKeys(VM.readFile(path), ".metadata.settings.compilationTarget");
        return keccak256(bytes(target[0])) == keccak256(bytes(file));
    }

    /// @dev solc's link placeholder: `__$` and the first 34 hex digits of the fully qualified name's hash.
    function _placeholder(string memory file, string memory lib) private pure returns (string memory) {
        bytes memory h = bytes(VM.toString(keccak256(bytes(string.concat(file, ":", lib)))));
        bytes memory digits = new bytes(34);
        for (uint256 i; i < 34; ++i) {
            digits[i] = h[i + 2];
        }
        return string.concat("__$", string(digits), "$__");
    }

    /// @dev Lowercase, without `0x`, as the placeholder's 40 characters are replaced.
    function _hex(address a) private pure returns (string memory) {
        bytes memory s = bytes(VM.toString(abi.encodePacked(a)));
        bytes memory digits = new bytes(40);
        for (uint256 i; i < 40; ++i) {
            digits[i] = s[i + 2];
        }
        return string(digits);
    }

    function _outDir(string memory path) private pure returns (string memory) {
        bytes memory a = bytes(path);
        bytes memory b = bytes(ProtocolRelease.GUARD_OUT);
        if (a.length < b.length) return ProtocolRelease.EVM_OUT;
        for (uint256 i; i < b.length; ++i) {
            if (a[i] != b[i]) return ProtocolRelease.EVM_OUT;
        }
        return ProtocolRelease.GUARD_OUT;
    }
}

/// @notice Deploys contracts from the pinned protocol release's own build, never from this project's
///         compiler: `protocol/` is crossecute/protocol at `scripts/sync-protocol.py`'s REVISION, built
///         as the protocol-pin CI job builds it.
/// @dev Linked libraries are deployed first through Arachnid's factory at salt zero, as `forge script`
///      deploys them for the protocol's deploy scripts (contracts/evm/deploy/README.md), so each lands at
///      the address production would give the same bytecode. A library's own links are resolved the
///      same way before it is deployed.
library ProtocolRelease {
    string internal constant EVM_OUT = "protocol/contracts/evm/out/";
    string internal constant GUARD_OUT = "protocol/contracts/safe-guard/out/";

    /// @dev Stateless, so it is etched afresh on each fork that lacks it rather than made persistent.
    address internal constant ARTIFACTS = address(uint160(uint256(keccak256("crossecute fork release artifacts"))));

    /// @notice `<out>/<name>.sol/<name>.json`, the layout Forge uses for a uniquely named source.
    function artifact(string memory out, string memory name) internal pure returns (string memory) {
        return string.concat(out, name, ".sol/", name, ".json");
    }

    function initCode(string memory path) internal returns (bytes memory) {
        return _artifacts().initCode(path);
    }

    /// @notice `path`'s contract constructed with `args` by CREATE.
    function deploy(string memory path, bytes memory args) internal returns (address) {
        return _artifacts().deploy(path, args);
    }

    function arachnid(bytes memory code) internal returns (address) {
        return arachnid(code, bytes32(0));
    }

    function arachnid(bytes memory code, bytes32 salt) internal returns (address) {
        return _artifacts().arachnid(code, salt);
    }

    function _artifacts() private returns (ReleaseArtifacts) {
        if (ARTIFACTS.code.length == 0) {
            VM.etch(ARTIFACTS, type(ReleaseArtifacts).runtimeCode);
            // A fork admits cheatcodes only from accounts the test deployed or names.
            VM.allowCheatcodes(ARTIFACTS);
        }
        return ReleaseArtifacts(ARTIFACTS);
    }
}
