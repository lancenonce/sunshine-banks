// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAgreementBook} from "./Interfaces.sol";
import {Roles} from "./Roles.sol";

/// @notice The senior pool (spec §6.2, slim): an ERC-4626 vault over USDC with whitelisted shares (sSUN).
/// Investors are admitted only through PolicyGuard, each with a deposit allowance. Loan principal
/// is drawn only by the AgreementBook, and never below the cash reserve. Net asset value is cash
/// plus the principal borrowers still owe (defaulted loans are written off by the book).
/// Cut for the demo: junior tranche, waterfall fees, epoch withdrawal queue (withdrawals are
/// simply limited to the cash on hand).
contract SunshinePool is ERC4626, AccessControl {
    using SafeERC20 for IERC20;

    IAgreementBook public book;
    /// Cash kept back from lending, as a share of NAV (spec §6.3: 10%).
    uint16 public minReserveBps = 1_000;
    mapping(address => bool) public admitted;
    /// USDC each admitted investor may still deposit.
    mapping(address => uint256) public depositAllowance;

    event Admitted(address indexed investor, uint256 capUsd6);
    event Funded(address indexed to, uint256 amount);
    event ReserveChanged(uint16 bps);

    error NotAdmitted(address account);
    error BelowReserve(uint256 cashAfter, uint256 reserve);
    error BookAlreadySet();

    constructor(IERC20 usdc, address admin) ERC4626(usdc) ERC20("Sunshine Senior (test)", "sSUN") {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ---- admin ----

    function setBook(IAgreementBook b) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(book) != address(0)) revert BookAlreadySet();
        book = b;
        _grantRole(Roles.BOOK, address(b));
    }

    function setMinReserveBps(uint16 bps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(bps <= 10_000, "bps");
        minReserveBps = bps;
        emit ReserveChanged(bps);
    }

    // ---- guard / book ----

    /// Admit an investor (or raise their allowance). Only PolicyGuard calls this, after its caps and co-sign rules.
    function admit(address investor, uint256 capUsd6) external onlyRole(Roles.GUARD) {
        admitted[investor] = true;
        depositAllowance[investor] += capUsd6;
        emit Admitted(investor, capUsd6);
    }

    /// Send loan principal to the supplier. Only the book calls this; NAV is unchanged (cash becomes a loan).
    function fund(address to, uint256 amount) external onlyRole(Roles.BOOK) {
        uint256 have = cash();
        uint256 reserve = Math.mulDiv(totalAssets(), minReserveBps, 10_000);
        if (have < amount || have - amount < reserve) revert BelowReserve(have < amount ? 0 : have - amount, reserve);
        IERC20(asset()).safeTransfer(to, amount);
        emit Funded(to, amount);
    }

    // ---- ERC-4626 ----

    function cash() public view returns (uint256) {
        return IERC20(asset()).balanceOf(address(this));
    }

    function totalAssets() public view override returns (uint256) {
        uint256 lent = address(book) == address(0) ? 0 : book.totalOutstanding();
        return cash() + lent;
    }

    function maxDeposit(address receiver) public view override returns (uint256) {
        return depositAllowance[receiver];
    }

    function maxMint(address receiver) public view override returns (uint256) {
        return convertToShares(depositAllowance[receiver]);
    }

    function maxWithdraw(address owner) public view override returns (uint256) {
        return Math.min(super.maxWithdraw(owner), cash());
    }

    function maxRedeem(address owner) public view override returns (uint256) {
        return Math.min(super.maxRedeem(owner), convertToShares(cash()));
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        depositAllowance[receiver] -= assets; // maxDeposit already checked it fits
        super._deposit(caller, receiver, assets, shares);
    }

    /// Shares only move to admitted investors (mint and burn are always fine).
    function _update(address from, address to, uint256 value) internal override {
        if (to != address(0) && !admitted[to]) revert NotAdmitted(to);
        super._update(from, to, value);
    }
}
