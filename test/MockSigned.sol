// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ChainKey} from "@crossecute/protocol/addressing/ChainKey.sol";
import {Erc7930} from "@crossecute/protocol/addressing/Erc7930.sol";
import {Payload} from "@crossecute/protocol/messaging/Payload.sol";
import {SafeTxEvidence, SignedBootstrap} from "@crossecute/protocol/messaging/signed/types/SignedDispatchTypes.sol";
import {AuthoritySelection} from "@crossecute/protocol/safe-guard/authority/AuthorityUpdateTypes.sol";
import {ISafe} from "../contracts/ISafe.sol";

/// @notice The signed transmitter views the proposal scripts read. Quotes return fixed fees but
///         revert on evidence or payloads the scripts must not send, so a wrong quote input fails a test.
contract MockSignedTransmitter {
    uint256 public constant MESSAGE_FEE = 0.01 ether;
    uint256 public constant BOOTSTRAP_FEE = 0.05 ether;

    address public owner;
    address public deployer;
    address public transceiver;
    bytes32 public conduitSalt = keccak256("signed");
    bool public isSigned = true;
    mapping(bytes32 => address) private _receivers;
    mapping(bytes32 => bool) public isRootRegistered;

    error NotBootstrapped();
    error UnexpectedEvidence();

    constructor(address owner_, address transceiver_) {
        owner = owner_;
        deployer = owner_;
        transceiver = transceiver_;
    }

    receive() external payable {}

    function setSigned(bool signed) external {
        isSigned = signed;
    }

    function setReceiver(uint256 chainId, address receiver) external {
        _receivers[ChainKey.forEvm(chainId)] = receiver;
    }

    function setRootRegistered(bytes32 root) external {
        isRootRegistered[root] = true;
    }

    function isBootstrapped(bytes32 key) external view returns (bool) {
        return _receivers[key] != address(0);
    }

    function recipientOn(uint256 chainId) external view returns (bytes memory) {
        address receiver = _receivers[ChainKey.forEvm(chainId)];
        if (receiver == address(0)) revert NotBootstrapped();
        return Erc7930.encodeEvm(chainId, receiver);
    }

    /// @dev Requires the scripts' placeholder: a CALL to this transmitter from the owner with one
    ///      65-byte entry per threshold.
    function quoteMessageSigned(SafeTxEvidence calldata evidence) external view returns (uint256) {
        if (
            msg.sender != owner || evidence.signedSafeTx.safeTx.to != address(this)
                || evidence.signedSafeTx.signatures.length != ISafe(owner).getThreshold() * 65
        ) revert UnexpectedEvidence();
        return MESSAGE_FEE;
    }

    function quoteBootstrap(bytes calldata payload, bytes[] calldata) external view returns (uint256) {
        if (msg.sender != owner) revert UnexpectedEvidence();
        (, bytes memory body) = Payload.decodeBootstrap(payload);
        abi.decode(body, (SignedBootstrap));
        return BOOTSTRAP_FEE;
    }
}

/// @notice A source authority guard's `selection` and a Crossecute guard's `isPublished`.
contract MockAuthorityGuard {
    mapping(address => AuthoritySelection) private _selections;
    mapping(bytes32 => bool) public isPublished;

    function select(address safe, bytes32 updateHead, bytes32 authorityHash) external {
        _selections[safe] = AuthoritySelection(updateHead, authorityHash);
    }

    function publish(bytes32 root) external {
        isPublished[root] = true;
    }

    function selection(address safe) external view returns (AuthoritySelection memory) {
        return _selections[safe];
    }
}

/// @notice A receiver's selected authority.
contract MockReceiverAuthority {
    AuthoritySelection private _selection;

    function select(bytes32 updateHead, bytes32 authorityHash) external {
        _selection = AuthoritySelection(updateHead, authorityHash);
    }

    function selection() external view returns (AuthoritySelection memory) {
        return _selection;
    }
}

/// @dev A conduit's identity views and a `quoteAuthority` that quotes `fee` only for `payer`, so a wrong
///      quote account changes the proposal. Immutable, so its code can be etched.
contract MockRelayTransmitter {
    address immutable PAYER;
    uint256 immutable FEE;
    address public immutable transceiver;
    address public immutable deployer;
    bytes32 public immutable conduitSalt;

    constructor(address payer, uint256 fee, address transceiver_, address deployer_, bytes32 salt) {
        PAYER = payer;
        FEE = fee;
        transceiver = transceiver_;
        deployer = deployer_;
        conduitSalt = salt;
    }

    function quoteAuthority(bytes calldata, bytes calldata, bytes[] calldata) external view returns (uint256) {
        return msg.sender == PAYER ? FEE : type(uint256).max;
    }
}
