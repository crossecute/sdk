// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Call} from "@crossecute/protocol/messaging/Call.sol";
import {SafeTxHash} from "@crossecute/sdk/SafeTxHash.sol";
import {Batch, Plan, SafeTx} from "@crossecute/sdk/Types.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {ILiveSafe, SafeDeployment, SafeDeployments} from "./SafeDeployments.sol";
import {SafeTxScript} from "./ForkScripts.sol";

function liveHash(ILiveSafe safe, SafeTx memory t) view returns (bytes32) {
    return safe.getTransactionHash(
        t.to, t.value, t.data, t.operation, t.safeTxGas, t.baseGas, t.gasPrice, t.gasToken, t.refundReceiver, t.nonce
    );
}

/// @notice `SafeTxHash`, `_safeTx` and `_writeSafeTx` against Safe proxies the live factories create, for
///         every listed deployment and both singletons on each launch chain. Writes
///         `vectors/safe-fork-<chain>.json`, which ts/test/safeFork.test.ts hashes with `safeTxHashes`.
/// @dev A fresh proxy's address depends only on the factory, singleton, initializer and salt, and a hash
///      on the chain id and that address, so the vectors do not change with the fork block.
contract SafeHashForkTest is Test {
    address constant OWNER = address(0xA11CE);

    function test_ethereum() public {
        _check(LaunchChain.Ethereum);
    }

    function test_base() public {
        _check(LaunchChain.Base);
    }

    function test_arbitrum() public {
        _check(LaunchChain.Arbitrum);
    }

    function test_fraxtal() public {
        _check(LaunchChain.Fraxtal);
    }

    function _check(LaunchChain c) internal {
        LaunchChains.fork(c);
        SafeTxScript script = new SafeTxScript();
        SafeDeployment[4] memory ds = SafeDeployments.all();
        string memory entries;
        for (uint256 i; i < ds.length; ++i) {
            SafeDeployment memory d = ds[i];
            if (!SafeDeployments.isListed(d, c)) {
                assertEq(d.factory.code.length, 0, string.concat(d.version, " factory is unexpectedly live"));
                assertEq(d.singleton.code.length, 0, string.concat(d.version, " singleton is unexpectedly live"));
                continue;
            }
            assertEq(d.factory.codehash, d.factoryCodeHash, string.concat(d.version, " factory code"));
            assertEq(d.singleton.codehash, d.singletonCodeHash, string.concat(d.version, " singleton code"));
            assertEq(d.singletonL2.codehash, d.singletonL2CodeHash, string.concat(d.version, " L2 singleton code"));
            address[2] memory singletons = [d.singleton, d.singletonL2];
            for (uint256 j; j < 2; ++j) {
                ILiveSafe safe = SafeDeployments.create(d, singletons[j], OWNER, i * 2 + j);
                assertEq(safe.VERSION(), d.version);
                _compareFixed(safe);
                entries = string.concat(
                    entries, bytes(entries).length == 0 ? "" : ",", _scriptEntry(c, d, singletons[j], safe, script)
                );
            }
        }
        vm.writeFile(
            string.concat("vectors/safe-fork-", LaunchChains.name(c), ".json"),
            string.concat(
                '{"chain":"',
                LaunchChains.name(c),
                '","chainId":"',
                vm.toString(block.chainid),
                '","safes":[',
                entries,
                "]}"
            )
        );
    }

    /// @dev One transaction with every field zero and one with every field set, through both the
    ///      combined hash and its domain and struct parts.
    function _compareFixed(ILiveSafe safe) internal view {
        bytes32 domain = SafeTxHash.domainSeparator(block.chainid, address(safe));
        assertEq(domain, safe.domainSeparator(), "domain separator");
        SafeTx[2] memory txs;
        txs[1] = SafeTx({
            to: address(0x1234),
            value: 1 ether,
            data: hex"deadbeef",
            operation: 1,
            safeTxGas: 1,
            baseGas: 2,
            gasPrice: 3,
            gasToken: address(0x70CE),
            refundReceiver: address(0xFEE),
            nonce: type(uint256).max
        });
        for (uint256 i; i < txs.length; ++i) {
            bytes32 live = liveHash(safe, txs[i]);
            assertEq(SafeTxHash.hash(block.chainid, address(safe), txs[i]), live, "safeTxHash");
            assertEq(keccak256(abi.encodePacked(hex"1901", domain, SafeTxHash.structHash(txs[i]))), live, "parts");
        }
    }

    /// @dev One call goes to the Safe directly; two go through the MultiSendCallOnly that
    ///      `_multiSendCallOnly` finds live on this chain. `_safeTx` reverts on a hash mismatch itself;
    ///      the asserts repeat it so a regression there cannot pass silently.
    function _scriptEntry(
        LaunchChain c,
        SafeDeployment memory d,
        address singleton,
        ILiveSafe safe,
        SafeTxScript script
    ) internal returns (string memory) {
        (SafeTx memory one, bytes32 oneHash) = script.safeTx(_plan(address(safe), 1), 0);
        assertEq(one.operation, 0);
        assertEq(oneHash, liveHash(safe, one), "one call");

        string memory path = string.concat(
            "out/fork-safe-tx-",
            LaunchChains.name(c),
            "-",
            d.version,
            "-",
            d.label,
            "-",
            vm.toString(singleton),
            ".json"
        );
        Plan memory two = _plan(address(safe), 2);
        bytes32 written = script.writeSafeTx(two, 3, path);
        (SafeTx memory t,) = script.safeTx(two, 3);
        assertEq(t.operation, 1);
        assertGt(t.to.code.length, 0, "MultiSendCallOnly is live");
        assertEq(written, liveHash(safe, t), "two calls");

        return string.concat(
            string.concat(
                '{"version":"',
                d.version,
                '","deployment":"',
                d.label,
                '","singleton":"',
                vm.toString(singleton),
                '","safe":"',
                vm.toString(address(safe))
            ),
            string.concat(
                '","domainSeparator":"',
                vm.toString(safe.domainSeparator()),
                '","safeTxHash":"',
                vm.toString(written),
                '","typedData":',
                vm.readFile(path),
                "}"
            )
        );
    }

    function _plan(address owner, uint256 n) internal view returns (Plan memory p) {
        p.homeChainId = block.chainid;
        p.owner = owner;
        p.calls = new Call[](n);
        p.batches = new Batch[](0);
        for (uint256 i; i < n; ++i) {
            p.calls[i] = Call(address(uint160(0xC0FFEE + i)), i, abi.encodeWithSignature("ping(uint256)", i));
        }
    }
}

/// @notice `SafeTxHash` for arbitrary transactions against one live Safe of each version on Ethereum.
contract SafeHashForkFuzzTest is Test {
    ILiveSafe[4] safes;

    function setUp() public {
        LaunchChains.fork(LaunchChain.Ethereum);
        SafeDeployment[4] memory ds = SafeDeployments.all();
        for (uint256 i; i < ds.length; ++i) {
            safes[i] = SafeDeployments.create(ds[i], ds[i].singleton, address(0xA11CE), 100 + i);
        }
    }

    /// forge-config: fork.fuzz.runs = 64
    function testFuzz_hashMatchesTheLiveSafe(SafeTx memory t, uint8 which) public view {
        ILiveSafe safe = safes[which % safes.length];
        t.operation %= 2;
        assertEq(SafeTxHash.hash(block.chainid, address(safe), t), liveHash(safe, t));
    }
}
