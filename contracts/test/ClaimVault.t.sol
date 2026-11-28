// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ClaimVault} from "../src/ClaimVault.sol";
import {IRecipientBindingRegistry} from "../src/IRecipientBindingRegistry.sol";
import {VaultFixture} from "./utils/Fixtures.sol";
import {FeeOnTransferToken, FalseReturningToken, ReentrantToken} from "./mocks/HostileTokens.sol";

contract ClaimVaultTest is VaultFixture {
    uint96 constant AMT = 250e6;

    function _expiry() internal view returns (uint64) {
        return uint64(block.timestamp + 2 days);
    }

    function _funded() internal returns (bytes32 id, uint64 expiresAt) {
        expiresAt = _expiry();
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.CLAIM, AMT, expiresAt);
        fundClaimAs(sender, t);
        id = t.operationDigest;
    }

    // ------------------------------------------------------------- T-006

    function test_T006_fundClaimOnce_storesExactTermsAndEmitsFundedAndTransfer() public {
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.CLAIM, AMT, _expiry());
        vm.expectEmit(true, true, true, true, address(vault));
        emit ClaimVault.IntentFunded(
            t.operationDigest,
            t.operationDigest,
            sender,
            recipient,
            address(usdc),
            AMT,
            RC,
            t.recipientMappingVersion,
            t.expiresAt,
            1
        );
        vm.expectEmit(true, true, false, true, address(usdc));
        emit IERC20.Transfer(sender, address(vault), AMT);
        fundClaimAs(sender, t);

        ClaimVault.Intent memory i = vault.getIntent(t.operationDigest);
        assertEq(i.sender, sender);
        assertEq(i.recipient, recipient);
        assertEq(i.asset, address(usdc));
        assertEq(i.amount, AMT);
        assertEq(i.recipientCommitment, RC);
        assertEq(i.operationDigest, t.operationDigest);
        assertEq(i.expiresAt, t.expiresAt);
        assertEq(uint8(i.status), uint8(ClaimVault.IntentStatus.FUNDED));
        assertTrue(vault.isOperationUsed(t.operationDigest));
        assertEq(vault.outstandingEscrow(), AMT);
        assertConservation();

        vm.expectRevert(ClaimVault.OperationAlreadyUsed.selector);
        fundClaimAs(sender, t);
    }

    // ------------------------------------------------------------- T-007

    function test_T007_claimOnce_bySotredRecipientWalletOnly() public {
        (bytes32 id,) = _funded();
        uint256 before = usdc.balanceOf(recipient);
        vm.expectEmit(true, true, false, true, address(vault));
        emit ClaimVault.IntentClaimed(id, recipient, AMT);
        vm.prank(recipient);
        vault.claim(id);
        assertEq(usdc.balanceOf(recipient) - before, AMT);
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CLAIMED));
        assertEq(vault.outstandingEscrow(), 0);
        assertConservation();
    }

    // ------------------------------------------------------------- T-008

    function test_T008_rejectReplayUnboundCallerAndCopiedInvitation() public {
        (bytes32 id,) = _funded();
        address attacker = makeAddr("attacker-with-copied-invitation");
        vm.prank(attacker);
        vm.expectRevert(ClaimVault.NotRecipient.selector);
        vault.claim(id);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotRecipient.selector);
        vault.claim(id);

        vm.prank(recipient);
        vault.claim(id);
        uint256 bal = usdc.balanceOf(recipient);
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.claim(id);
        assertEq(usdc.balanceOf(recipient), bal, "no second transfer");
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CLAIMED), "no regression");
    }

    function test_T008_claimHasNoDestinationParameter() public pure {
        assertEq(ClaimVault.claim.selector, bytes4(keccak256("claim(bytes32)")));
    }

    function test_T008_rotationAndRevocationAfterFundingDoNotRedirect() public {
        (bytes32 id,) = _funded();
        bind(RC, replacement, replacementPk); // rotate N -> N+1
        vm.prank(replacement);
        vm.expectRevert(ClaimVault.NotRecipient.selector);
        vault.claim(id);
        revoke(RC); // N+1 -> N+2 inactive
        vm.prank(recipient);
        vault.claim(id); // stored wallet keeps its contract-permitted claim
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CLAIMED));
    }

    function test_T008_unknownIntentRevealsNothing() public {
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.claim(keccak256("guessed"));
    }

    // ------------------------------------------------------------- T-009

    function test_T009_refundOnlyAfterExpiryBySenderOnce() public {
        (bytes32 id, uint64 expiresAt) = _funded();
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotYetExpired.selector);
        vault.refundExpired(id);
        vm.warp(expiresAt);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotYetExpired.selector);
        vault.refundExpired(id);
        vm.warp(uint256(expiresAt) + 1);
        assertTrue(vault.canRefund(id));
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.NotSender.selector);
        vault.refundExpired(id);
        vm.prank(guardian);
        vm.expectRevert(ClaimVault.NotSender.selector);
        vault.refundExpired(id);

        uint256 before = usdc.balanceOf(sender);
        vm.expectEmit(true, true, false, true, address(vault));
        emit ClaimVault.IntentRefunded(id, sender, AMT);
        vm.prank(sender);
        vault.refundExpired(id);
        assertEq(usdc.balanceOf(sender) - before, AMT);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.refundExpired(id);
        assertEq(usdc.balanceOf(sender) - before, AMT, "repeat moves nothing");
        assertConservation();
    }

    function test_claimWindowClosesAfterExpiry() public {
        (bytes32 id, uint64 expiresAt) = _funded();
        vm.warp(expiresAt);
        assertTrue(vault.canClaim(id, recipient));
        vm.warp(uint256(expiresAt) + 1);
        assertFalse(vault.canClaim(id, recipient));
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.ClaimWindowClosed.selector);
        vault.claim(id);
    }

    // ------------------------------------------------------------- T-011

    function test_T011_noCancelOrRefundAfterClaim() public {
        (bytes32 id, uint64 expiresAt) = _funded();
        vm.prank(recipient);
        vault.claim(id);
        bytes memory c = consent(recipientPk, id, expiresAt);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.cancelByConsent(id, expiresAt, c);
        vm.warp(uint256(expiresAt) + 1);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.refundExpired(id);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.refundExpired(id);
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CLAIMED));
        assertEq(vault.totalRefunded(), 0);
        assertConservation();
    }

    // ------------------------------------------------------------- T-040

    function test_T040_cancelByConsent_exactDigestEventTransferAndState() public {
        (bytes32 id, uint64 expiresAt) = _funded();
        uint64 ce = uint64(block.timestamp + 1 hours);
        bytes32 d = vault.cancelConsentDigest(id, ce);
        uint256 before = usdc.balanceOf(sender);
        vm.expectEmit(true, true, false, true, address(vault));
        emit ClaimVault.IntentCancelled(id, sender, d);
        vm.prank(sender);
        vault.cancelByConsent(id, ce, sig(recipientPk, d));
        assertEq(usdc.balanceOf(sender) - before, AMT);
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CANCELLED));
        assertEq(vault.outstandingEscrow(), 0);
        assertConservation();
        expiresAt; // silence
    }

    function test_T040_rejectsSenderOnlyWrongSignerWrongIntentExpiredAndReplay() public {
        (bytes32 id, uint64 expiresAt) = _funded();
        (bytes32 other,) = _funded();
        uint64 ce = uint64(block.timestamp + 1 hours);
        vm.startPrank(sender);
        vm.expectRevert();
        vault.cancelByConsent(id, ce, ""); // sender-only
        bytes memory _c1 = consent(senderPk, id, ce);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, _c1); // sender signs for recipient
        bytes memory _c2 = consent(replacementPk, id, ce);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, _c2); // wrong recipient
        bytes memory _c3 = consent(recipientPk, other, ce);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, _c3); // consent substitution
        bytes memory _c4 = consent(recipientPk, id, ce);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce + 1, _c4); // altered expiry
        vm.stopPrank();
        bytes memory _c5 = consent(recipientPk, id, ce);
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.NotSender.selector);
        vault.cancelByConsent(id, ce, _c5); // only stored sender submits

        vm.warp(uint256(ce) + 1);
        bytes memory _c6 = consent(recipientPk, id, ce);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.ConsentExpired.selector);
        vault.cancelByConsent(id, ce, _c6);

        uint64 ce2 = expiresAt;
        bytes memory good = consent(recipientPk, id, ce2);
        vm.prank(sender);
        vault.cancelByConsent(id, ce2, good);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.cancelByConsent(id, ce2, good); // replay
    }

    function test_T040_wrongChainOrVaultDomainConsentFails() public {
        (bytes32 id,) = _funded();
        uint64 ce = uint64(block.timestamp + 1 hours);
        ClaimVault otherVault = new ClaimVault(
            IRecipientBindingRegistry(address(registry)),
            TENANT,
            address(usdc),
            1e12,
            1e12,
            1e12,
            1 days,
            guardian,
            vaultGovernance
        );
        bytes memory wrongVault = sig(recipientPk, otherVault.cancelConsentDigest(id, ce));
        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        bytes memory wrongChain = sig(recipientPk, vault.cancelConsentDigest(id, ce));
        vm.chainId(chain);
        vm.startPrank(sender);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, wrongVault);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, wrongChain);
        vm.stopPrank();
    }

    function test_T040_expiryBoundaries() public {
        (bytes32 a, uint64 ea) = _funded();
        (bytes32 b, uint64 eb) = _funded();
        (bytes32 c, uint64 ec) = _funded();
        assertEq(ea, eb);
        assertEq(eb, ec);
        uint64 ce = ea + 10;
        vm.warp(uint256(ea) - 1);
        bytes memory _c7 = consent(recipientPk, a, ce);
        vm.prank(sender);
        vault.cancelByConsent(a, ce, _c7);
        vm.warp(ea);
        bytes memory _c8 = consent(recipientPk, b, ce);
        vm.prank(sender);
        vault.cancelByConsent(b, ce, _c8);
        vm.warp(uint256(ea) + 1);
        bytes memory _c9 = consent(recipientPk, c, ce);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.ClaimWindowClosed.selector);
        vault.cancelByConsent(c, ce, _c9);
        vm.prank(sender);
        vault.refundExpired(c); // post-expiry path is refund-only
        assertEq(uint8(vault.getIntent(c).status), uint8(ClaimVault.IntentStatus.REFUNDED));
        assertConservation();
    }

    function test_T040_claimFirstAndRefundFirstRaces() public {
        (bytes32 a, uint64 ea) = _funded();
        bytes memory ca = consent(recipientPk, a, ea);
        vm.prank(recipient);
        vault.claim(a);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.cancelByConsent(a, ea, ca);

        (bytes32 b, uint64 eb) = _funded();
        bytes memory cb = consent(recipientPk, b, eb + 100);
        vm.warp(uint256(eb) + 1);
        vm.prank(sender);
        vault.refundExpired(b);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.cancelByConsent(b, eb + 100, cb);
        assertConservation();
    }

    function test_T040_consentFromStoredWalletSurvivesRotation_replacementFails() public {
        (bytes32 id,) = _funded();
        uint64 ce = uint64(block.timestamp + 1 hours);
        bind(RC, replacement, replacementPk);
        revoke(RC);
        bytes memory _c10 = consent(replacementPk, id, ce);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.InvalidConsent.selector);
        vault.cancelByConsent(id, ce, _c10);
        bytes memory _c11 = consent(recipientPk, id, ce);
        vm.prank(sender);
        vault.cancelByConsent(id, ce, _c11);
        assertEq(uint8(vault.getIntent(id).status), uint8(ClaimVault.IntentStatus.CANCELLED));
    }

    // -------------------------------------------------------- direct path

    function test_T012_payDirectSettlesAtomicallyWithEvents() public {
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        uint256 before = usdc.balanceOf(recipient);
        vm.expectEmit(true, true, true, true, address(vault));
        emit ClaimVault.IntentFunded(
            t.operationDigest,
            t.operationDigest,
            sender,
            recipient,
            address(usdc),
            AMT,
            RC,
            t.recipientMappingVersion,
            t.expiresAt,
            0
        );
        vm.expectEmit(true, true, false, true, address(vault));
        emit ClaimVault.IntentSettled(t.operationDigest, recipient, AMT);
        vm.expectEmit(true, true, false, true, address(usdc));
        emit IERC20.Transfer(sender, recipient, AMT);
        vm.prank(sender);
        vault.payDirect(t);
        assertEq(usdc.balanceOf(recipient) - before, AMT);
        assertEq(usdc.balanceOf(address(vault)), 0, "direct intents hold no residual");
        assertEq(uint8(vault.getIntent(t.operationDigest).status), uint8(ClaimVault.IntentStatus.SETTLED));
        assertConservation();
        vm.prank(sender);
        vm.expectRevert(ClaimVault.OperationAlreadyUsed.selector);
        vault.payDirect(t);
        vm.prank(recipient);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.claim(t.operationDigest);
    }

    function test_directIntentCannotBeRefunded() public {
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        vm.prank(sender);
        vault.payDirect(t);
        vm.warp(uint256(t.expiresAt) + 1);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.NotFunded.selector);
        vault.refundExpired(t.operationDigest);
    }

    // ------------------------------------------- INV-11 mapping freshness

    function test_INV11_staleMappingRejectedForDirectAndClaim() public {
        ClaimVault.EconomicTerms memory d = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        ClaimVault.EconomicTerms memory c = terms(ClaimVault.IntentMode.CLAIM, AMT, _expiry());
        bind(RC, replacement, replacementPk);
        vm.startPrank(sender);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.payDirect(d);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.fundClaim(c);
        vm.stopPrank();
        assertFalse(vault.isOperationUsed(d.operationDigest));
        // A fresh operation bound to the new version and wallet succeeds.
        ClaimVault.EconomicTerms memory fresh =
            termsFor(sender, RC, replacement, ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        vm.prank(sender);
        vault.payDirect(fresh);
    }

    function test_INV11_revokedBindingBlocksFunding() public {
        ClaimVault.EconomicTerms memory c = terms(ClaimVault.IntentMode.CLAIM, AMT, _expiry());
        revoke(RC);
        vm.prank(sender);
        vm.expectRevert(ClaimVault.StaleRecipientBinding.selector);
        vault.fundClaim(c);
    }

    // ----------------------------------------------------- domain checks

    function test_rejectsEveryDomainAndShapeViolation() public {
        ClaimVault.EconomicTerms memory t;
        vm.startPrank(sender);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.version = 2;
        vm.expectRevert(ClaimVault.UnsupportedVersion.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.channelCode = bytes4("WA01");
        vm.expectRevert(ClaimVault.UnsupportedChannel.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.CLAIM, AMT, _expiry());
        vm.expectRevert(ClaimVault.WrongMode.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.amount = AMT + 1; // digest no longer matches
        vm.expectRevert(ClaimVault.DigestMismatch.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.operationDigest = bytes32(0);
        vm.expectRevert(ClaimVault.DigestMismatch.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.chainId = block.chainid + 1;
        t.operationDigest = vault.computeOperationDigest(t);
        vm.expectRevert(ClaimVault.WrongDomain.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.vault = address(0xBEEF);
        t.operationDigest = vault.computeOperationDigest(t);
        vm.expectRevert(ClaimVault.WrongDomain.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.tenantCommitment = keccak256("other-tenant");
        t.operationDigest = vault.computeOperationDigest(t);
        vm.expectRevert(ClaimVault.WrongTenant.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        t.asset = address(0xA55E7);
        t.operationDigest = vault.computeOperationDigest(t);
        vm.expectRevert(ClaimVault.UnsupportedAsset.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, 0, _expiry());
        vm.expectRevert(ClaimVault.ZeroValue.selector);
        vault.payDirect(t);

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, uint64(block.timestamp));
        vm.expectRevert(ClaimVault.CreationExpired.selector);
        vault.payDirect(t);
        vm.stopPrank();

        t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        vm.prank(makeAddr("relayer"));
        vm.expectRevert(ClaimVault.SenderMismatch.selector);
        vault.payDirect(t);
    }

    function test_invalidModeCodeRejectedByAbiDecoding() public {
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        bytes memory data = abi.encodeCall(ClaimVault.payDirect, (t));
        // mode is word 17 of the static tuple (after the 4-byte selector): force code 2.
        uint256 offset = 4 + 17 * 32 + 31;
        data[offset] = bytes1(uint8(2));
        vm.prank(sender);
        (bool ok,) = address(vault).call(data);
        assertFalse(ok, "mode code 2 must be rejected");
    }

    // -------------------------------------------------------------- caps

    function test_perIntentCapBoundary() public {
        vm.startPrank(sender);
        vault.payDirect(terms(ClaimVault.IntentMode.DIRECT, MAX_PER_INTENT, _expiry()));
        ClaimVault.EconomicTerms memory over = terms(ClaimVault.IntentMode.DIRECT, MAX_PER_INTENT + 1, _expiry());
        vm.expectRevert(ClaimVault.PerIntentCapExceeded.selector);
        vault.payDirect(over);
        vm.stopPrank();
    }

    function test_outstandingEscrowCapBoundary_andDecrementRestoresHeadroom() public {
        vm.startPrank(sender);
        vault.fundClaim(terms(ClaimVault.IntentMode.CLAIM, 1_000e6, _expiry()));
        vault.fundClaim(terms(ClaimVault.IntentMode.CLAIM, 1_000e6, _expiry()));
        ClaimVault.EconomicTerms memory last = terms(ClaimVault.IntentMode.CLAIM, 500e6, _expiry());
        vault.fundClaim(last); // exactly at 2,500
        ClaimVault.EconomicTerms memory over = terms(ClaimVault.IntentMode.CLAIM, 1, _expiry());
        vm.expectRevert(ClaimVault.OutstandingCapExceeded.selector);
        vault.fundClaim(over);
        vm.stopPrank();
        vm.prank(recipient);
        vault.claim(last.operationDigest);
        vm.prank(sender);
        vault.fundClaim(over);
        assertEq(vault.outstandingEscrow(), 2_000e6 + 1);
    }

    function test_epochVolumeCapBoundary_andRollover() public {
        vm.startPrank(sender);
        for (uint256 i; i < 4; i++) {
            vault.payDirect(terms(ClaimVault.IntentMode.DIRECT, 1_000e6, uint64(block.timestamp + 10 days)));
        }
        ClaimVault.EconomicTerms memory over = terms(ClaimVault.IntentMode.DIRECT, 1, uint64(block.timestamp + 10 days));
        vm.expectRevert(ClaimVault.EpochCapExceeded.selector);
        vault.payDirect(over);
        vm.warp(block.timestamp + EPOCH);
        vault.payDirect(over);
        vm.stopPrank();
    }

    // ------------------------------------------------------------- pause

    function test_pauseGovernance_guardianNeverUnpauses_andRightsContinue() public {
        (bytes32 claimable, uint64 e1) = _funded();
        (bytes32 cancellable,) = _funded();
        (bytes32 refundable, uint64 e3) = _funded();

        vm.prank(makeAddr("random"));
        vm.expectRevert(ClaimVault.Unauthorized.selector);
        vault.pauseFunding();
        vm.prank(guardian);
        vault.pauseFunding();
        assertTrue(vault.fundingPaused());

        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.CLAIM, AMT, _expiry());
        vm.prank(sender);
        vm.expectRevert(ClaimVault.FundingIsPaused.selector);
        vault.fundClaim(t);
        ClaimVault.EconomicTerms memory d = terms(ClaimVault.IntentMode.DIRECT, AMT, _expiry());
        vm.prank(sender);
        vm.expectRevert(ClaimVault.FundingIsPaused.selector);
        vault.payDirect(d);

        vm.prank(guardian);
        vm.expectRevert(ClaimVault.Unauthorized.selector);
        vault.proposeFundingUnpause();
        vm.prank(guardian);
        vm.expectRevert(ClaimVault.NoPendingUnpause.selector);
        vault.executeFundingUnpause();

        // Existing rights while paused.
        vm.prank(recipient);
        vault.claim(claimable);
        uint64 ce = uint64(block.timestamp + 1 hours);
        bytes memory _c12 = consent(recipientPk, cancellable, ce);
        vm.prank(sender);
        vault.cancelByConsent(cancellable, ce, _c12);
        vm.warp(uint256(e3) + 1);
        vm.prank(sender);
        vault.refundExpired(refundable);
        assertTrue(vault.canClaim(claimable, recipient) == false);
        e1;

        vm.prank(vaultGovernance);
        vault.proposeFundingUnpause();
        uint64 activation = vault.pendingUnpauseActivation();
        assertEq(activation, uint64(block.timestamp) + 24 hours);
        vm.warp(uint256(activation) - 1);
        vm.expectRevert(abi.encodeWithSelector(ClaimVault.UnpauseDelayNotElapsed.selector, activation));
        vault.executeFundingUnpause();
        vm.prank(guardian);
        vault.cancelFundingUnpause();
        vm.warp(activation);
        vm.expectRevert(ClaimVault.NoPendingUnpause.selector);
        vault.executeFundingUnpause();

        vm.prank(vaultGovernance);
        vault.proposeFundingUnpause();
        vm.warp(block.timestamp + 24 hours);
        vm.prank(makeAddr("anyone"));
        vault.executeFundingUnpause();
        assertFalse(vault.fundingPaused());

        vm.prank(vaultGovernance);
        vault.pauseFunding(); // re-pause
        assertTrue(vault.fundingPaused());
        assertConservation();
    }

    function test_repauseClearsPendingUnpause() public {
        vm.prank(guardian);
        vault.pauseFunding();
        vm.prank(vaultGovernance);
        vault.proposeFundingUnpause();
        vm.prank(guardian);
        vault.pauseFunding();
        assertEq(vault.pendingUnpauseActivation(), 0);
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(ClaimVault.NoPendingUnpause.selector);
        vault.executeFundingUnpause();
    }

    function test_proposeUnpauseRequiresPaused() public {
        vm.prank(vaultGovernance);
        vm.expectRevert(ClaimVault.NotPaused.selector);
        vault.proposeFundingUnpause();
    }

    // ----------------------------------------------------- hostile tokens

    function _vaultFor(address token) internal returns (ClaimVault v) {
        v = new ClaimVault(
            IRecipientBindingRegistry(address(registry)),
            TENANT,
            token,
            1e12,
            1e12,
            1e12,
            1 days,
            guardian,
            vaultGovernance
        );
    }

    function _termsOn(ClaimVault v, address token, ClaimVault.IntentMode mode)
        internal
        returns (ClaimVault.EconomicTerms memory t)
    {
        t = terms(mode, AMT, _expiry());
        t.vault = address(v);
        t.asset = token;
        t.operationDigest = v.computeOperationDigest(t);
    }

    function test_feeOnTransferTokenRejected() public {
        FeeOnTransferToken fee = new FeeOnTransferToken();
        ClaimVault v = _vaultFor(address(fee));
        fee.mint(sender, 1e12);
        vm.startPrank(sender);
        fee.approve(address(v), type(uint256).max);
        ClaimVault.EconomicTerms memory c = _termsOn(v, address(fee), ClaimVault.IntentMode.CLAIM);
        vm.expectRevert(ClaimVault.TransferAmountMismatch.selector);
        v.fundClaim(c);
        ClaimVault.EconomicTerms memory d = _termsOn(v, address(fee), ClaimVault.IntentMode.DIRECT);
        vm.expectRevert(ClaimVault.TransferAmountMismatch.selector);
        v.payDirect(d);
        vm.stopPrank();
        assertFalse(v.isOperationUsed(c.operationDigest), "rolled back atomically");
    }

    function test_falseReturningTokenRejected() public {
        FalseReturningToken f = new FalseReturningToken();
        ClaimVault v = _vaultFor(address(f));
        f.mint(sender, 1e12);
        vm.startPrank(sender);
        f.approve(address(v), type(uint256).max);
        ClaimVault.EconomicTerms memory c = _termsOn(v, address(f), ClaimVault.IntentMode.CLAIM);
        v.fundClaim(c);
        vm.stopPrank();
        f.setFail(true);
        vm.prank(recipient);
        vm.expectRevert();
        v.claim(c.operationDigest);
        assertEq(uint8(v.getIntent(c.operationDigest).status), uint8(ClaimVault.IntentStatus.FUNDED));
    }

    function test_reentrancyDuringClaimTransferIsBlocked() public {
        ReentrantToken r = new ReentrantToken();
        ClaimVault v = _vaultFor(address(r));
        r.mint(sender, 1e12);
        vm.startPrank(sender);
        r.approve(address(v), type(uint256).max);
        ClaimVault.EconomicTerms memory c = _termsOn(v, address(r), ClaimVault.IntentMode.CLAIM);
        v.fundClaim(c);
        vm.stopPrank();
        r.arm(address(v), abi.encodeCall(ClaimVault.refundExpired, (c.operationDigest)));
        vm.prank(recipient);
        v.claim(c.operationDigest);
        assertTrue(r.reentered());
        assertEq(bytes4(r.lastRevert()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(uint8(v.getIntent(c.operationDigest).status), uint8(ClaimVault.IntentStatus.CLAIMED));
    }

    // ------------------------------------------------- constructor guards

    function test_constructorRejectsZeroAndTenantMismatch() public {
        vm.expectRevert(ClaimVault.WrongTenant.selector);
        new ClaimVault(
            IRecipientBindingRegistry(address(registry)),
            keccak256("x"),
            address(usdc),
            1,
            1,
            1,
            1,
            guardian,
            vaultGovernance
        );
        vm.expectRevert(ClaimVault.ZeroValue.selector);
        new ClaimVault(
            IRecipientBindingRegistry(address(registry)), TENANT, address(usdc), 0, 1, 1, 1, guardian, vaultGovernance
        );
    }

    function test_protocolFeesFixedAtZero() public view {
        assertEq(vault.protocolFees(), 0);
    }

    // ------------------------------------------------------------- fuzz

    function testFuzz_conservationAcrossOrderings(uint8 ops, uint256 seed) public {
        bytes32[] memory ids = new bytes32[](6);
        uint64[] memory exp = new uint64[](6);
        for (uint256 i; i < 6; i++) {
            (ids[i], exp[i]) = _funded();
        }
        for (uint256 k; k < uint256(ops) % 24; k++) {
            uint256 r = uint256(keccak256(abi.encode(seed, k)));
            bytes32 id = ids[r % 6];
            uint256 action = (r >> 8) % 4;
            if (action == 0) {
                vm.prank(recipient);
                try vault.claim(id) {} catch {}
            } else if (action == 1) {
                vm.prank(sender);
                try vault.refundExpired(id) {} catch {}
            } else if (action == 2) {
                uint64 ce = uint64(block.timestamp + 1);
                bytes memory c = consent(recipientPk, id, ce);
                vm.prank(sender);
                try vault.cancelByConsent(id, ce, c) {} catch {}
            } else {
                vm.warp(block.timestamp + ((r >> 16) % 3 days));
            }
            assertConservation();
        }
    }
}
