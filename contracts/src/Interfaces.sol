// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Loan terms as the pricing engine produced them (amounts in USDC, 6 decimals).
/// Mirrors spec §6.5 minus the escrow milestone split (escrow is cut for the demo).
struct Terms {
    bytes32 siteId;
    uint8 market; // 0 = RW, 1 = NG
    uint128 capexUsd6;
    uint128 depositUsd6;
    uint128 principalUsd6;
    uint128 installmentUsd6; // I, the typical-weather monthly payment
    uint32 aprBps;
    uint16 tenorEpochs;
}

interface IAgreementBook {
    function create(address borrower, Terms calldata t) external returns (uint256 id);
    function totalOutstanding() external view returns (uint256);
}

interface ISunshinePool {
    function admit(address investor, uint256 capUsd6) external;
    function fund(address to, uint256 amount) external;
}
