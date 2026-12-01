// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthorityGraph} from "@crossecute/protocol/messaging/authority/AuthorityGraph.sol";
import {AuthoritySelection} from "@crossecute/protocol/safe-guard/authority/AuthorityUpdateTypes.sol";

/// @notice Contracts for `ts/test/archiveNode.test.ts`, which deploys them to a local node beside the
///         release guard and Safes. Each answers only the calls the SDK makes of the real contract.

/// @notice Multicall3's `aggregate3`, which the guard's `stageUpdate` needs to share a transaction with
///         the Safe execution it stages for. A fresh node has no Multicall3.
contract NodeAggregate3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory results) {
        results = new Result[](calls.length);
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool success, bytes memory data) = calls[i].target.call(calls[i].callData);
            if (!success && !calls[i].allowFailure) {
                assembly ("memory-safe") {
                    revert(add(data, 0x20), mload(data))
                }
            }
            results[i] = Result(success, data);
        }
    }
}

/// @notice The source transmitter's `owner`, `registerRoot` and `isRootRegistered`.
contract NodeTransmitter {
    address public immutable owner;
    mapping(bytes32 => bool) public isRootRegistered;

    constructor(address owner_) {
        owner = owner_;
    }

    function registerRoot(bytes32 root) external {
        require(msg.sender == owner, "not the owner");
        isRootRegistered[root] = true;
    }
}

/// @notice The signed receiver's reads for `crossecute archive leaf`. The test sets the selection it
///         stands for, which a bootstrapped receiver takes from the source Safe's published graphs.
contract NodeReceiver {
    address public immutable SOURCE_AUTHORITY_GUARD;
    mapping(address => bool) public isSourceTransmitter;
    mapping(bytes32 => bytes) private _graphs;
    AuthoritySelection private _selection;

    constructor(address guard, address transmitter) {
        SOURCE_AUTHORITY_GUARD = guard;
        isSourceTransmitter[transmitter] = true;
    }

    /// @param graph `abi.encode(AuthorityGraph)`, which legacy codegen cannot copy to storage as a struct.
    function select(bytes32 updateHead, bytes32 authorityHash, bytes calldata graph) external {
        _selection = AuthoritySelection(updateHead, authorityHash);
        _graphs[authorityHash] = graph;
    }

    function selection() external view returns (AuthoritySelection memory) {
        return _selection;
    }

    function graph(bytes32 authorityHash) external view returns (AuthorityGraph memory) {
        return abi.decode(_graphs[authorityHash], (AuthorityGraph));
    }
}
