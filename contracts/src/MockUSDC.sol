// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Roles} from "./Roles.sol";

/// @notice Test-only USDC (6 decimals) for Anvil. No value; minted by the deployer to test accounts.
contract MockUSDC is ERC20, AccessControl {
    constructor(address admin) ERC20("Mock USD Coin (test)", "mUSDC") {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(Roles.MINTER, admin);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external onlyRole(Roles.MINTER) {
        _mint(to, amount);
    }
}
