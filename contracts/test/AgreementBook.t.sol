// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Base} from "./Base.t.sol";
import {AgreementBook} from "../src/AgreementBook.sol";
import {SunshinePool} from "../src/SunshinePool.sol";
import {Terms} from "../src/Interfaces.sol";
import {Roles} from "../src/Roles.sol";

contract AgreementBookTest is Base {
    Terms t;
    uint256 id;

    function setUp() public override {
        super.setUp();
        admitAndDeposit(10_000e6);
        t = terms("abuja-001", 1, 1_700e6); // $2,000 system, $300 deposit, $56.66 a month
        id = openLoan(t);
    }

    function payIn(uint128 amount) internal {
        address box = book.payBoxOf(id);
        vm.prank(borrower);
        usdc.transfer(box, amount);
        book.settle(id);
    }

    function activate() internal {
        payIn(t.depositUsd6);
    }

    function postDue(uint128 due) internal {
        AgreementBook.Loan memory l = book.loan(id);
        while (book.currentEpoch() <= l.nextDueEpoch) nextEpoch();
        vm.prank(oracle);
        book.postDue(id, l.nextDueEpoch, due, 10_000, 0);
    }

    function test_PayBoxAddressKnownUpFront() public view {
        assertEq(book.loan(id).payBox, book.payBoxOf(id));
        assertTrue(book.payBoxOf(id + 1) != book.payBoxOf(id));
    }

    function test_DepositActivatesFromNextMonthAndPaysTheSupplier() public {
        uint256 navBefore = pool.totalAssets();
        payIn(t.depositUsd6 - 1);
        assertEq(uint8(book.loan(id).status), uint8(AgreementBook.Status.AwaitingDeposit));
        payIn(1);
        AgreementBook.Loan memory l = book.loan(id);
        assertEq(uint8(l.status), uint8(AgreementBook.Status.Active));
        assertEq(l.startEpoch, book.currentEpoch() + 1);
        assertEq(l.outstanding, t.principalUsd6);
        assertEq(usdc.balanceOf(supplier), t.depositUsd6 + t.principalUsd6);
        assertEq(pool.cash(), 10_000e6 - t.principalUsd6);
        assertEq(pool.totalAssets(), navBefore, "lending moves cash into loans; NAV unchanged");
    }

    function test_PaymentsSplitInterestThenPrincipal_AndReachThePool() public {
        activate();
        postDue(t.installmentUsd6);
        uint128 interest = uint128(uint256(t.principalUsd6) * t.aprBps / 120_000);
        uint256 cashBefore = pool.cash();
        payIn(t.installmentUsd6);
        AgreementBook.Loan memory l = book.loan(id);
        assertEq(l.arrears, 0);
        assertEq(l.interestDue, 0);
        assertEq(l.outstanding, t.principalUsd6 - (t.installmentUsd6 - interest));
        assertEq(pool.cash(), cashBefore + t.installmentUsd6);
        assertEq(book.totalOutstanding(), l.outstanding);
        assertGt(pool.totalAssets(), 10_000e6, "interest raises NAV");
    }

    function test_PayingAheadIsUsedWhenTheDueIsPosted() public {
        activate();
        payIn(t.installmentUsd6);
        assertEq(book.loan(id).credit, t.installmentUsd6);
        postDue(t.installmentUsd6 * 8 / 10); // a cloudy month: 80%
        AgreementBook.Loan memory l = book.loan(id);
        assertEq(l.arrears, 0);
        assertEq(l.credit, t.installmentUsd6 - t.installmentUsd6 * 8 / 10);
    }

    function test_LateThenDefaultedThenRecovered() public {
        activate();
        postDue(t.installmentUsd6);
        assertEq(uint8(book.loan(id).status), uint8(AgreementBook.Status.Active), "due this month, not late yet");
        postDue(t.installmentUsd6);
        assertEq(uint8(book.loan(id).status), uint8(AgreementBook.Status.Delinquent));
        postDue(t.installmentUsd6);
        postDue(t.installmentUsd6);
        assertEq(uint8(book.loan(id).status), uint8(AgreementBook.Status.Defaulted));
        assertEq(book.totalOutstanding(), 0, "written off: out of pool NAV");
        assertLt(pool.totalAssets(), 10_000e6);

        payIn(book.loan(id).arrears);
        AgreementBook.Loan memory l = book.loan(id);
        assertEq(uint8(l.status), uint8(AgreementBook.Status.Active));
        assertEq(book.totalOutstanding(), l.outstanding, "back in NAV");
    }

    function test_RepaidInFullRefundsTheRest() public {
        activate();
        postDue(t.installmentUsd6 * 2); // the oracle's ceiling is 2× the instalment
        payIn(t.installmentUsd6 * 2);
        uint256 cashBefore = pool.cash();
        uint256 guardRail;
        while (book.loan(id).status != AgreementBook.Status.Repaid && guardRail++ < 40) {
            postDue(t.installmentUsd6 * 2);
            payIn(t.installmentUsd6 * 2);
        }
        AgreementBook.Loan memory l = book.loan(id);
        assertEq(uint8(l.status), uint8(AgreementBook.Status.Repaid));
        assertEq(l.outstanding, 0);
        assertEq(l.credit, 0);
        assertEq(book.totalOutstanding(), 0);
        assertEq(usdc.balanceOf(address(book)), 0, "nothing stuck in the book: overpayment went back");
        assertGt(pool.cash(), 10_000e6, "the pool got its principal back plus interest");
        assertGt(pool.cash(), cashBefore);
        // Anything sent after that goes straight back.
        uint256 b = usdc.balanceOf(borrower);
        payIn(5e6);
        assertEq(usdc.balanceOf(borrower), b);
    }

    function test_OracleRules() public {
        activate();
        AgreementBook.Loan memory l = book.loan(id);
        vm.prank(oracle);
        vm.expectRevert(abi.encodeWithSelector(AgreementBook.MonthNotOver.selector, l.nextDueEpoch));
        book.postDue(id, l.nextDueEpoch, 1, 10_000, 0);
        nextEpoch();
        nextEpoch();
        vm.startPrank(oracle);
        vm.expectRevert(abi.encodeWithSelector(AgreementBook.OutOfOrder.selector, l.nextDueEpoch, l.nextDueEpoch + 1));
        book.postDue(id, l.nextDueEpoch + 1, 1, 10_000, 0);
        uint128 max = t.installmentUsd6 * 2;
        vm.expectRevert(abi.encodeWithSelector(AgreementBook.DueTooHigh.selector, max + 1, max));
        book.postDue(id, l.nextDueEpoch, max + 1, 10_000, 0);
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, Roles.ORACLE)
        );
        book.postDue(id, l.nextDueEpoch, 1, 10_000, 0);
    }

    function test_CancelRefundsTheDeposit() public {
        payIn(100e6);
        uint256 before = usdc.balanceOf(borrower);
        vm.prank(agent);
        vm.expectRevert("guard or admin");
        book.cancel(id);
        vm.prank(admin);
        book.cancel(id);
        assertEq(usdc.balanceOf(borrower), before + 100e6);
        assertEq(uint8(book.loan(id).status), uint8(AgreementBook.Status.Refunded));
    }

    function test_OneLiveLoanPerSite() public {
        vm.prank(address(guard));
        vm.expectRevert(abi.encodeWithSelector(AgreementBook.SiteHasLoan.selector, t.siteId, id));
        book.create(borrower, t);
    }

    function test_PoolKeepsItsCashReserve() public {
        // $10,000 pool, 10% reserve: a $9,100 loan would leave $900 < $1,000.
        vm.prank(admin);
        guard.setCaps(PolicyGuardCapsLoose.get());
        uint256 big = openLoan(terms("big", 1, 9_100e6));
        Terms memory bt = book.terms(big);
        address box = book.payBoxOf(big);
        vm.prank(borrower);
        usdc.transfer(box, bt.depositUsd6);
        vm.expectRevert(abi.encodeWithSelector(SunshinePool.BelowReserve.selector, 900e6, 1_000e6));
        book.settle(big);
    }

    function test_SharesOnlyGoToAdmittedInvestors() public {
        address stranger = makeAddr("stranger");
        vm.prank(investor);
        vm.expectRevert(abi.encodeWithSelector(SunshinePool.NotAdmitted.selector, stranger));
        pool.transfer(stranger, 1);
        vm.startPrank(stranger);
        usdc.approve(address(pool), 1);
        vm.expectRevert(); // no allowance: ERC4626ExceededMaxDeposit
        pool.deposit(1, stranger);
        vm.stopPrank();
    }

    function test_WithdrawalsLimitedToCash() public {
        activate(); // $1,700 lent out
        assertEq(pool.maxWithdraw(investor), pool.cash());
        uint256 all = pool.cash();
        vm.prank(investor);
        pool.withdraw(all, investor, investor);
        assertEq(pool.cash(), 0);
    }
}

import {PolicyGuard} from "../src/PolicyGuard.sol";

library PolicyGuardCapsLoose {
    function get() internal pure returns (PolicyGuard.Caps memory) {
        return PolicyGuard.Caps(10_000e6, 25_000e6, 10_000e6, 2_000e6, 5, 25_000e6);
    }
}
