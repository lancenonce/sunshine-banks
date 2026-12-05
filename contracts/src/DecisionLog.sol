// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Roles} from "./Roles.sol";

/// @notice Public, append-only record of the agent's decisions (spec §6.2). Each entry is the
/// sha256 of a work card the API stored off chain, so anyone holding the card can prove it is the
/// one the agent acted on, and nobody can quietly rewrite it later. Events only: no storage.
contract DecisionLog is AccessControl {
    /// kind: e.g. "QUOTE", "AGREEMENT", "MEMORY". refHash: keccak256 of the quote/agreement id.
    event Decision(bytes32 indexed kind, bytes32 indexed refHash, bytes32 cardHash, address indexed agent, string ref);

    error RefTooLong();

    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function record(bytes32 kind, string calldata ref, bytes32 cardHash) external onlyRole(Roles.AGENT) {
        if (bytes(ref).length > 64) revert RefTooLong();
        emit Decision(kind, keccak256(bytes(ref)), cardHash, msg.sender, ref);
    }
}
