// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {DeployBase} from "../script/DeployBase.s.sol";
import {PassroundVault} from "../src/PassroundVault.sol";
import {SponsorPaymaster} from "../src/dev/SponsorPaymaster.sol";
import {PasskeyAccountFactory} from "../src/dev/PasskeyAccountFactory.sol";
import {MockB20} from "./mocks/MockB20.sol";

/// @notice M04 deploy script: chain-id checks, wiring, and the deployment JSON, on a simulated Base Sepolia.
contract DeployBaseTest is Test {
    address internal constant ENTRYPOINT_V08 = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;
    DeployBase internal script;
    MockB20 internal stock;

    function setUp() public {
        vm.chainId(84532);
        EntryPoint ep = new EntryPoint();
        vm.etch(ENTRYPOINT_V08, address(ep).code);
        stock = new MockB20("PRTST");
        script = new DeployBase();
        vm.deal(address(script), 1 ether);
    }

    function cfg() internal returns (DeployBase.Config memory c) {
        c.stock = address(stock);
        c.stockSymbol = "PRTST";
        c.vaultOwner = makeAddr("owner");
        c.complianceSigner = makeAddr("signer");
        c.relayer = makeAddr("relayer");
        c.caps = script.testnetCaps();
        c.paymasterDeposit = 0.01 ether;
    }

    function test_deploysAndWiresTheStack() public {
        DeployBase.Config memory c = cfg();
        DeployBase.Deployed memory d = script.deploy(c);
        PassroundVault vault = PassroundVault(d.vault);
        assertEq(vault.owner(), c.vaultOwner);
        assertEq(vault.currentSigner(), c.complianceSigner);
        assertTrue(vault.assetConfig(address(stock)).enabled);
        assertEq(vault.assetConfig(address(stock)).maxPerSlot, 1e8);
        SponsorPaymaster pm = SponsorPaymaster(payable(d.paymaster));
        assertTrue(pm.bundlers(c.relayer));
        assertTrue(pm.callTargets(d.vault));
        assertTrue(pm.approveTokens(address(stock)));
        assertEq(pm.getDeposit(), 0.01 ether);
        assertEq(pm.pendingOwner(), c.relayer); // D-44: the relayer accepts ownership in the integration step
        assertEq(address(PasskeyAccountFactory(d.factory).entryPoint()), ENTRYPOINT_V08);
    }

    function test_refusesAnyChainButBase() public {
        DeployBase.Config memory c = cfg();
        vm.chainId(31337);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.WrongChain.selector, 31337));
        script.check(c);
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.WrongChain.selector, 1));
        script.check(c);
    }

    function test_mainnetNeedsTheReleaseFlag() public {
        DeployBase.Config memory c = cfg();
        vm.chainId(8453);
        vm.expectRevert(DeployBase.MainnetNotAuthorized.selector);
        script.check(c);
        c.mainnetAuthorized = true;
        script.check(c);
    }

    function test_refusesWithoutTheEntryPointOrTheStock() public {
        DeployBase.Config memory c = cfg();
        c.stock = makeAddr("noCode");
        vm.expectRevert(abi.encodeWithSelector(DeployBase.NoStockCode.selector, c.stock));
        script.check(c);
        DeployBase.Config memory good = cfg();
        vm.etch(ENTRYPOINT_V08, "");
        vm.expectRevert(DeployBase.NoEntryPoint.selector);
        script.check(good);
    }

    function test_refusesZeroRoles() public {
        DeployBase.Config memory c = cfg();
        c.vaultOwner = address(0);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.ZeroAddress.selector, "VAULT_OWNER"));
        script.check(c);
        c = cfg();
        c.complianceSigner = address(0);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.ZeroAddress.selector, "COMPLIANCE_SIGNER"));
        script.check(c);
        c = cfg();
        c.relayer = address(0);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.ZeroAddress.selector, "RELAYER_ADDRESS"));
        script.check(c);
    }

    function test_writesTheDeploymentDocument() public {
        DeployBase.Config memory c = cfg();
        DeployBase.Deployed memory d = script.deploy(c);
        string memory json = script.toJson(c, d, 1795000000);
        assertEq(vm.parseJsonUint(json, ".chainId"), 84532);
        assertEq(vm.parseJsonString(json, ".network"), "base-sepolia");
        assertEq(vm.parseJsonAddress(json, ".entryPoint"), ENTRYPOINT_V08);
        assertEq(vm.parseJsonAddress(json, ".vault"), d.vault);
        assertEq(vm.parseJsonAddress(json, ".paymaster"), d.paymaster);
        assertEq(vm.parseJsonAddress(json, ".factory"), d.factory);
        assertEq(vm.parseJsonAddress(json, ".assets[0].address"), address(stock));
        assertEq(vm.parseJsonString(json, ".assets[0].symbol"), "PRTST");
        assertEq(vm.parseJsonString(json, ".deployedAt"), "2026-11-18T11:06:40Z");
    }

    function test_isoUtc() public view {
        assertEq(script.isoUtc(0), "1970-01-01T00:00:00Z");
        assertEq(script.isoUtc(951782400), "2000-02-29T00:00:00Z");
        assertEq(script.isoUtc(1795000000), "2026-11-18T11:06:40Z");
        assertEq(script.isoUtc(4107542399), "2100-02-28T23:59:59Z");
    }
}
