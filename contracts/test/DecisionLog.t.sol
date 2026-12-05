// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {DecisionLog} from "../src/DecisionLog.sol";
import {Roles} from "../src/Roles.sol";

contract DecisionLogTest is Test {
    event Decision(bytes32 indexed kind, bytes32 indexed refHash, bytes32 cardHash, address indexed agent, string ref);

    DecisionLog dlog;
    address admin = makeAddr("admin");
    address agent = makeAddr("agent");

    function setUp() public {
        dlog = new DecisionLog(admin);
        vm.prank(admin);
        dlog.grantRole(Roles.AGENT, agent);
    }

    function test_AgentRecordsACardHash() public {
        bytes32 card = sha256("work card");
        vm.expectEmit(address(dlog));
        emit Decision("QUOTE", keccak256("Q-abuja-001-1"), card, agent, "Q-abuja-001-1");
        vm.prank(agent);
        dlog.record("QUOTE", "Q-abuja-001-1", card);
    }

    function test_OnlyTheAgent() public {
        address x = makeAddr("x");
        vm.prank(x);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, x, Roles.AGENT)
        );
        dlog.record("QUOTE", "Q-1", bytes32(0));
    }
}
