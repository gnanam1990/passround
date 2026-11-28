// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultBase} from "./VaultBase.sol";
import {PassroundVault} from "../../src/PassroundVault.sol";
import {IPassroundVault} from "../../src/IPassroundVault.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";
import {MockB20, FalseB20} from "../mocks/MockB20.sol";
import {DevToken} from "../../src/dev/DevToken.sol";

/// @notice 03-TEST-PLAN.md "Contract": fund cases.
contract PassroundVaultFundTest is VaultBase {
    function test_fundHappyPath() public {
        IPassroundVault.GiftTerms memory t = terms(2 * SHARE, 3);
        stock.mint(sender, 6 * SHARE);
        vm.startPrank(sender);
        stock.approve(address(vault), 6 * SHARE);
        bytes32 expectedId = keccak256(abi.encode(block.chainid, address(vault), sender, t));
        vm.expectEmit(address(vault));
        emit IPassroundVault.GiftFunded(
            expectedId, sender, address(stock), 2 * SHARE, 3, uint64(block.timestamp), t.expiresAt, t.audience, TELEGRAM
        );
        bytes32 id = vault.fund(t);
        vm.stopPrank();

        assertEq(id, expectedId);
        assertEq(stock.balanceOf(address(vault)), 6 * SHARE);
        assertEq(stock.balanceOf(sender), 0);
        assertEq(vault.openAmount(address(stock)), 6 * SHARE);
        assertEq(vault.senderOpen(sender, address(stock)), 6 * SHARE);
        for (uint16 s = 0; s < 3; s++) {
            assertEq(uint8(vault.slotState(id, s)), uint8(IPassroundVault.SlotState.OPEN));
        }
        assertEq(uint8(vault.slotState(id, 3)), uint8(IPassroundVault.SlotState.NONE));
        assertEq(uint8(vault.slotState(keccak256("nope"), 0)), uint8(IPassroundVault.SlotState.NONE));
        IPassroundVault.Gift memory g = vault.gift(id);
        assertEq(g.sender, sender);
        assertEq(g.openSlots, 3);
        assertEq(g.notBefore, uint64(block.timestamp));
    }

    function test_fundFiftySlots() public {
        bytes32 id = fundAs(sender, terms(SHARE / 2, 50));
        assertEq(vault.openAmount(address(stock)), 25 * uint256(SHARE));
        assertEq(uint8(vault.slotState(id, 49)), uint8(IPassroundVault.SlotState.OPEN));
    }

    function test_fundKeepsAFutureUnlockTime() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.notBefore = uint64(block.timestamp + 1 days);
        t.expiresAt = t.notBefore + 2 hours;
        bytes32 id = fundAs(sender, t);
        assertEq(vault.gift(id).notBefore, t.notBefore);
    }

    function test_fundTreatsAPastUnlockTimeAsNow() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.notBefore = uint64(block.timestamp - 1 days);
        bytes32 id = fundAs(sender, t);
        assertEq(vault.gift(id).notBefore, uint64(block.timestamp));
    }

    function _expectFundRevert(IPassroundVault.GiftTerms memory t, bytes memory err) internal {
        uint256 total = uint256(t.amountPerSlot) * t.slots;
        stock.mint(sender, total);
        vm.startPrank(sender);
        stock.approve(address(vault), total);
        vm.expectRevert(err);
        vault.fund(t);
        vm.stopPrank();
    }

    function test_fundRevertsAbovePerSlotCap() public {
        _expectFundRevert(
            terms(MAX_PER_SLOT + 1, 1),
            abi.encodeWithSelector(IPassroundVault.CapExceeded.selector, bytes32("maxPerSlot"))
        );
    }

    function test_fundRevertsAboveGiftTotalCap() public {
        _expectFundRevert(
            terms(MAX_PER_SLOT, 3),
            abi.encodeWithSelector(IPassroundVault.CapExceeded.selector, bytes32("maxGiftTotal"))
        );
    }

    function test_fundRevertsAboveSenderOpenCap() public {
        IPassroundVault.GiftTerms memory t = terms(MAX_PER_SLOT, 2);
        fundAs(sender, t); // 20 shares open
        t.salt = bytes32(uint256(2));
        fundAs(sender, t); // 40
        t.salt = bytes32(uint256(3));
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.CapExceeded.selector, bytes32("maxSenderOpen")));
    }

    function test_fundRevertsAboveAssetOpenCap() public {
        vm.prank(owner);
        vault.setAssetConfig(address(stock), IPassroundVault.AssetConfig(true, MAX_PER_SLOT, 20e8, 20e8, 30e8));
        fundAs(alice, terms(MAX_PER_SLOT, 2)); // 20
        IPassroundVault.GiftTerms memory t = terms(MAX_PER_SLOT, 1);
        fundAs(bob, t); // 30
        t.salt = bytes32(uint256(9));
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.CapExceeded.selector, bytes32("maxAssetOpen")));
    }

    function test_fundRevertsForAnUnlistedAsset() public {
        MockB20 other = new MockB20("XYZ");
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.asset = address(other);
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.AssetNotEnabled.selector, address(other)));
        vault.fund(t);
    }

    function test_fundRevertsWhenPaused() public {
        vm.prank(owner);
        vault.setFundingPaused(true);
        _expectFundRevert(terms(SHARE, 1), abi.encodeWithSelector(IPassroundVault.FundingIsPaused.selector));
    }

    function test_fundRevertsOnBadSlotCounts() public {
        _expectFundRevert(terms(SHARE, 0), abi.encodeWithSelector(IPassroundVault.InvalidSlots.selector));
        _expectFundRevert(terms(1, 51), abi.encodeWithSelector(IPassroundVault.InvalidSlots.selector));
    }

    function test_fundRevertsOnZeroAmount() public {
        _expectFundRevert(terms(0, 1), abi.encodeWithSelector(IPassroundVault.InvalidAmount.selector));
    }

    function test_fundRevertsOnBadChannel() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.channel = 0;
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.InvalidChannel.selector));
        t.channel = 7;
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.InvalidChannel.selector));
    }

    function test_fundRevertsWhenTheWindowIsTooShort() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.expiresAt = uint64(block.timestamp + 1 hours - 1);
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.InvalidWindow.selector));
        t.notBefore = uint64(block.timestamp + 1 days);
        t.expiresAt = t.notBefore + 1 hours - 1;
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.InvalidWindow.selector));
    }

    function test_fundAcceptsTheExactWindowLimits() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.expiresAt = uint64(block.timestamp + 1 hours);
        fundAs(sender, t);
        t.salt = bytes32(uint256(77));
        t.expiresAt = uint64(block.timestamp + 30 days);
        fundAs(sender, t);
    }

    function test_fundRevertsWhenTheWindowIsTooLong() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.expiresAt = uint64(block.timestamp + 30 days + 1);
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.InvalidWindow.selector));
    }

    function test_fundRevertsOnADuplicateGift() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        bytes32 id = fundAs(sender, t);
        _expectFundRevert(t, abi.encodeWithSelector(IPassroundVault.GiftExists.selector, id));
    }

    function test_sameTermsFromAnotherSenderAreADifferentGift() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        assertTrue(fundAs(alice, t) != fundAs(bob, t));
    }

    function test_fundRevertsOnAFeeOnTransferToken() public {
        stock.setFeeBps(100);
        _expectFundRevert(terms(SHARE, 1), abi.encodeWithSelector(IPassroundVault.TransferAmountMismatch.selector));
    }

    function test_fundRevertsWhenTheTokenReturnsFalse() public {
        FalseB20 bad = new FalseB20();
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](1);
        assets[0] = IPassroundVault.InitialAsset(address(bad), defaultConfig());
        PassroundVault v = new PassroundVault(owner, signer, assets);
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.asset = address(bad);
        bad.mint(sender, SHARE);
        vm.prank(sender);
        vm.expectRevert(IPassroundVault.TransferFailed.selector);
        v.fund(t);
    }

    function test_fundRevertsWithoutAllowance() public {
        stock.mint(sender, SHARE);
        vm.prank(sender);
        vm.expectRevert();
        vault.fund(terms(SHARE, 1));
    }

    function test_fundEmitsTheMessageHash() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        stock.mint(sender, SHARE);
        vm.startPrank(sender);
        stock.approve(address(vault), SHARE);
        vm.expectEmit(address(vault));
        emit IPassroundVault.GiftMessage(keccak256(abi.encode(block.chainid, address(vault), sender, t)), t.messageHash);
        vault.fund(t);
        vm.stopPrank();
    }

    function test_fundPullsWithTheGiftIdAsMemo() public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        bytes32 id = keccak256(abi.encode(block.chainid, address(vault), sender, t));
        stock.mint(sender, SHARE);
        vm.startPrank(sender);
        stock.approve(address(vault), SHARE);
        vm.expectEmit(address(stock));
        emit MockB20.TransferMemo(sender, address(vault), SHARE, id);
        vault.fund(t);
        vm.stopPrank();
    }
}

/// @notice 03-TEST-PLAN.md "Contract": claim cases and the multiplier case.
contract PassroundVaultClaimTest is VaultBase {
    bytes32 internal id;
    bytes32 internal constant ALICE_ID = keccak256("tg:alice");
    bytes32 internal constant BOB_ID = keccak256("tg:bob");

    function setUp() public override {
        super.setUp();
        id = fundDefault(3);
    }

    function test_claimPaysTheRecipient() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 1, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.expectEmit(address(vault));
        emit IPassroundVault.SlotClaimed(id, 1, alice, ALICE_ID);
        vm.expectEmit(address(stock));
        emit MockB20.TransferMemo(address(vault), alice, SHARE, id);
        vm.prank(alice);
        vault.claim(t, sig);
        assertEq(stock.balanceOf(alice), SHARE);
        assertEq(uint8(vault.slotState(id, 1)), uint8(IPassroundVault.SlotState.CLAIMED));
        assertEq(vault.openAmount(address(stock)), 2 * SHARE);
        assertEq(vault.senderOpen(sender, address(stock)), 2 * SHARE);
        assertEq(vault.gift(id).openSlots, 2);
        assertTrue(vault.nonceUsed(t.nonce));
        assertTrue(vault.identityUsed(id, ALICE_ID));
    }

    function test_claimRevertsBeforeUnlock() public {
        IPassroundVault.GiftTerms memory gt = terms(SHARE, 1);
        gt.notBefore = uint64(block.timestamp + 1 days);
        gt.expiresAt = gt.notBefore + 1 days;
        bytes32 later = fundAs(sender, gt);
        PassroundTypes.ClaimTicket memory t = ticket(later, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NotUnlocked.selector, gt.notBefore));
        vault.claim(t, sig);
        vm.warp(gt.notBefore);
        t = ticket(later, 0, alice, ALICE_ID);
        sig = signTicket(t);
        vm.prank(alice);
        vault.claim(t, sig);
    }

    function test_claimRevertsAfterExpiry() public {
        uint64 exp = vault.gift(id).expiresAt;
        vm.warp(exp);
        claimAs(id, 0, alice, ALICE_ID); // the last second still counts
        vm.warp(uint256(exp) + 1);
        PassroundTypes.ClaimTicket memory t = ticket(id, 1, bob, BOB_ID);
        bytes memory sig = signTicket(t);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.GiftExpired.selector, exp));
        vault.claim(t, sig);
    }

    function test_claimRevertsForAWrongSigner() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = sign(0xB0B, ticketDigest(t, block.chainid));
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.BadSignature.selector);
        vault.claim(t, sig);
    }

    function test_claimRevertsForAMalformedSignature() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.BadSignature.selector);
        vault.claim(t, hex"1234");
    }

    function test_claimRevertsForAnExpiredTicket() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.warp(uint256(t.validUntil) + 1);
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.TicketExpired.selector);
        vault.claim(t, sig);
    }

    function test_claimRevertsForAnOverlongTicket() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        t.validUntil = uint64(block.timestamp + 601);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.TicketTooLong.selector);
        vault.claim(t, sig);
    }

    function test_claimRevertsOnAReusedNonce() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vault.claim(t, sig);
        PassroundTypes.ClaimTicket memory t2 = ticket(id, 1, bob, BOB_ID);
        t2.nonce = t.nonce;
        sig = signTicket(t2);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NonceUsed.selector, t.nonce));
        vault.claim(t2, sig);
    }

    function test_oneIdentityClaimsOneSlotPerGift() public {
        claimAs(id, 0, alice, ALICE_ID);
        address aliceSecondAccount = makeAddr("alice2");
        PassroundTypes.ClaimTicket memory t = ticket(id, 1, aliceSecondAccount, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(aliceSecondAccount);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.IdentityUsed.selector, ALICE_ID));
        vault.claim(t, sig);
    }

    function test_theSameIdentityMayClaimAnotherGift() public {
        claimAs(id, 0, alice, ALICE_ID);
        IPassroundVault.GiftTerms memory gt = terms(SHARE, 1);
        gt.salt = bytes32(uint256(42));
        bytes32 other = fundAs(sender, gt);
        claimAs(other, 0, alice, ALICE_ID);
        assertEq(stock.balanceOf(alice), 2 * SHARE);
    }

    function test_claimRevertsWhenCallerIsNotTheRecipient() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(bob);
        vm.expectRevert(IPassroundVault.NotRecipient.selector);
        vault.claim(t, sig);
    }

    function test_policyBlockedRecipientRevertsAndTheSlotStaysOpen() public {
        stock.setBlocked(alice, true);
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockB20.PolicyForbids.selector, alice));
        vault.claim(t, sig);
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.OPEN));
        assertFalse(vault.nonceUsed(t.nonce));
        assertFalse(vault.identityUsed(id, ALICE_ID));
        stock.setBlocked(alice, false);
        vm.prank(alice);
        vault.claim(t, sig); // the same ticket works once the policy allows it
    }

    function test_pausedTokenRevertsAndTheSlotStaysOpen() public {
        bytes32 feature = stock.FEATURE_TRANSFER();
        stock.setPaused(feature, true);
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockB20.FeaturePaused.selector, feature));
        vault.claim(t, sig);
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.OPEN));
        assertEq(vault.openAmount(address(stock)), 3 * SHARE);
    }

    function test_aTicketForOneSlotCannotClaimAnother() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 1, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        t.slot = 2;
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.BadSignature.selector);
        vault.claim(t, sig);
    }

    function test_aTicketSignedForAnotherChainIsRefused() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = sign(signerPk, ticketDigest(t, 84532));
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.BadSignature.selector);
        vault.claim(t, sig);
    }

    function test_claimRevertsForAClaimedOrUnknownSlot() public {
        claimAs(id, 0, alice, ALICE_ID);
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, bob, BOB_ID);
        bytes memory sig = signTicket(t);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(0)));
        vault.claim(t, sig);
        t = ticket(id, 3, bob, BOB_ID);
        sig = signTicket(t);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(3)));
        vault.claim(t, sig);
        bytes32 unknown = keccak256("unknown");
        t = ticket(unknown, 0, bob, BOB_ID);
        sig = signTicket(t);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.UnknownGift.selector, unknown));
        vault.claim(t, sig);
    }

    function test_claimRevertsAfterTheSignerIsRevoked() public {
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(owner);
        vault.revokeSigner();
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.NoActiveSigner.selector);
        vault.claim(t, sig);
    }

    function test_vaultDigestHelpersMatchTheSharedTypes() public view {
        PassroundTypes.ClaimTicket memory t = PassroundTypes.ClaimTicket(id, 1, alice, ALICE_ID, 5, bytes32(0));
        assertEq(vault.ticketDigest(t), ticketDigest(t, block.chainid));
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 1, ALICE_ID);
        assertEq(vault.verdictDigest(v), verdictDigest(v));
        assertEq(vault.domainSeparator(), PassroundTypes.domainSeparator(block.chainid, address(vault)));
    }

    function test_multiplierChangeMidEscrowNeverChangesRawAmounts() public {
        stock.setUiMultiplier(1.5e18);
        claimAs(id, 0, alice, ALICE_ID);
        stock.setUiMultiplier(0.25e18);
        claimAs(id, 1, bob, BOB_ID);
        assertEq(stock.balanceOf(alice), SHARE);
        assertEq(stock.balanceOf(bob), SHARE);
        assertEq(stock.balanceOf(address(vault)), SHARE);
        assertEq(vault.openAmount(address(stock)), SHARE);
    }
}

/// @notice 03-TEST-PLAN.md "Contract": refundIneligible, refundExpired and cancel cases.
contract PassroundVaultRefundTest is VaultBase {
    bytes32 internal id;
    bytes32 internal constant ALICE_ID = keccak256("tg:alice");

    function setUp() public override {
        super.setUp();
        id = fundDefault(3);
    }

    function test_refundIneligiblePaysTheSender() public {
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 2, ALICE_ID);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.expectEmit(address(vault));
        emit IPassroundVault.SlotRefunded(id, 2, IPassroundVault.SlotState.REFUNDED_INELIGIBLE, sender);
        vm.prank(stranger); // anyone may submit
        vault.refundIneligible(v, sig);
        assertEq(stock.balanceOf(sender), SHARE);
        assertEq(uint8(vault.slotState(id, 2)), uint8(IPassroundVault.SlotState.REFUNDED_INELIGIBLE));
        assertEq(vault.openAmount(address(stock)), 2 * SHARE);
        assertTrue(vault.identityUsed(id, ALICE_ID));
    }

    function test_anIneligibleIdentityCannotClaimLater() public {
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 2, ALICE_ID);
        vault.refundIneligible(v, sign(signerPk, verdictDigest(v)));
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, ALICE_ID);
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.IdentityUsed.selector, ALICE_ID));
        vault.claim(t, sig);
    }

    function test_refundIneligibleRevertsForARevokedSigner() public {
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 0, ALICE_ID);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.prank(owner);
        vault.revokeSigner();
        vm.expectRevert(IPassroundVault.NoActiveSigner.selector);
        vault.refundIneligible(v, sig);
    }

    function test_refundIneligibleRevertsForAReplacedSigner() public {
        vm.prank(owner);
        vault.proposeSigner(vm.addr(0xC0FFEE));
        vm.warp(block.timestamp + 2 days);
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 0, ALICE_ID);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.expectRevert(IPassroundVault.BadSignature.selector);
        vault.refundIneligible(v, sig);
        vault.refundIneligible(v, sign(0xC0FFEE, verdictDigest(v)));
    }

    function test_refundIneligibleRevertsWhenTheSlotIsNotOpen() public {
        claimAs(id, 0, alice, keccak256("tg:other"));
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 0, ALICE_ID);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(0)));
        vault.refundIneligible(v, sig);
    }

    function test_refundIneligibleRevertsForAnIdentityThatAlreadyClaimed() public {
        claimAs(id, 0, alice, ALICE_ID);
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 1, ALICE_ID);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.IdentityUsed.selector, ALICE_ID));
        vault.refundIneligible(v, sig);
    }

    function test_refundIneligibleRevertsForAZeroReasonOrFutureVerdict() public {
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 0, ALICE_ID);
        v.reason = bytes32(0);
        bytes memory sig = sign(signerPk, verdictDigest(v));
        vm.expectRevert(IPassroundVault.InvalidVerdict.selector);
        vault.refundIneligible(v, sig);
        v = verdict(id, 0, ALICE_ID);
        v.issuedAt = uint64(block.timestamp + 1);
        sig = sign(signerPk, verdictDigest(v));
        vm.expectRevert(IPassroundVault.InvalidVerdict.selector);
        vault.refundIneligible(v, sig);
    }

    function test_refundExpiredOnlyAfterExpiry() public {
        uint64 exp = vault.gift(id).expiresAt;
        vm.warp(exp);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NotExpired.selector, exp));
        vault.refundExpired(id, one(0));
        vm.warp(uint256(exp) + 1);
        vm.expectEmit(address(vault));
        emit IPassroundVault.SlotRefunded(id, 0, IPassroundVault.SlotState.REFUNDED_EXPIRED, sender);
        vm.prank(stranger);
        vault.refundExpired(id, one(0));
        assertEq(stock.balanceOf(sender), SHARE);
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.REFUNDED_EXPIRED));
    }

    function test_refundExpiredPaysSeveralSlotsInOneTransfer() public {
        claimAs(id, 1, alice, ALICE_ID);
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        vault.refundExpired(id, two(0, 2));
        assertEq(stock.balanceOf(sender), 2 * SHARE);
        assertEq(vault.openAmount(address(stock)), 0);
        assertEq(vault.senderOpen(sender, address(stock)), 0);
        assertEq(vault.gift(id).openSlots, 0);
    }

    function test_refundExpiredWithOneClosedSlotRevertsAsAWhole() public {
        claimAs(id, 1, alice, ALICE_ID);
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(1)));
        vault.refundExpired(id, two(0, 1));
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.OPEN));
    }

    function test_refundExpiredRevertsOnADuplicateOrEmptyList() public {
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(0)));
        vault.refundExpired(id, two(0, 0));
        vm.expectRevert(IPassroundVault.NoSlots.selector);
        vault.refundExpired(id, new uint16[](0));
    }

    function test_refundExpiredWorksWhenPausedAndRevoked() public {
        vm.startPrank(owner);
        vault.setFundingPaused(true);
        vault.revokeSigner();
        vm.stopPrank();
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        vault.refundExpired(id, two(0, 1));
        assertEq(stock.balanceOf(sender), 2 * SHARE);
    }

    function test_aRefundBlockedByTokenPolicyRevertsAndCanBeRetried() public {
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        stock.setBlocked(sender, true);
        vm.expectRevert(abi.encodeWithSelector(MockB20.PolicyForbids.selector, sender));
        vault.refundExpired(id, one(0));
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.OPEN));
        stock.setBlocked(sender, false);
        vault.refundExpired(id, one(0));
    }

    function test_cancelOnlyBySender() public {
        vm.prank(stranger);
        vm.expectRevert(IPassroundVault.NotSender.selector);
        vault.cancel(id, one(0));
        vm.expectEmit(address(vault));
        emit IPassroundVault.SlotRefunded(id, 0, IPassroundVault.SlotState.CANCELLED, sender);
        vm.prank(sender);
        vault.cancel(id, two(0, 2));
        assertEq(stock.balanceOf(sender), 2 * SHARE);
        assertEq(uint8(vault.slotState(id, 0)), uint8(IPassroundVault.SlotState.CANCELLED));
        assertEq(uint8(vault.slotState(id, 2)), uint8(IPassroundVault.SlotState.CANCELLED));
    }

    function test_cancelOnlyOpenSlots() public {
        claimAs(id, 0, alice, ALICE_ID);
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(0)));
        vault.cancel(id, one(0));
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.SlotNotOpen.selector, id, uint16(9)));
        vault.cancel(id, one(9));
    }

    function test_cancelWorksBeforeUnlockAfterExpiryAndWhenPausedAndRevoked() public {
        vm.startPrank(owner);
        vault.setFundingPaused(true);
        vault.revokeSigner();
        vm.stopPrank();
        vm.prank(sender);
        vault.cancel(id, one(0));
        vm.warp(uint256(vault.gift(id).expiresAt) + 100);
        vm.prank(sender);
        vault.cancel(id, one(1));
        assertEq(stock.balanceOf(sender), 2 * SHARE);
    }

    function test_cancelUnknownGiftReverts() public {
        bytes32 unknown = keccak256("unknown");
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.UnknownGift.selector, unknown));
        vault.cancel(unknown, one(0));
    }
}

/// @notice Random amounts, slot counts and times (DoD: at least 10,000 runs).
contract PassroundVaultFuzzTest is VaultBase {
    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_fundThenSettleEverySlot(uint96 perSlot, uint16 slots, uint32 delay, uint32 window, uint8 mode)
        public
    {
        slots = uint16(bound(slots, 1, 50));
        uint256 maxPer = MAX_GIFT_TOTAL / slots < MAX_PER_SLOT ? MAX_GIFT_TOTAL / slots : MAX_PER_SLOT;
        perSlot = uint96(bound(perSlot, 1, maxPer));
        delay = uint32(bound(delay, 0, 60 days));
        window = uint32(bound(window, 1 hours, 30 days));
        IPassroundVault.GiftTerms memory t = terms(perSlot, slots);
        t.notBefore = delay == 0 ? 0 : uint64(block.timestamp + delay);
        t.expiresAt = uint64(block.timestamp + delay + window);
        bytes32 id = fundAs(sender, t);
        uint256 total = uint256(perSlot) * slots;
        assertEq(stock.balanceOf(address(vault)), total);

        vm.warp(block.timestamp + delay);
        uint256 claimed;
        for (uint16 s = 0; s < slots; s++) {
            uint256 action = uint256(keccak256(abi.encode(mode, s))) % 3;
            if (action == 0) {
                claimAs(id, s, address(uint160(0x1000 + s)), keccak256(abi.encode("id", s)));
                claimed += perSlot;
            } else if (action == 1) {
                vm.prank(sender);
                vault.cancel(id, one(s));
            }
        }
        vm.warp(uint256(t.expiresAt) + 1);
        for (uint16 s = 0; s < slots; s++) {
            if (vault.slotState(id, s) == IPassroundVault.SlotState.OPEN) vault.refundExpired(id, one(s));
        }
        assertEq(stock.balanceOf(address(vault)), 0);
        assertEq(stock.balanceOf(sender), total - claimed);
        assertEq(vault.openAmount(address(stock)), 0);
        assertEq(vault.senderOpen(sender, address(stock)), 0);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_claimOutsideTheWindowReverts(uint32 early, uint32 late) public {
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.notBefore = uint64(block.timestamp + 1 days);
        t.expiresAt = t.notBefore + 1 days;
        bytes32 id = fundAs(sender, t);
        vm.warp(uint256(t.notBefore) - bound(early, 1, 1 days));
        PassroundTypes.ClaimTicket memory tk = ticket(id, 0, alice, keccak256("a"));
        bytes memory sig = signTicket(tk);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NotUnlocked.selector, t.notBefore));
        vault.claim(tk, sig);
        vm.warp(uint256(t.expiresAt) + bound(late, 1, 365 days));
        tk = ticket(id, 0, alice, keccak256("a"));
        sig = signTicket(tk);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.GiftExpired.selector, t.expiresAt));
        vault.claim(tk, sig);
    }
}

/// @notice The local chain uses DevToken; it must work with the vault through the same memo path.
contract PassroundVaultDevTokenTest is VaultBase {
    function test_devTokenWorksWithTheVault() public {
        DevToken dev = new DevToken();
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](1);
        assets[0] = IPassroundVault.InitialAsset(address(dev), defaultConfig());
        PassroundVault v = new PassroundVault(owner, signer, assets);
        IPassroundVault.GiftTerms memory t = terms(SHARE, 2);
        t.asset = address(dev);
        dev.mint(sender, 2 * SHARE);
        vm.startPrank(sender);
        dev.approve(address(v), 2 * SHARE);
        bytes32 id = v.fund(t);
        v.cancel(id, one(1));
        vm.stopPrank();
        PassroundTypes.ClaimTicket memory tk = ticket(id, 0, alice, keccak256("a"));
        bytes memory sig = sign(signerPk, v.ticketDigest(tk));
        vm.prank(alice);
        v.claim(tk, sig);
        assertEq(dev.balanceOf(alice), SHARE);
        assertEq(dev.balanceOf(sender), SHARE);
        assertEq(dev.balanceOf(address(v)), 0);
    }
}
