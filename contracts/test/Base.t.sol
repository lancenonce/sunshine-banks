// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SunshinePool} from "../src/SunshinePool.sol";
import {AgreementBook} from "../src/AgreementBook.sol";
import {PolicyGuard} from "../src/PolicyGuard.sol";
import {IAgreementBook, ISunshinePool, Terms} from "../src/Interfaces.sol";
import {Roles} from "../src/Roles.sol";

/// Deploys the slim set wired the way Deploy.s.sol will: admin, agent, approver, oracle on separate keys.
abstract contract Base is Test {
    uint64 constant EPOCH = 60; // demo: one billing month = 60 s
    // Constants, not guard.KIND_*(): a call in the arguments would use up vm.prank.
    bytes32 constant K_LOAN = keccak256("AGREEMENT");
    bytes32 constant K_ADMIT = keccak256("ADMIT_INVESTOR");

    address admin = makeAddr("admin");
    address agent = makeAddr("agent");
    address approver = makeAddr("approver");
    address oracle = makeAddr("oracle");
    address supplier = makeAddr("supplier");
    address investor = makeAddr("investor");
    address borrower = makeAddr("borrower");

    MockUSDC usdc;
    SunshinePool pool;
    AgreementBook book;
    PolicyGuard guard;

    function setUp() public virtual {
        vm.warp(1_780_000_000);
        usdc = new MockUSDC(admin);
        pool = new SunshinePool(IERC20(address(usdc)), admin);
        book = new AgreementBook(IERC20(address(usdc)), ISunshinePool(address(pool)), supplier, EPOCH, admin);
        guard = new PolicyGuard(IAgreementBook(address(book)), ISunshinePool(address(pool)), EPOCH, admin);
        vm.startPrank(admin);
        pool.setBook(IAgreementBook(address(book)));
        pool.grantRole(Roles.GUARD, address(guard));
        book.grantRole(Roles.GUARD, address(guard));
        book.grantRole(Roles.ORACLE, oracle);
        guard.grantRole(Roles.AGENT, agent);
        guard.grantRole(Roles.APPROVER, approver);
        usdc.mint(investor, 100_000e6);
        usdc.mint(borrower, 10_000e6);
        vm.stopPrank();
    }

    function terms(bytes32 site, uint8 market, uint128 principal) internal pure returns (Terms memory) {
        return Terms({
            siteId: site,
            market: market,
            capexUsd6: principal * 100 / 85,
            depositUsd6: principal * 15 / 85,
            principalUsd6: principal,
            installmentUsd6: principal / 30,
            aprBps: 1_800,
            tenorEpochs: 36
        });
    }

    function proposeLoan(Terms memory t) internal returns (uint256 id) {
        vm.prank(agent);
        id = guard.propose(K_LOAN, abi.encode(borrower, t), keccak256("card"));
    }

    /// Propose, co-sign if needed, execute: the loan id in the book.
    function openLoan(Terms memory t) internal returns (uint256 loanId) {
        uint256 p = proposeLoan(t);
        if (guard.proposal(p).needsCosign) {
            vm.prank(approver);
            guard.cosign(p);
        }
        loanId = guard.execute(p);
    }

    function admitAndDeposit(uint256 amount) internal {
        vm.prank(agent);
        uint256 p = guard.propose(K_ADMIT, abi.encode(investor, amount), bytes32(0));
        if (guard.proposal(p).needsCosign) {
            vm.prank(approver);
            guard.cosign(p);
        }
        guard.execute(p);
        vm.startPrank(investor);
        usdc.approve(address(pool), amount);
        pool.deposit(amount, investor);
        vm.stopPrank();
    }

    function nextEpoch() internal {
        vm.warp((block.timestamp / EPOCH + 1) * EPOCH + 1);
    }
}
