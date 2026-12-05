// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SunshinePool} from "../src/SunshinePool.sol";
import {AgreementBook} from "../src/AgreementBook.sol";
import {PolicyGuard} from "../src/PolicyGuard.sol";
import {DecisionLog} from "../src/DecisionLog.sol";
import {IAgreementBook, ISunshinePool} from "../src/Interfaces.sol";
import {Roles} from "../src/Roles.sol";

/// @notice Deploys the slim set to a local Anvil and writes deployments/anvil.json for the API.
///   anvil                                   (in one terminal)
///   pnpm deploy:anvil                       (from the repo root)
/// Uses Anvil's public test mnemonic, one account per role, so no real key is ever involved.
/// A fresh Anvil gives the same addresses every time (same deployer, same nonces).
contract Deploy is Script {
    string constant MNEMONIC = "test test test test test test test test test test test junk";

    // Anvil account index for each role.
    uint32 constant ADMIN = 0; // deployer: grants roles, sets caps
    uint32 constant AGENT = 1; // sunshine-api: proposes, records decisions
    uint32 constant ORACLE = 2; // sunshine-api keeper: posts monthly dues
    uint32 constant INVESTOR = 3; // the investor bot's demo wallet
    uint32 constant APPROVER = 4; // human co-signer (relayed from the Telegram admin group)
    uint32 constant BORROWER_FIRST = 5; // 5, 6, 7: demo borrowers
    uint32 constant SUPPLIER = 8; // receives deposit + principal (escrow cut)
    uint32 constant SEED = 9; // seeds the pool so the first loans can be funded

    uint256 constant SEED_USDC = 20_000e6;

    function key(uint32 i) internal pure returns (uint256) {
        return vm.deriveKey(MNEMONIC, i);
    }

    function addr(uint32 i) internal pure returns (address) {
        return vm.addr(key(i));
    }

    function run() external {
        require(block.chainid == 31337, "Anvil only (Sepolia is cut for the demo)");
        uint64 epochSeconds = uint64(vm.envOr("EPOCH_SECONDS", uint256(60)));

        vm.startBroadcast(key(ADMIN));
        address admin = addr(ADMIN);
        MockUSDC usdc = new MockUSDC(admin);
        SunshinePool pool = new SunshinePool(IERC20(address(usdc)), admin);
        AgreementBook book =
            new AgreementBook(IERC20(address(usdc)), ISunshinePool(address(pool)), addr(SUPPLIER), epochSeconds, admin);
        PolicyGuard guard =
            new PolicyGuard(IAgreementBook(address(book)), ISunshinePool(address(pool)), epochSeconds, admin);
        DecisionLog dlog = new DecisionLog(admin);

        pool.setBook(IAgreementBook(address(book)));
        pool.grantRole(Roles.GUARD, address(guard));
        book.grantRole(Roles.GUARD, address(guard));
        book.grantRole(Roles.ORACLE, addr(ORACLE));
        guard.grantRole(Roles.AGENT, addr(AGENT));
        guard.grantRole(Roles.APPROVER, addr(APPROVER));
        dlog.grantRole(Roles.AGENT, addr(AGENT));

        usdc.mint(addr(INVESTOR), 100_000e6);
        for (uint32 i = BORROWER_FIRST; i < BORROWER_FIRST + 3; i++) {
            usdc.mint(addr(i), 10_000e6);
        }
        usdc.mint(addr(SEED), SEED_USDC);
        vm.stopBroadcast();

        // Seed liquidity goes through the same door as any investor: agent proposes, guard admits.
        vm.startBroadcast(key(AGENT));
        uint256 p = guard.propose(guard.KIND_ADMIT(), abi.encode(addr(SEED), SEED_USDC), bytes32(0));
        guard.execute(p);
        vm.stopBroadcast();
        vm.startBroadcast(key(SEED));
        usdc.approve(address(pool), SEED_USDC);
        pool.deposit(SEED_USDC, addr(SEED));
        vm.stopBroadcast();

        _write(usdc, pool, book, guard, dlog, epochSeconds);
        console2.log("pool NAV (USDC, 6 dp):", pool.totalAssets());
    }

    function _write(
        MockUSDC usdc,
        SunshinePool pool,
        AgreementBook book,
        PolicyGuard guard,
        DecisionLog dlog,
        uint64 epochSeconds
    ) internal {
        string memory c = "contracts";
        vm.serializeAddress(c, "usdc", address(usdc));
        vm.serializeAddress(c, "pool", address(pool));
        vm.serializeAddress(c, "agreementBook", address(book));
        vm.serializeAddress(c, "policyGuard", address(guard));
        string memory contracts = vm.serializeAddress(c, "decisionLog", address(dlog));

        string memory a = "accounts";
        vm.serializeAddress(a, "admin", addr(ADMIN));
        vm.serializeAddress(a, "agent", addr(AGENT));
        vm.serializeAddress(a, "oracle", addr(ORACLE));
        vm.serializeAddress(a, "investor", addr(INVESTOR));
        vm.serializeAddress(a, "approver", addr(APPROVER));
        vm.serializeAddress(a, "supplier", addr(SUPPLIER));
        vm.serializeAddress(a, "seed", addr(SEED));
        address[] memory borrowers = new address[](3);
        for (uint32 i; i < 3; i++) {
            borrowers[i] = addr(BORROWER_FIRST + i);
        }
        string memory accounts = vm.serializeAddress(a, "borrowers", borrowers);

        // Account indexes on the Anvil test mnemonic (the API derives the keys; none are written here).
        string memory k = "keyIndex";
        vm.serializeUint(k, "agent", AGENT);
        vm.serializeUint(k, "oracle", ORACLE);
        string memory keyIndex = vm.serializeUint(k, "approver", APPROVER);

        string memory root = "root";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "epochSeconds", epochSeconds);
        vm.serializeUint(root, "deployedAtBlock", block.number);
        vm.serializeString(root, "contracts", contracts);
        vm.serializeString(root, "accounts", accounts);
        string memory json = vm.serializeString(root, "keyIndex", keyIndex);
        // DEPLOYMENT_OUT lets the API tests deploy to their own Anvil without touching anvil.json.
        string memory out = vm.envOr("DEPLOYMENT_OUT", string("deployments/anvil.json"));
        vm.writeJson(json, out);
        console2.log("wrote", out);
    }
}
