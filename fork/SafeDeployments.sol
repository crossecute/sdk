// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {SafeTx} from "@crossecute/sdk/Types.sol";
import {SafeTxHash} from "@crossecute/sdk/SafeTxHash.sol";
import {LaunchChain} from "./LaunchChains.sol";

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
}

/// @notice The Safe 1.3.0+ members the fork suite calls on a live Safe.
interface ILiveSafe {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;

    function VERSION() external view returns (string memory);

    function getOwners() external view returns (address[] memory);

    function getThreshold() external view returns (uint256);

    function setGuard(address guard) external;

    function setModuleGuard(address moduleGuard) external;

    function nonce() external view returns (uint256);

    function domainSeparator() external view returns (bytes32);

    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures
    ) external payable returns (bool success);

    function getTransactionHash(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address refundReceiver,
        uint256 nonce
    ) external view returns (bytes32);
}

/// @notice One Safe release's deployment: a factory and the two singletons it can proxy.
struct SafeDeployment {
    string version;
    string label;
    address factory;
    bytes32 factoryCodeHash;
    address singleton;
    bytes32 singletonCodeHash;
    address singletonL2;
    bytes32 singletonL2CodeHash;
    address fallbackHandler;
}

/// @notice Every Safe deployment `CrossecuteScript` supports, from @safe-global/safe-deployments
///         1.37.67 (the release `_knownMultiSendCallOnly` cites): `proxy_factory`/`safe_proxy_factory`,
///         `gnosis_safe`/`safe`, `gnosis_safe_l2`/`safe_l2` and `compatibility_fallback_handler`.
library SafeDeployments {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function all() internal pure returns (SafeDeployment[4] memory d) {
        d[0] = SafeDeployment({
            version: "1.3.0",
            label: "canonical",
            factory: 0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2,
            factoryCodeHash: 0x337d7f54be11b6ed55fef7b667ea5488db53db8320a05d1146aa4bd169a39a9b,
            singleton: 0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552,
            singletonCodeHash: 0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e,
            singletonL2: 0x3E5c63644E683549055b9Be8653de26E0B4CD36E,
            singletonL2CodeHash: 0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f,
            fallbackHandler: 0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4
        });
        d[1] = SafeDeployment({
            version: "1.3.0",
            label: "eip155",
            factory: 0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC,
            factoryCodeHash: 0x337d7f54be11b6ed55fef7b667ea5488db53db8320a05d1146aa4bd169a39a9b,
            singleton: 0x69f4D1788e39c87893C980c06EdF4b7f686e2938,
            singletonCodeHash: 0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e,
            singletonL2: 0xfb1bffC9d739B8D520DaF37dF666da4C687191EA,
            singletonL2CodeHash: 0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f,
            fallbackHandler: 0x017062a1dE2FE6b99BE3d9d37841FeD19F573804
        });
        d[2] = SafeDeployment({
            version: "1.4.1",
            label: "canonical",
            factory: 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67,
            factoryCodeHash: 0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317,
            singleton: 0x41675C099F32341bf84BFc5382aF534df5C7461a,
            singletonCodeHash: 0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4,
            singletonL2: 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762,
            singletonL2CodeHash: 0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff,
            fallbackHandler: 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99
        });
        d[3] = SafeDeployment({
            version: "1.5.0",
            label: "canonical",
            factory: 0x14F2982D601c9458F93bd70B218933A6f8165e7b,
            factoryCodeHash: 0x967dae4cda22b0c9ef7f31b010bdc1ceb0af9904b0c3dc060b5302e4c18a4529,
            singleton: 0xFf51A5898e281Db6DfC7855790607438dF2ca44b,
            singletonCodeHash: 0xdda019cbd7c867a533a2a86e5c53434fdc50b13122b5a5ddb4a8df61b31c20f2,
            singletonL2: 0xEdd160fEBBD92E350D4D398fb636302fccd67C7e,
            singletonL2CodeHash: 0x180193227186ccb85316c94db1f0d156ed932b14712cfaac78901899178572dc,
            fallbackHandler: 0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4
        });
    }

    /// @notice Whether safe-deployments lists `d` on `c`. Fraxtal has no Safe 1.5.0
    ///         (crossecute/protocol#169), so signed mode cannot use a Fraxtal home Safe.
    function isListed(SafeDeployment memory d, LaunchChain c) internal pure returns (bool) {
        return !(c == LaunchChain.Fraxtal && keccak256(bytes(d.version)) == keccak256("1.5.0"));
    }

    /// @notice A fresh 1-of-1 Safe proxy over `singleton`, created through the live factory.
    function create(SafeDeployment memory d, address singleton, address owner, uint256 saltNonce)
        internal
        returns (ILiveSafe)
    {
        address[] memory owners = new address[](1);
        owners[0] = owner;
        bytes memory setup = abi.encodeCall(
            ILiveSafe.setup, (owners, 1, address(0), "", d.fallbackHandler, address(0), 0, payable(address(0)))
        );
        return ILiveSafe(ISafeProxyFactory(d.factory).createProxyWithNonce(singleton, setup, saltNonce));
    }

    /// @notice Executes `t` on a 1-of-1 Safe with its owner's ECDSA signature over the SDK's hash.
    function exec(ILiveSafe safe, SafeTx memory t, uint256 ownerKey) internal {
        bool ok = safe.execTransaction(
            t.to,
            t.value,
            t.data,
            t.operation,
            t.safeTxGas,
            t.baseGas,
            t.gasPrice,
            t.gasToken,
            payable(t.refundReceiver),
            _signature(safe, t, ownerKey)
        );
        require(ok, "Safe transaction failed");
    }

    function _signature(ILiveSafe safe, SafeTx memory t, uint256 ownerKey) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(ownerKey, SafeTxHash.hash(block.chainid, address(safe), t));
        return abi.encodePacked(r, s, v);
    }
}
