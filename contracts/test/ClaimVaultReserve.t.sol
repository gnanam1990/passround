// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ClaimVault} from "../src/ClaimVault.sol";
import {VaultFixture} from "./utils/Fixtures.sol";

/// @notice Reserved payments (DR-0003): funds held for a recipient identity with no wallet yet. Only the
///         sender releases, only to a wallet the registry currently binds to that identity, never after
///         expiry; only the sender is refunded after expiry. The binding signer, operator, relayer or an
///         attacker-bound wallet can never receive the funds without the sender naming that wallet.
contract ClaimVaultReserveTest is VaultFixture {
    bytes32 internal constant RC_NEW = keccak256("recipient-commitment:carol-not-yet-bound");
    uint256 internal constant CAROL_PK = 0xCA401;
    uint96 internal constant AMT = 25e6;

    function _reserveTerms(uint96 amount, uint64 expiresAt) internal returns (ClaimVault.EconomicTerms memory t) {
        t = termsFor(sender, RC_NEW, address(0), ClaimVault.IntentMode.RESERVE, amount, expiresAt);
        t.recipientMappingVersion = 0;
        t.operationDigest = vault.computeOperationDigest(t);
    }

    function _reserve(uint96 amount, uint64 expiresAt) internal returns (bytes32 id) {
        ClaimVault.EconomicTerms memory t = _reserveTerms(amount, expiresAt);
        vm.prank(sender);
        vault.reserve(t);
        return t.operationDigest;
    }

    function test_reserveHoldsFundsWithNoRecipientWallet() public {
        uint256 before = usdc.balanceOf(sender);
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 2 days));
        ClaimVault.Intent memory i = vault.getIntent(id);
        assertEq(uint8(i.status), uint8(ClaimVault.IntentStatus.RESERVED));
        assertEq(uint8(i.mode), uint8(ClaimVault.IntentMode.RESERVE));
        assertEq(i.recipient, address(0));
        assertEq(i.recipientCommitment, RC_NEW);
        assertEq(usdc.balanceOf(sender), before - AMT);
        assertEq(vault.outstandingEscrow(), AMT);
        assertConservation();
    }

    function test_reserveRefusesAWalletOrVersionInTheTerms() public {
        ClaimVault.EconomicTerms memory t = _reserveTerms(AMT, uint64(block.timestamp + 2 days));
        t.recipient = recipient;
        t.operationDigest = vault.computeOperationDigest(t);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.WrongMode.selector);
        vault.reserve(t);
        t = _reserveTerms(AMT, uint64(block.timestamp + 2 days));
        t.recipientMappingVersion = 1;
        t.operationDigest = vault.computeOperationDigest(t);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.WrongMode.selector);
        vault.reserve(t);
    }

    function test_reserveRespectsCapsPauseAndOneEffectPerDigest() public {
        ClaimVault.EconomicTerms memory t = _reserveTerms(MAX_PER_INTENT + 1, uint64(block.timestamp + 2 days));
        vm.prank(sender);
        vm.expectRevert(ClaimVault.PerIntentCapExceeded.selector);
        vault.reserve(t);
        t = _reserveTerms(AMT, uint64(block.timestamp + 2 days));
        vm.prank(sender);
        vault.reserve(t);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.OperationAlreadyUsed.selector);
        vault.reserve(t);
        vm.prank(guardian);
        vault.pauseFunding();
        ClaimVault.EconomicTerms memory t2 = _reserveTerms(AMT, uint64(block.timestamp + 2 days));
        vm.prank(sender);
        vm.expectRevert(ClaimVault.FundingIsPaused.selector);
        vault.reserve(t2);
    }

    function test_onlyTheSenderReleasesToTheCurrentlyBoundWallet() public {
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 2 days));
        address carol = vm.addr(CAROL_PK);
        // Not bound yet: nobody can release.
        vm.prank(sender);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.release(id, carol, 1);
        uint64 v = bind(RC_NEW, carol, CAROL_PK);
        // The bound wallet itself, the binding signer, governance and strangers cannot release.
        address[4] memory notSender = [carol, bindingSigner, vaultGovernance, makeAddr("relayer")];
        for (uint256 k = 0; k < notSender.length; k++) {
            vm.prank(notSender[k]);
            vm.expectRevert(ClaimVault.NotSender.selector);
            vault.release(id, carol, v);
        }
        assertTrue(vault.canRelease(id, carol, v));
        vm.prank(sender);
        vault.release(id, carol, v);
        ClaimVault.Intent memory i = vault.getIntent(id);
        assertEq(uint8(i.status), uint8(ClaimVault.IntentStatus.RELEASED));
        assertEq(i.recipient, carol);
        assertEq(i.recipientMappingVersion, v);
        assertEq(usdc.balanceOf(carol), AMT);
        assertEq(vault.outstandingEscrow(), 0);
        assertConservation();
        // One effect only.
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotReserved.selector);
        vault.release(id, carol, v);
        vm.warp(block.timestamp + 3 days);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.refundExpired(id);
    }

    function test_releaseRejectsAWalletTheRegistryDoesNotBindToThatIdentity() public {
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 2 days));
        address carol = vm.addr(CAROL_PK);
        uint64 v = bind(RC_NEW, carol, CAROL_PK);
        // A wallet bound to a DIFFERENT identity (the fixture's bob) is not this recipient.
        (, uint64 bobVersion,) = registry.bindings(RC);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.release(id, recipient, bobVersion);
        // A stale version of the right identity is refused after a rotation.
        uint64 v2 = bind(RC_NEW, replacement, replacementPk);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.release(id, carol, v);
        vm.prank(sender);
        vault.release(id, replacement, v2);
        assertEq(usdc.balanceOf(replacement), AMT);
    }

    function test_releaseRefusesTheSenderAsRecipientAndClosesAtExpiry() public {
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 1 days));
        uint64 v = bind(RC_NEW, sender, senderPk);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.SelfRelease.selector);
        vault.release(id, sender, v);
        address carol = vm.addr(CAROL_PK);
        uint64 v2 = bind(RC_NEW, carol, CAROL_PK);
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.ReleaseWindowClosed.selector);
        vault.release(id, carol, v2);
        assertFalse(vault.canRelease(id, carol, v2));
    }

    function test_onlyTheSenderIsRefundedAndOnlyAfterExpiry() public {
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 1 days));
        uint256 before = usdc.balanceOf(sender);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotYetExpired.selector);
        vault.refundExpired(id);
        assertFalse(vault.canRefund(id));
        vm.warp(block.timestamp + 1 days + 1);
        assertTrue(vault.canRefund(id));
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(ClaimVault.NotSender.selector);
        vault.refundExpired(id);
        vm.prank(sender);
        vault.refundExpired(id);
        assertEq(usdc.balanceOf(sender), before + AMT);
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.REFUNDED));
        assertConservation();
    }

    function test_reservedFundsCannotBeClaimedOrCancelled() public {
        bytes32 id = _reserve(AMT, uint64(block.timestamp + 2 days));
        address carol = vm.addr(CAROL_PK);
        bind(RC_NEW, carol, CAROL_PK);
        vm.prank(carol);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.claim(id);
        uint64 ce = uint64(block.timestamp + 1 hours);
        bytes memory c = consent(CAROL_PK, id, ce); // computed first: expectRevert applies to the next call
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.cancelByConsent(id, ce, c);
    }

    function test_pauseNeverBlocksReleaseOrRefund() public {
        bytes32 a = _reserve(AMT, uint64(block.timestamp + 1 days));
        bytes32 b = _reserve(AMT, uint64(block.timestamp + 1 days));
        vm.prank(guardian);
        vault.pauseFunding();
        address carol = vm.addr(CAROL_PK);
        uint64 v = bind(RC_NEW, carol, CAROL_PK);
        vm.prank(sender);
        vault.release(a, carol, v);
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(sender);
        vault.refundExpired(b);
        assertConservation();
    }

    function testFuzz_reserveReleaseRefundConserve(uint96 amountSeed, uint32 ttlSeed, bool doRelease) public {
        uint96 amount = uint96(bound(amountSeed, 1, MAX_PER_INTENT));
        uint64 ttl = uint64(bound(ttlSeed, 2, 30 days));
        bytes32 id = _reserve(amount, uint64(block.timestamp) + ttl);
        address carol = vm.addr(CAROL_PK);
        if (doRelease) {
            uint64 v = bind(RC_NEW, carol, CAROL_PK);
            vm.prank(sender);
            vault.release(id, carol, v);
            assertEq(usdc.balanceOf(carol), amount);
        } else {
            vm.warp(block.timestamp + ttl + 1);
            vm.prank(sender);
            vault.refundExpired(id);
        }
        assertEq(vault.outstandingEscrow(), 0);
        assertConservation();
    }
}
