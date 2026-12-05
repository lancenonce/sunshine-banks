// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Base} from "./Base.t.sol";
import {PolicyGuard} from "../src/PolicyGuard.sol";
import {Terms} from "../src/Interfaces.sol";
import {Roles} from "../src/Roles.sol";

contract PolicyGuardTest is Base {
    bytes32 constant SITE = "abuja-001";

    function setUp() public override {
        super.setUp();
        admitAndDeposit(100_000e6);
    }

    /// Use up the first-5-loans-per-market co-sign rule on other sites.
    function seasonMarket(uint8 market) internal {
        for (uint256 i; i < 5; i++) {
            openLoan(terms(keccak256(abi.encode("seed", i)), market, 1_000e6));
        }
        nextEpoch();
    }

    // ---- hard caps: one under passes, one over reverts ----

    function test_PrincipalCap() public {
        proposeLoan(terms(SITE, 1, 5_000e6));
        Terms memory over = terms("other", 1, 5_000e6 + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.CapExceeded.selector, "principal", 5_000e6 + 1, 5_000e6));
        guard.propose(K_LOAN, abi.encode(borrower, over), bytes32(0));
    }

    function test_EpochCap() public {
        // 25,000 this month
        for (uint256 i; i < 5; i++) {
            openLoan(terms(bytes32(i + 1), 0, 5_000e6));
        }
        Terms memory t = terms("sixth", 0, 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.CapExceeded.selector, "epoch", 25_000e6 + 1, 25_000e6));
        guard.propose(K_LOAN, abi.encode(borrower, t), bytes32(0));
        nextEpoch(); // a new month has room again
        proposeLoan(t);
    }

    function test_SiteCap() public {
        uint256 id = openLoan(terms(SITE, 1, 5_000e6));
        vm.prank(admin);
        book.cancel(id); // the site can borrow again, but its exposure stays counted
        nextEpoch();
        openLoan(terms(SITE, 1, 5_000e6)); // 10,000 exactly
        Terms memory t = terms(SITE, 1, 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.CapExceeded.selector, "site", 10_000e6 + 1, 10_000e6));
        guard.propose(K_LOAN, abi.encode(borrower, t), bytes32(0));
    }

    // ---- co-sign rules ----

    function test_FirstFiveLoansInAMarketNeedAHuman() public {
        uint256 p = proposeLoan(terms(SITE, 1, 500e6));
        assertTrue(guard.proposal(p).needsCosign);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.WrongStatus.selector, p, PolicyGuard.Status.AwaitingCosign));
        guard.execute(p);
        vm.prank(approver);
        guard.cosign(p);
        assertEq(guard.execute(p), 1);
    }

    function test_SeasonedMarket_SmallLoanAuto_LargeLoanCosign() public {
        seasonMarket(1);
        uint256 small = proposeLoan(terms(SITE, 1, 2_000e6));
        assertFalse(guard.proposal(small).needsCosign);
        guard.execute(small);
        uint256 large = proposeLoan(terms("big", 1, 2_000e6 + 1));
        assertTrue(guard.proposal(large).needsCosign);
        // Rwanda is still new: even a small loan needs a human.
        assertTrue(guard.proposal(proposeLoan(terms("kigali", 0, 100e6))).needsCosign);
    }

    function test_InvestorAllowanceOver25kNeedsCosign() public {
        vm.startPrank(agent);
        uint256 a = guard.propose(K_ADMIT, abi.encode(makeAddr("x"), 25_000e6), bytes32(0));
        uint256 b = guard.propose(K_ADMIT, abi.encode(makeAddr("y"), 25_000e6 + 1), bytes32(0));
        vm.stopPrank();
        assertFalse(guard.proposal(a).needsCosign);
        assertTrue(guard.proposal(b).needsCosign);
    }

    function test_ApproverCantCosignTheirOwnProposal() public {
        vm.prank(admin);
        guard.grantRole(Roles.AGENT, approver);
        vm.prank(approver);
        uint256 p = guard.propose(K_LOAN, abi.encode(borrower, terms(SITE, 1, 500e6)), bytes32(0));
        vm.prank(approver);
        vm.expectRevert(PolicyGuard.OwnProposal.selector);
        guard.cosign(p);
    }

    function test_RejectedProposalNeverExecutes() public {
        uint256 p = proposeLoan(terms(SITE, 1, 500e6));
        vm.prank(approver);
        guard.reject(p);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.WrongStatus.selector, p, PolicyGuard.Status.Rejected));
        guard.execute(p);
    }

    function test_CapsAreRecheckedAtExecution() public {
        uint256 waiting = proposeLoan(terms("late", 0, 5_000e6)); // fits now, awaits co-sign
        // month's cap used up
        for (uint256 i; i < 5; i++) {
            openLoan(terms(bytes32(i + 1), 0, 5_000e6));
        }
        vm.prank(approver);
        guard.cosign(waiting);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.CapExceeded.selector, "epoch", 30_000e6, 25_000e6));
        guard.execute(waiting);
    }

    // ---- the agent's limits ----

    function test_AgentCannotTouchAdminFunctions() public {
        PolicyGuard.Caps memory loose = PolicyGuard.Caps(
            type(uint128).max, type(uint128).max, type(uint128).max, type(uint128).max, 0, type(uint128).max
        );
        bytes32 adminRole = guard.DEFAULT_ADMIN_ROLE();
        vm.startPrank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, adminRole)
        );
        guard.setCaps(loose);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, adminRole)
        );
        guard.grantRole(Roles.APPROVER, agent);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, Roles.APPROVER)
        );
        guard.cosign(1);
        vm.expectRevert("admin or approver");
        guard.unpause();
        // Nor can it go around the guard to the book or the pool.
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, Roles.GUARD)
        );
        book.create(borrower, terms(SITE, 1, 500e6));
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, agent, Roles.GUARD)
        );
        pool.admit(agent, 1e12);
        vm.stopPrank();
    }

    function test_PauseStopsTheAgent() public {
        uint256 p = proposeLoan(terms(SITE, 1, 500e6));
        vm.prank(approver);
        guard.pause();
        vm.prank(agent);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        guard.propose(K_LOAN, abi.encode(borrower, terms("x", 1, 1e6)), bytes32(0));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        guard.execute(p);
        vm.prank(admin);
        guard.unpause();
        vm.prank(approver);
        guard.cosign(p);
        guard.execute(p);
    }

    function test_UnknownKindReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyGuard.UnknownKind.selector, keccak256("SET_CAPS")));
        guard.propose(keccak256("SET_CAPS"), "", bytes32(0));
    }

    function testFuzz_NeverAboveThePrincipalCap(uint128 p) public {
        p = uint128(bound(p, 1, 1e30)); // the test helper multiplies by 100
        Terms memory t = terms(SITE, 1, p);
        vm.prank(agent);
        if (p > 5_000e6) vm.expectRevert();
        guard.propose(K_LOAN, abi.encode(borrower, t), bytes32(0));
    }
}
