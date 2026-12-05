// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAgreementBook, ISunshinePool, Terms} from "./Interfaces.sol";
import {Roles} from "./Roles.sol";

/// @notice A loan's own payment address. Borrowers send plain USDC transfers here (an EIP-681 link
/// or QR works from any wallet); only the book can sweep it, so whatever lands is credited to that
/// loan and nobody has to vouch for who paid. Deployed as cheap clones of one implementation.
contract PayBox {
    using SafeERC20 for IERC20;

    address public immutable book;
    IERC20 public immutable usdc;

    constructor(address book_, IERC20 usdc_) {
        book = book_;
        usdc = usdc_;
    }

    function sweep() external returns (uint256 amount) {
        require(msg.sender == book, "book only");
        amount = usdc.balanceOf(address(this));
        if (amount > 0) usdc.safeTransfer(book, amount);
    }
}

/// @notice Every loan in one contract, by id (spec §6.4, slim). The monthly due is computed by the
/// pricing engine off chain (weather flex, ratchet, FX) and posted here by the ORACLE key with the
/// weather index it used; this contract books payments against it, splits each payment into
/// interest and principal, and moves loans through Active / Delinquent / Defaulted / Repaid.
/// Cut for the demo: escrow milestones (deposit and principal go straight to the supplier),
/// installer sign-off, the ERC-721 receipt, Solidity dueForEpoch.
contract AgreementBook is IAgreementBook, AccessControl {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        AwaitingDeposit,
        Active,
        Delinquent,
        Defaulted,
        Repaid,
        Refunded
    }

    struct Loan {
        address borrower;
        address payBox;
        Status status;
        uint64 startEpoch; // first billing month (the month after the deposit lands)
        uint64 nextDueEpoch; // dues are posted in order, one per month
        uint16 lateEpochs; // consecutive months that closed with an earlier month still unpaid
        uint128 depositPaid;
        uint128 outstanding; // principal still owed
        uint128 interestDue; // accrued interest not yet paid
        uint128 arrears; // posted dues not yet paid
        uint128 credit; // paid ahead of the next due
        uint128 paidTotal;
        uint128 weatherBalance; // as the engine reported it (cloudy-month shortfall to make up)
    }

    /// Late this many months in a row: delinquent (spec: over 30 days) / defaulted (over 90 days).
    uint16 public constant DELINQUENT_AFTER = 1;
    uint16 public constant DEFAULT_AFTER = 3;
    /// Sanity cap on a posted due, as a multiple of the instalment: a compromised oracle key can't
    /// bill a borrower 10×. The engine's own caps are far tighter.
    uint16 public constant MAX_DUE_BPS = 20_000;

    IERC20 public immutable usdc;
    ISunshinePool public immutable pool;
    uint64 public immutable epochSeconds;
    address public immutable payBoxImpl;
    address public supplier;

    uint256 public count;
    uint256 public totalOutstanding; // principal owed on loans that aren't written off; part of pool NAV
    mapping(uint256 => Terms) internal _terms;
    mapping(uint256 => Loan) internal _loans;
    mapping(bytes32 => uint256) public loanOfSite;

    event Created(uint256 indexed id, address indexed borrower, address payBox, bytes32 indexed siteId, Terms terms);
    event DepositReceived(uint256 indexed id, uint128 amount, uint128 totalDeposit);
    event Activated(uint256 indexed id, uint64 startEpoch, uint128 principal);
    event DueComputed(
        uint256 indexed id, uint64 epoch, uint32 wBps, uint128 due, uint128 interest, uint128 weatherBalance
    );
    event PaymentReceived(
        uint256 indexed id, uint128 amount, uint128 toInterest, uint128 toPrincipal, uint128 outstanding
    );
    /// Money arrived from the borrower (after the deposit), before it's applied to any due.
    event Received(uint256 indexed id, uint128 amount, uint128 credit);
    event StatusChanged(uint256 indexed id, Status status);
    event Refunded(uint256 indexed id, address to, uint128 amount);
    event SupplierChanged(address supplier);

    error UnknownLoan(uint256 id);
    error WrongStatus(uint256 id, Status status);
    error OutOfOrder(uint64 expected, uint64 got);
    error MonthNotOver(uint64 epoch);
    error DueTooHigh(uint128 due, uint128 max);
    error SiteHasLoan(bytes32 siteId, uint256 id);

    constructor(IERC20 usdc_, ISunshinePool pool_, address supplier_, uint64 epochSeconds_, address admin) {
        require(epochSeconds_ > 0, "epoch");
        usdc = usdc_;
        pool = pool_;
        supplier = supplier_;
        epochSeconds = epochSeconds_;
        payBoxImpl = address(new PayBox(address(this), usdc_));
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ---- views ----

    function currentEpoch() public view returns (uint64) {
        return uint64(block.timestamp / epochSeconds);
    }

    function terms(uint256 id) external view returns (Terms memory) {
        return _terms[id];
    }

    function loan(uint256 id) external view returns (Loan memory) {
        return _loans[id];
    }

    /// Where loan `id` takes payment (known before creation, so a QR can be shown at once).
    function payBoxOf(uint256 id) public view returns (address) {
        return Clones.predictDeterministicAddress(payBoxImpl, bytes32(id));
    }

    // ---- admin ----

    function setSupplier(address s) external onlyRole(DEFAULT_ADMIN_ROLE) {
        supplier = s;
        emit SupplierChanged(s);
    }

    // ---- guard: open and cancel ----

    function create(address borrower, Terms calldata t) external onlyRole(Roles.GUARD) returns (uint256 id) {
        require(borrower != address(0) && t.principalUsd6 > 0 && t.installmentUsd6 > 0 && t.tenorEpochs > 0, "terms");
        uint256 open = loanOfSite[t.siteId];
        if (open != 0 && _isLive(_loans[open].status)) revert SiteHasLoan(t.siteId, open);
        id = ++count;
        address box = Clones.cloneDeterministic(payBoxImpl, bytes32(id));
        _terms[id] = t;
        Loan storage l = _loans[id];
        l.borrower = borrower;
        l.payBox = box;
        l.status = Status.AwaitingDeposit;
        loanOfSite[t.siteId] = id;
        emit Created(id, borrower, box, t.siteId, t);
        emit StatusChanged(id, Status.AwaitingDeposit);
    }

    /// Before the system ships: give the deposit back (admin or guard).
    function cancel(uint256 id) external {
        require(hasRole(Roles.GUARD, msg.sender) || hasRole(DEFAULT_ADMIN_ROLE, msg.sender), "guard or admin");
        Loan storage l = _get(id);
        if (l.status != Status.AwaitingDeposit) revert WrongStatus(id, l.status);
        l.depositPaid += uint128(PayBox(l.payBox).sweep());
        uint128 back = l.depositPaid;
        l.depositPaid = 0;
        l.status = Status.Refunded;
        if (back > 0) usdc.safeTransfer(l.borrower, back);
        emit Refunded(id, l.borrower, back);
        emit StatusChanged(id, Status.Refunded);
    }

    // ---- anyone: book what arrived ----

    /// Book every USDC sent to the loan's payment address since the last call. Permissionless:
    /// it can only credit money that really arrived, to the loan it was sent to.
    function settle(uint256 id) external {
        Loan storage l = _get(id);
        uint128 amount = uint128(PayBox(l.payBox).sweep());
        if (amount == 0) return;
        Status s = l.status;
        if (s == Status.AwaitingDeposit) {
            Terms storage t = _terms[id];
            l.depositPaid += amount;
            emit DepositReceived(id, amount, l.depositPaid);
            if (l.depositPaid < t.depositUsd6) return;
            uint128 extra = l.depositPaid - t.depositUsd6;
            _activate(id, l, t);
            if (extra > 0) _pay(id, l, extra);
        } else if (s == Status.Repaid || s == Status.Refunded) {
            usdc.safeTransfer(l.borrower, amount); // nothing owed: send it back
            emit Refunded(id, l.borrower, amount);
        } else {
            _pay(id, l, amount);
        }
    }

    // ---- oracle: the month's due ----

    /// Post the due for a month that has ended, as the pricing engine computed it with weather index W.
    function postDue(uint256 id, uint64 epoch, uint128 dueUsd6, uint32 wBps, uint128 weatherBalanceUsd6)
        external
        onlyRole(Roles.ORACLE)
    {
        Loan storage l = _get(id);
        if (l.status != Status.Active && l.status != Status.Delinquent && l.status != Status.Defaulted) {
            revert WrongStatus(id, l.status);
        }
        if (epoch != l.nextDueEpoch) revert OutOfOrder(l.nextDueEpoch, epoch);
        if (epoch >= currentEpoch()) revert MonthNotOver(epoch);
        uint128 max = uint128(Math.mulDiv(_terms[id].installmentUsd6, MAX_DUE_BPS, 10_000));
        if (dueUsd6 > max) revert DueTooHigh(dueUsd6, max);

        l.lateEpochs = l.arrears > 0 ? l.lateEpochs + 1 : 0;
        uint128 interest = uint128(Math.mulDiv(l.outstanding, _terms[id].aprBps, 120_000)); // a month's interest
        l.interestDue += interest;
        l.arrears += dueUsd6;
        l.weatherBalance = weatherBalanceUsd6;
        l.nextDueEpoch = epoch + 1;
        emit DueComputed(id, epoch, wBps, dueUsd6, interest, weatherBalanceUsd6);
        _applyCredit(id, l);
        _updateStatus(id, l);
    }

    // ---- internals ----

    function _get(uint256 id) internal view returns (Loan storage l) {
        l = _loans[id];
        if (l.status == Status.None) revert UnknownLoan(id);
    }

    function _isLive(Status s) internal pure returns (bool) {
        return s == Status.AwaitingDeposit || s == Status.Active || s == Status.Delinquent || s == Status.Defaulted;
    }

    function _activate(uint256 id, Loan storage l, Terms storage t) internal {
        l.depositPaid = t.depositUsd6;
        l.outstanding = t.principalUsd6;
        l.startEpoch = currentEpoch() + 1;
        l.nextDueEpoch = l.startEpoch;
        l.status = Status.Active;
        usdc.safeTransfer(supplier, t.depositUsd6);
        pool.fund(supplier, t.principalUsd6); // reverts if the pool would drop below its cash reserve
        totalOutstanding += t.principalUsd6;
        emit Activated(id, l.startEpoch, t.principalUsd6);
        emit StatusChanged(id, Status.Active);
    }

    function _pay(uint256 id, Loan storage l, uint128 amount) internal {
        l.credit += amount;
        l.paidTotal += amount;
        emit Received(id, amount, l.credit);
        _applyCredit(id, l);
        _updateStatus(id, l);
    }

    /// Use credit to pay posted dues: interest first, then principal. Payments go to the pool.
    function _applyCredit(uint256 id, Loan storage l) internal {
        uint128 pay = l.credit < l.arrears ? l.credit : l.arrears;
        if (pay == 0) return;
        l.credit -= pay;
        l.arrears -= pay;
        uint128 toInterest = pay < l.interestDue ? pay : l.interestDue;
        l.interestDue -= toInterest;
        uint128 rest = pay - toInterest;
        uint128 toPrincipal = rest < l.outstanding ? rest : l.outstanding;
        l.outstanding -= toPrincipal;
        if (l.status != Status.Defaulted) totalOutstanding -= toPrincipal;
        usdc.safeTransfer(address(pool), pay);
        emit PaymentReceived(id, pay, toInterest, toPrincipal, l.outstanding);
    }

    function _updateStatus(uint256 id, Loan storage l) internal {
        Status before = l.status;
        Status next = before;
        if (l.outstanding == 0 && l.interestDue == 0) {
            next = Status.Repaid;
        } else if (l.arrears == 0) {
            l.lateEpochs = 0;
            next = Status.Active;
        } else if (l.lateEpochs >= DEFAULT_AFTER) {
            next = Status.Defaulted;
        } else if (l.lateEpochs >= DELINQUENT_AFTER && before == Status.Active) {
            next = Status.Delinquent;
        }
        if (next == before) return;
        // A written-off loan leaves pool NAV; a recovered one comes back.
        if (next == Status.Defaulted) totalOutstanding -= l.outstanding;
        if (before == Status.Defaulted) totalOutstanding += l.outstanding;
        l.status = next;
        emit StatusChanged(id, next);
        if (next == Status.Repaid) {
            uint128 left = l.credit;
            l.credit = 0;
            l.arrears = 0;
            if (left > 0) {
                usdc.safeTransfer(l.borrower, left);
                emit Refunded(id, l.borrower, left);
            }
        }
    }
}
