// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ChainKey} from "@crossecute/protocol/addressing/ChainKey.sol";
import {OwnableTransmitter} from "@crossecute/protocol/messaging/outbound/OwnableTransmitter.sol";
import {TransceiverExtension} from "@crossecute/protocol/messaging/transceiver/TransceiverExtension.sol";
import {ChainRegistry} from "@crossecute/protocol/registry/ChainRegistry.sol";

/// @notice Checks a transmitter is a conduit the registry places on the selected fork's chain.
library ConduitChecks {
    error NotAConduit(address transmitter);
    error TransceiverNotRegistered(address transceiver, address expected);
    error TransmitterNotFromTransceiver(address transmitter, address expected);

    /// @notice Reverts unless the registry places the transmitter's transceiver for its provider
    ///         on this chain, and that transceiver's CREATE2 places the transmitter.
    /// @dev Every later read (receiver, route, quote) trusts the transmitter and transceiver, so
    ///      a lookalike transmitter could otherwise steer simulation and planning. The provider
    ///      and the CREATE2 inputs are read from the contracts being checked, which is sound
    ///      because each is bound by an address derived from the trusted registry. A home whose
    ///      CREATE2 is not `Predetermined` (zkSync, Tron) has no registry prediction and fails here.
    function verify(address registry, address transmitter) internal view {
        if (transmitter.code.length == 0) revert NotAConduit(transmitter);
        OwnableTransmitter t = OwnableTransmitter(payable(transmitter));
        TransceiverExtension transceiver = TransceiverExtension(payable(t.transceiver()));
        address expected =
            ChainRegistry(registry).predictTransceiver(ChainKey.forEvm(block.chainid), transceiver.messageProvider());
        if (address(transceiver) != expected) revert TransceiverNotRegistered(address(transceiver), expected);
        expected = transceiver.predictTransmitter(t.deployer(), t.conduitSalt());
        if (transmitter != expected) revert TransmitterNotFromTransceiver(transmitter, expected);
    }
}
