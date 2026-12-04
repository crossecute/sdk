// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChainKey} from "@crossecute/protocol/addressing/ChainKey.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {PROXY_DEPLOYER, ProxyDeployer} from "@crossecute/protocol/conduit/ProxyDeployer.sol";
import {TransceiverConfig} from "@crossecute/protocol/messaging/transceiver/TransceiverCore.sol";
import {TransceiverExtension} from "@crossecute/protocol/messaging/transceiver/TransceiverExtension.sol";
import {TransceiverBase} from "@crossecute/protocol/messaging/transceiver/TransceiverBase.sol";
import {ChainRegistry, ProviderSeed, RegistrySeed} from "@crossecute/protocol/registry/ChainRegistry.sol";
import {IChainRegistryRefs} from "@crossecute/protocol/registry/IChainRegistryRefs.sol";
import {Provenance} from "@crossecute/protocol/registry/Provenance.sol";
import {LaunchChain, LaunchChains} from "./LaunchChains.sol";
import {ProtocolRelease} from "./ProtocolRelease.sol";

/// @notice `LzTransceiver`'s members the fixture calls; not in the npm package.
interface ILzTransceiver {
    function initialize(TransceiverConfig memory c, uint32 governorHomeEid, address governorHomeDvn) external;
    function setProviderId(bytes32 chainKey, uint32 eid) external;
    function setPeer(uint32 eid, bytes32 peer) external;
    function setDvn(uint32 eid, address dvn) external;
    function dvnOf(uint32 eid) external view returns (address);
    function owner() external view returns (address);
}

/// @notice `LzTransmitter`'s owner setup; not in the npm package.
interface ILzTransmitter {
    function setPeer(uint32 eid, bytes32 peer) external;
    function setDvn(uint32 eid, address[] calldata required, address[] calldata optional, uint8 optionalThreshold)
        external;
    function endpoint() external view returns (address);
}

/// @notice One chain's Crossecute release and LayerZero infrastructure as a conduit owner finds it.
struct LzStack {
    address registry;
    address transceiver;
    address endpoint;
    address treasury;
    /// The source authority guard, or zero where it is not deployed (Fraxtal).
    address guard;
}

/// @title LzReleaseFixture
/// @notice The release's plain LayerZero binding on a launch-chain fork, configured as governance
///         would leave it, against LayerZero's live EndpointV2 there.
/// @dev The guard is deployed only where Safe 1.5.0 is: `DeploySafeGuard` refuses a chain without its
///      pinned Safe code (Fraxtal, crossecute/protocol#169), and the provider scripts refuse receiver
///      authority pins whose guard has no code, so Fraxtal's receiver implementation is unsigned.
/// @dev Inputs are the release's own files: placeholder governance from
///      `contracts/evm/test/deploy/config/governance.toml` (the protocol's deploy tests use it because
///      `deploy/governance.toml` is unset), eids, DVNs and pinned chains from
///      `deploy/providers/layerzero.toml`. The configuration calls restate the LayerZero part of
///      `GovernancePlan.registryBatch`, `laneCalls` and `peerCalls` for the four launch chains; that
///      library compiles against the protocol tree and `type(..).creationCode`, so it is not called here.
abstract contract LzReleaseFixture is Test {
    /// LayerZero EndpointV2 on all four launch chains.
    address internal constant LZ_ENDPOINT = 0x1a44076050125825900e736c501f859c50fE728c;
    /// Stands in for each chain's timelock, which owns its registry and treasury.
    address internal constant TIMELOCK = address(0x7111E10C);
    bytes32 internal constant LAYERZERO = keccak256("layerzero");
    string internal constant GOVERNANCE = "protocol/contracts/evm/test/deploy/config/governance.toml";
    string internal constant LZ_CONFIG = "protocol/contracts/evm/deploy/providers/layerzero.toml";
    string internal constant GUARD_CONFIG = "protocol/contracts/evm/deploy/safe-guard.toml";

    LaunchChain internal constant HOME = LaunchChain.Ethereum;

    /// @notice The seam between this suite and production: the stack on the selected fork. Today the
    ///         release is deployed into the fork; once it is live this returns the live addresses.
    function _lzStack(LaunchChain local) internal virtual returns (LzStack memory) {
        return _deployLzStack(local);
    }

    /* ================================ release inputs ================================ */

    function _governance() internal view returns (string memory) {
        return vm.readFile(GOVERNANCE);
    }

    function _governorOwner() internal view returns (address) {
        return vm.parseTomlAddress(_governance(), ".owner");
    }

    function _governorSalt() internal view returns (bytes32) {
        return vm.parseTomlBytes32(_governance(), ".salt");
    }

    function _deployer() internal view returns (address) {
        return vm.parseTomlAddress(_governance(), ".deployed_by");
    }

    function _lzEid(LaunchChain c) internal view returns (uint32) {
        return uint32(vm.parseTomlUint(vm.readFile(LZ_CONFIG), string.concat(".ids.", LaunchChains.name(c))));
    }

    /// @notice `ChainConfig.lzDvn`: LayerZero Labs' DVN on `local` when either end is pinned, else zero.
    function _lzDvn(LaunchChain local, LaunchChain remote) internal view returns (address) {
        string memory toml = vm.readFile(LZ_CONFIG);
        string[] memory pinned = vm.parseTomlStringArray(toml, ".pinned");
        for (uint256 i; i < pinned.length; ++i) {
            bytes32 p = keccak256(bytes(pinned[i]));
            if (p == keccak256(bytes(LaunchChains.name(local))) || p == keccak256(bytes(LaunchChains.name(remote)))) {
                return vm.parseTomlAddress(toml, string.concat(".dvns.", LaunchChains.name(local)));
            }
        }
        return address(0);
    }

    function _seed() internal view returns (RegistrySeed memory s) {
        string memory toml = _governance();
        require(keccak256(bytes(vm.parseTomlString(toml, ".home"))) == keccak256("ethereum"), "governor home");
        bytes32 hash = vm.parseTomlBytes32(toml, ".proxy_init_code_hash");
        string[] memory names = vm.parseTomlKeys(toml, ".providers");
        s.providers = new ProviderSeed[](names.length);
        for (uint256 i; i < names.length; ++i) {
            bytes32 salt = vm.parseTomlBytes32(toml, string.concat(".providers['", names[i], "'].salt"));
            s.providers[i] = ProviderSeed(names[i], salt, hash);
        }
        s.governorHome = Erc7930.encodeEvmChain(LaunchChains.chainId(HOME));
        s.governorHomeGrade = Provenance.Predetermined;
        s.deployer = _deployer();
    }

    function _guardConfig(string memory key) internal view returns (address) {
        return vm.parseTomlAddress(vm.readFile(GUARD_CONFIG), key);
    }

    function _lzSalt() internal view returns (bytes32) {
        return vm.parseTomlBytes32(_governance(), ".providers.layerzero.salt");
    }

    /* =================================== deployment ================================== */

    function _deployLzStack(LaunchChain local) internal returns (LzStack memory s) {
        require(block.chainid == LaunchChains.chainId(local), "select the chain's fork first");
        s.endpoint = LZ_ENDPOINT;
        if (_deploysGuard(local)) s.guard = _deployGuard();
        s.registry = ProtocolRelease.deploy(
            ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "ChainRegistry"), abi.encode(TIMELOCK, _seed())
        );
        s.treasury =
            ProtocolRelease.deploy(ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "Treasury"), abi.encode(TIMELOCK));

        // Both through Arachnid's factory, as production deploys them. The release's ProxyDeployer
        // landing at the constant the npm package records shows this is the release's bytecode.
        address proxyDeployer = ProtocolRelease.arachnid(
            ProtocolRelease.initCode(ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "ProxyDeployer"))
        );
        assertEq(proxyDeployer, PROXY_DEPLOYER, "release ProxyDeployer address");
        address extension = ProtocolRelease.arachnid(
            ProtocolRelease.initCode(ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "TransceiverExtension"))
        );

        TransceiverConfig memory c = TransceiverConfig({
            gateways: new address[](0),
            transmitterImplementation: ProtocolRelease.deploy(
                ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "LzTransmitter"), abi.encode(LZ_ENDPOINT)
            ),
            receiverImplementation: ProtocolRelease.deploy(
                ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "LzReceiver"),
                abi.encode(
                    LZ_ENDPOINT,
                    s.guard,
                    s.guard == address(0) ? address(0) : _guardConfig(".multi_send_call_only.address")
                )
            ),
            governorOwner: _governorOwner(),
            governorSalt: _governorSalt(),
            governorHome: Erc7930.encodeEvmChain(LaunchChains.chainId(HOME)),
            treasury: s.treasury,
            chainRegistry: IChainRegistryRefs(s.registry),
            messageProvider: LAYERZERO,
            minCounterpartProvenance: Provenance.Predetermined
        });
        address implementation = ProtocolRelease.deploy(
            ProtocolRelease.artifact(ProtocolRelease.EVM_OUT, "LzTransceiver"), abi.encode(LZ_ENDPOINT, extension)
        );
        address homeDvn = local == HOME ? address(0) : _lzDvn(local, HOME);
        bytes memory init = abi.encodeCall(ILzTransceiver.initialize, (c, _lzEid(HOME), homeDvn));
        vm.prank(_deployer());
        s.transceiver = ProxyDeployer(PROXY_DEPLOYER).deploy(_lzSalt(), implementation, init);

        _registryEntries(local, s);
        _lanes(local, s);
        assertEq(
            ChainRegistry(s.registry).predictTransceiver(ChainKey.forEvm(block.chainid), LAYERZERO),
            s.transceiver,
            "the registry places the transceiver"
        );
    }

    /// @notice Whether `_deployLzStack` deploys the guard on `local`, which decides whether its receiver
    ///         implementation can verify signed mode.
    function _deploysGuard(LaunchChain local) internal view virtual returns (bool) {
        return local != LaunchChain.Fraxtal;
    }

    /// @dev `DeploySafeGuard`'s init code, the safe-guard build's guard with `safe-guard.toml`'s five
    ///      Safe 1.5.0 pins, through Arachnid's factory at that file's salt. Landing at that file's recorded
    ///      address shows the build and library links are the release's.
    function _deployGuard() internal returns (address guard) {
        bytes memory pins = abi.encode(
            _guardConfig(".multi_send_call_only.address"),
            _guardConfig(".sign_message_lib.address"),
            _guardConfig(".singleton.address"),
            _guardConfig(".singleton_l2.address"),
            _guardConfig(".fallback_handler.address")
        );
        bytes memory code =
            ProtocolRelease.initCode(ProtocolRelease.artifact(ProtocolRelease.GUARD_OUT, "CrossecuteGuard"));
        bytes32 salt = vm.parseTomlBytes32(vm.readFile(GUARD_CONFIG), ".salt");
        guard = ProtocolRelease.arachnid(bytes.concat(code, pins), salt);
        assertEq(guard, _guardConfig(".address"), "the release guard lands at safe-guard.toml's address");
    }

    /// @dev `GovernancePlan.registryBatch`'s LayerZero entries, as the timelock: every launch chain
    ///      graded Predetermined, LayerZero added on each under the deployer and marked live except on
    ///      the home (seeded live) and this chain (never a destination of itself).
    function _registryEntries(LaunchChain local, LzStack memory s) private {
        ChainRegistry registry = ChainRegistry(s.registry);
        LaunchChain[4] memory chains = LaunchChains.all();
        vm.startPrank(TIMELOCK);
        for (uint256 i; i < chains.length; ++i) {
            uint256 id = LaunchChains.chainId(chains[i]);
            bytes32 key = registry.addChainKey(Erc7930.encodeEvmChain(id), Provenance.Predetermined);
            registry.addProviderOnChain(key, LAYERZERO, _deployer());
            if (chains[i] != HOME && chains[i] != local) registry.markLive(key, LAYERZERO);
        }
        registry.setLocalTransceiver(LAYERZERO, s.transceiver);
        vm.stopPrank();
    }

    /// @dev `GovernancePlan.laneCalls` and `peerCalls` for LayerZero, as the governor's conduit: a
    ///      route, eid, DVN pin where `layerzero.toml` pins one, and peer for every other launch chain
    ///      but the home, which the transceiver was born with.
    function _lanes(LaunchChain local, LzStack memory s) private {
        ILzTransceiver t = ILzTransceiver(s.transceiver);
        LaunchChain[4] memory chains = LaunchChains.all();
        vm.startPrank(t.owner());
        for (uint256 i; i < chains.length; ++i) {
            LaunchChain remote = chains[i];
            if (remote == local || remote == HOME) continue;
            uint256 id = LaunchChains.chainId(remote);
            bytes32 key = ChainKey.forEvm(id);
            uint32 eid = _lzEid(remote);
            TransceiverExtension(payable(s.transceiver)).setRoute(key, Erc7930.encodeEvmChain(id));
            t.setProviderId(key, eid);
            address dvn = _lzDvn(local, remote);
            if (dvn != address(0)) t.setDvn(eid, dvn);
            t.setPeer(eid, bytes32(uint256(uint160(s.transceiver))));
        }
        vm.stopPrank();
    }

    /* ==================================== conduits =================================== */

    /// @notice `owner`'s plain conduit on this chain, peered with its receiver on each of `remotes`.
    /// @dev The peer is the owner's to set (`LzTransmitter.initialize`); on parity chains the receiver
    ///      sits at the conduit's own address.
    function _createConduit(LzStack memory s, address owner, bytes32 salt, LaunchChain[] memory remotes)
        internal
        returns (address conduit)
    {
        vm.prank(owner);
        conduit = TransceiverBase(payable(s.transceiver)).createTransmitter(salt);
        vm.startPrank(owner);
        for (uint256 i; i < remotes.length; ++i) {
            ILzTransmitter(conduit).setPeer(_lzEid(remotes[i]), bytes32(uint256(uint160(conduit))));
        }
        vm.stopPrank();
    }

    /// @notice The owner's `setDvn` toward `remote` with LayerZero Labs' DVN alone, which a pinned
    ///         pathway needs before the conduit's own sends quote.
    function _pinConduitDvn(address conduit, address owner, LaunchChain local, LaunchChain remote) internal {
        address[] memory required = new address[](1);
        required[0] = _lzDvn(local, remote);
        require(required[0] != address(0), "the pathway is not pinned");
        vm.prank(owner);
        ILzTransmitter(conduit).setDvn(_lzEid(remote), required, new address[](0), 0);
    }
}
