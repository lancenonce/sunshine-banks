// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Role names shared by every Sunshine Banks contract (spec §6.1).
/// ADMIN is OpenZeppelin's DEFAULT_ADMIN_ROLE: the deployer on Anvil, a multisig later.
/// The AGENT key lives in sunshine-api and can only propose; it never holds ADMIN.
library Roles {
    bytes32 internal constant AGENT = keccak256("AGENT");
    bytes32 internal constant APPROVER = keccak256("APPROVER");
    bytes32 internal constant ORACLE = keccak256("ORACLE");
    bytes32 internal constant KEEPER = keccak256("KEEPER");
    /// Held by PolicyGuard only: the one way agent proposals reach the book and the pool.
    bytes32 internal constant GUARD = keccak256("GUARD");
    /// Held by AgreementBook only: lets it draw loan principal from the pool.
    bytes32 internal constant BOOK = keccak256("BOOK");
    bytes32 internal constant MINTER = keccak256("MINTER");
}
