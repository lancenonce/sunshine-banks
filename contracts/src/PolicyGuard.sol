// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IAgreementBook, ISunshinePool, Terms} from "./Interfaces.sol";
import {Roles} from "./Roles.sol";

/// @notice Every agent action goes through here (spec §6.2–6.3). The AGENT key proposes; hard caps
/// revert outright; anything above the co-sign thresholds waits for a human APPROVER; then anyone
/// may execute. The agent can never change caps or roles, and a paused guard accepts nothing.
contract PolicyGuard is AccessControl, Pausable {
    bytes32 public constant KIND_AGREEMENT = keccak256("AGREEMENT"); // data: abi.encode(address borrower, Terms)
    bytes32 public constant KIND_ADMIT = keccak256("ADMIT_INVESTOR"); // data: abi.encode(address investor, uint256 capUsd6)

    struct Caps {
        uint128 maxPrincipal; // per agreement
        uint128 maxNewPrincipalPerEpoch;
        uint128 maxPerSite;
        uint128 cosignAbovePrincipal;
        uint16 cosignFirstLoansPerMarket;
        uint128 cosignAboveDeposit; // investor allowance
    }

    enum Status {
        None,
        AwaitingCosign,
        Ready,
        Executed,
        Rejected
    }

    struct Proposal {
        bytes32 kind;
        bytes32 reasoningHash; // sha256 of the work card / reasoning the agent stored off chain
        address proposer;
        uint64 createdAt;
        bool needsCosign;
        address cosigner;
        Status status;
        bytes data;
    }

    IAgreementBook public immutable book;
    ISunshinePool public immutable pool;
    uint64 public immutable epochSeconds;
    Caps public caps;

    uint256 public proposalCount;
    mapping(uint256 => Proposal) internal _proposals;
    mapping(uint64 => uint256) public newPrincipalInEpoch;
    mapping(bytes32 => uint256) public siteExposure; // principal ever lent to the site (not reduced by repayment in this demo)
    mapping(uint8 => uint256) public loansInMarket;

    event Proposed(uint256 indexed id, bytes32 indexed kind, bytes32 reasoningHash, bool needsCosign);
    event Cosigned(uint256 indexed id, address indexed approver);
    event Rejected(uint256 indexed id, address indexed approver);
    event Executed(uint256 indexed id, bytes32 indexed kind, uint256 result);
    event CapsChanged(Caps caps);

    error CapExceeded(string cap, uint256 value, uint256 limit);
    error UnknownKind(bytes32 kind);
    error WrongStatus(uint256 id, Status status);
    error OwnProposal();
    error NeedsCosign(uint256 id);

    constructor(IAgreementBook book_, ISunshinePool pool_, uint64 epochSeconds_, address admin) {
        require(epochSeconds_ > 0, "epoch");
        book = book_;
        pool = pool_;
        epochSeconds = epochSeconds_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _setCaps(
            Caps({
                maxPrincipal: 5_000e6,
                maxNewPrincipalPerEpoch: 25_000e6,
                maxPerSite: 10_000e6,
                cosignAbovePrincipal: 2_000e6,
                cosignFirstLoansPerMarket: 5,
                cosignAboveDeposit: 25_000e6
            })
        );
    }

    function currentEpoch() public view returns (uint64) {
        return uint64(block.timestamp / epochSeconds);
    }

    function proposal(uint256 id) external view returns (Proposal memory) {
        return _proposals[id];
    }

    // ---- admin (never the agent) ----

    function setCaps(Caps calldata c) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setCaps(c);
    }

    /// Admin or a human approver can stop the agent at once; either can resume.
    function pause() external {
        _checkAdminOrApprover();
        _pause();
    }

    function unpause() external {
        _checkAdminOrApprover();
        _unpause();
    }

    // ---- agent ----

    function propose(bytes32 kind, bytes calldata data, bytes32 reasoningHash)
        external
        onlyRole(Roles.AGENT)
        whenNotPaused
        returns (uint256 id)
    {
        bool needs = _check(kind, data);
        id = ++proposalCount;
        _proposals[id] = Proposal({
            kind: kind,
            reasoningHash: reasoningHash,
            proposer: msg.sender,
            createdAt: uint64(block.timestamp),
            needsCosign: needs,
            cosigner: address(0),
            status: needs ? Status.AwaitingCosign : Status.Ready,
            data: data
        });
        emit Proposed(id, kind, reasoningHash, needs);
    }

    // ---- approver ----

    function cosign(uint256 id) external onlyRole(Roles.APPROVER) whenNotPaused {
        Proposal storage p = _proposals[id];
        if (p.status != Status.AwaitingCosign) revert WrongStatus(id, p.status);
        if (p.proposer == msg.sender) revert OwnProposal();
        p.cosigner = msg.sender;
        p.status = Status.Ready;
        emit Cosigned(id, msg.sender);
    }

    function reject(uint256 id) external onlyRole(Roles.APPROVER) {
        Proposal storage p = _proposals[id];
        if (p.status != Status.AwaitingCosign && p.status != Status.Ready) revert WrongStatus(id, p.status);
        p.status = Status.Rejected;
        emit Rejected(id, msg.sender);
    }

    // ---- anyone ----

    /// Carry out a ready proposal. Caps are checked again, since other loans may have used them up.
    function execute(uint256 id) external whenNotPaused returns (uint256 result) {
        Proposal storage p = _proposals[id];
        if (p.status != Status.Ready) revert WrongStatus(id, p.status);
        if (_check(p.kind, p.data) && p.cosigner == address(0)) revert NeedsCosign(id);
        p.status = Status.Executed;
        if (p.kind == KIND_AGREEMENT) {
            (address borrower, Terms memory t) = abi.decode(p.data, (address, Terms));
            newPrincipalInEpoch[currentEpoch()] += t.principalUsd6;
            siteExposure[t.siteId] += t.principalUsd6;
            loansInMarket[t.market] += 1;
            result = book.create(borrower, t);
        } else {
            (address investor, uint256 cap) = abi.decode(p.data, (address, uint256));
            pool.admit(investor, cap);
            result = cap;
        }
        emit Executed(id, p.kind, result);
    }

    // ---- internals ----

    /// Reverts if a hard cap is broken; returns whether a human must co-sign.
    function _check(bytes32 kind, bytes memory data) internal view returns (bool needsCosign) {
        Caps memory c = caps;
        if (kind == KIND_AGREEMENT) {
            (, Terms memory t) = abi.decode(data, (address, Terms));
            uint256 p = t.principalUsd6;
            if (p > c.maxPrincipal) revert CapExceeded("principal", p, c.maxPrincipal);
            uint256 epochTotal = newPrincipalInEpoch[currentEpoch()] + p;
            if (epochTotal > c.maxNewPrincipalPerEpoch) {
                revert CapExceeded("epoch", epochTotal, c.maxNewPrincipalPerEpoch);
            }
            uint256 site = siteExposure[t.siteId] + p;
            if (site > c.maxPerSite) revert CapExceeded("site", site, c.maxPerSite);
            return p > c.cosignAbovePrincipal || loansInMarket[t.market] < c.cosignFirstLoansPerMarket;
        }
        if (kind == KIND_ADMIT) {
            (address investor, uint256 cap) = abi.decode(data, (address, uint256));
            require(investor != address(0) && cap > 0, "admit");
            return cap > c.cosignAboveDeposit;
        }
        revert UnknownKind(kind);
    }

    function _setCaps(Caps memory c) internal {
        caps = c;
        emit CapsChanged(c);
    }

    function _checkAdminOrApprover() internal view {
        require(hasRole(DEFAULT_ADMIN_ROLE, msg.sender) || hasRole(Roles.APPROVER, msg.sender), "admin or approver");
    }
}
