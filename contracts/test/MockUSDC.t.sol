// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Roles} from "../src/Roles.sol";

contract MockUSDCTest is Test {
    MockUSDC usdc;
    address admin = makeAddr("admin");
    address alice = makeAddr("alice");

    function setUp() public {
        usdc = new MockUSDC(admin);
    }

    function test_SixDecimalsAndMintByAdmin() public {
        assertEq(usdc.decimals(), 6);
        vm.prank(admin);
        usdc.mint(alice, 10_000e6);
        assertEq(usdc.balanceOf(alice), 10_000e6);
    }

    function test_NobodyElseMints() public {
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, Roles.MINTER)
        );
        usdc.mint(alice, 1);
    }
}
