// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {SponsorPaymaster, SponsorGasCaps} from "../src/dev/SponsorPaymaster.sol";
import {IPassroundVault} from "../src/IPassroundVault.sol";
import {PassroundTypes} from "../src/PassroundTypes.sol";

/// @notice M04: the paymaster sponsors only calls to the gift vault and `approve(vault, amount)` on an allowlisted
///         stock, with no ETH value. Everything else is refused, Builder Code suffix or not.
contract SponsorPaymasterPolicyTest is Test {
    SponsorPaymaster internal pm;
    address internal vault = makeAddr("vault");
    address internal stock = makeAddr("stock");
    address internal other = makeAddr("other");
    /// Any trailing bytes stand in for an ERC-8021 Builder Code suffix here.
    bytes internal constant SUFFIX = hex"0b62635f706173737275640b00802180218021802180218021";

    function setUp() public {
        pm = new SponsorPaymaster(IEntryPoint(address(new EntryPoint())), SponsorGasCaps.passroundDefaults());
        pm.setCallTarget(vault, true);
        pm.setApproveToken(stock, true);
    }

    function _single(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(BaseAccount.execute, (target, value, data));
    }

    function _batch(BaseAccount.Call[] memory calls) internal pure returns (bytes memory) {
        return abi.encodeCall(BaseAccount.executeBatch, (calls));
    }

    function _fundBatch(address token, address spender) internal view returns (bytes memory) {
        IPassroundVault.GiftTerms memory t;
        BaseAccount.Call[] memory calls = new BaseAccount.Call[](2);
        calls[0] = BaseAccount.Call(token, 0, abi.encodeCall(IERC20.approve, (spender, 2e8)));
        calls[1] = BaseAccount.Call(vault, 0, abi.encodeCall(IPassroundVault.fund, (t)));
        return _batch(calls);
    }

    function test_approveAndFundBatchIsSponsored() public view {
        assertTrue(pm.callsAllowed(_fundBatch(stock, vault)));
    }

    function test_aBuilderCodeSuffixDoesNotChangeTheVerdict() public view {
        assertTrue(pm.callsAllowed(bytes.concat(_fundBatch(stock, vault), SUFFIX)));
        assertFalse(pm.callsAllowed(bytes.concat(_fundBatch(stock, other), SUFFIX)));
    }

    function test_aSingleVaultCallIsSponsored() public view {
        PassroundTypes.ClaimTicket memory t;
        assertTrue(pm.callsAllowed(_single(vault, 0, abi.encodeCall(IPassroundVault.claim, (t, "")))));
    }

    function test_approveToAnotherSpenderIsRefused() public view {
        assertFalse(pm.callsAllowed(_fundBatch(stock, other)));
    }

    function test_approveOnAnUnlistedTokenIsRefused() public view {
        assertFalse(pm.callsAllowed(_fundBatch(other, vault)));
    }

    function test_otherTokenFunctionsAreRefused() public view {
        assertFalse(pm.callsAllowed(_single(stock, 0, abi.encodeCall(IERC20.transfer, (other, 1)))));
        assertFalse(pm.callsAllowed(_single(stock, 0, abi.encodeCall(IERC20.transferFrom, (other, vault, 1)))));
        assertFalse(pm.callsAllowed(_single(stock, 0, hex"095ea7b3"))); // approve selector, no arguments
    }

    function test_anyOtherTargetIsRefused() public view {
        assertFalse(pm.callsAllowed(_single(other, 0, "")));
        assertFalse(
            pm.callsAllowed(_single(address(pm), 0, abi.encodeCall(SponsorPaymaster.setBundler, (other, true))))
        );
    }

    function test_dirtyUpperBitsInTheSpenderWordAreMasked() public view {
        // approve selector, then a spender word with garbage in its top 12 bytes and an unlisted address below.
        bytes memory data =
            abi.encodePacked(IERC20.approve.selector, bytes12(0xffffffffffffffffffffffff), other, uint256(1));
        assertFalse(pm.callsAllowed(_single(stock, 0, data)));
        bytes memory dirtyVault =
            abi.encodePacked(IERC20.approve.selector, bytes12(0xffffffffffffffffffffffff), vault, uint256(1));
        assertTrue(pm.callsAllowed(_single(stock, 0, dirtyVault)));
    }

    function test_ethValueIsRefused() public view {
        assertFalse(pm.callsAllowed(_single(vault, 1, "")));
    }

    function test_oneBadCallInABatchRefusesTheBatch() public view {
        BaseAccount.Call[] memory calls = new BaseAccount.Call[](2);
        calls[0] = BaseAccount.Call(vault, 0, "");
        calls[1] = BaseAccount.Call(other, 0, "");
        assertFalse(pm.callsAllowed(_batch(calls)));
    }

    function test_unknownOrEmptyCallDataIsRefused() public view {
        assertFalse(pm.callsAllowed(""));
        assertFalse(pm.callsAllowed(hex"deadbeef"));
        assertFalse(pm.callsAllowed(_batch(new BaseAccount.Call[](0))));
    }

    function test_onlyTheOwnerChangesTheAllowlist() public {
        vm.startPrank(other);
        vm.expectRevert();
        pm.setCallTarget(other, true);
        vm.expectRevert();
        pm.setApproveToken(other, true);
        vm.stopPrank();
        pm.setCallTarget(vault, false);
        assertFalse(pm.callsAllowed(_fundBatch(stock, vault)));
    }
}
