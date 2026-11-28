// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ClaimVault} from "../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../src/RecipientBindingRegistry.sol";
import {VaultFixture} from "./utils/Fixtures.sol";

/// @notice Registry rules backing T-039 (contract leg) and INV-11.
contract RecipientBindingRegistryTest is VaultFixture {
    bytes32 constant RC2 = keccak256("recipient-commitment:dana");
    uint256 constant DANA_PK = 0xDA7A;

    function _signedUpdate(bytes32 rc, address wallet, uint256 walletPk)
        internal
        view
        returns (RecipientBindingRegistry.BindingUpdate memory u, bytes memory a, bytes memory r)
    {
        u = updateFor(rc, wallet);
        bytes32 d = this.hashUpdateExternal(u);
        a = sig(signerPk, d);
        r = sig(walletPk, d);
    }

    function test_registerSetsActiveBindingAndEmits() public {
        address dana = vm.addr(DANA_PK);
        (RecipientBindingRegistry.BindingUpdate memory u, bytes memory a, bytes memory r) =
            _signedUpdate(RC2, dana, DANA_PK);
        bytes32 d = this.hashUpdateExternal(u);
        vm.expectEmit(true, true, false, true, address(registry));
        emit RecipientBindingRegistry.BindingUpdated(d, RC2, 1, dana);
        registry.registerOrRotate(u, a, r);
        assertTrue(registry.isCurrent(RC2, dana, 1));
        assertFalse(registry.isCurrent(RC2, dana, 2));
        assertFalse(registry.isCurrent(RC2, recipient, 1));
    }

    function test_requiresBothSignatures() public {
        address dana = vm.addr(DANA_PK);
        (RecipientBindingRegistry.BindingUpdate memory u, bytes memory a, bytes memory r) =
            _signedUpdate(RC2, dana, DANA_PK);
        bytes32 d = this.hashUpdateExternal(u);
        vm.expectRevert(RecipientBindingRegistry.InvalidAuthoritySignature.selector);
        registry.registerOrRotate(u, sig(0xBAD, d), r);
        vm.expectRevert(RecipientBindingRegistry.InvalidRecipientSignature.selector);
        registry.registerOrRotate(u, a, sig(0xBAD, d));
        vm.expectRevert(RecipientBindingRegistry.InvalidRecipientSignature.selector);
        registry.registerOrRotate(u, a, a); // signer cannot also accept for the recipient
    }

    function test_duplicateAcceptanceHasOneEffect() public {
        address dana = vm.addr(DANA_PK);
        (RecipientBindingRegistry.BindingUpdate memory u, bytes memory a, bytes memory r) =
            _signedUpdate(RC2, dana, DANA_PK);
        registry.registerOrRotate(u, a, r);
        vm.expectRevert(abi.encodeWithSelector(RecipientBindingRegistry.VersionMismatch.selector, 1, 0, 1));
        registry.registerOrRotate(u, a, r);
    }

    function test_sequentialCompareAndSetAdmitsOneOfTwoRacingUpdates() public {
        address w1 = vm.addr(0x1111);
        address w2 = vm.addr(0x2222);
        (RecipientBindingRegistry.BindingUpdate memory u1, bytes memory a1, bytes memory r1) =
            _signedUpdate(RC, w1, 0x1111);
        (RecipientBindingRegistry.BindingUpdate memory u2, bytes memory a2, bytes memory r2) =
            _signedUpdate(RC, w2, 0x2222);
        assertEq(u1.expectedVersion, u2.expectedVersion);
        registry.registerOrRotate(u1, a1, r1);
        vm.expectRevert(abi.encodeWithSelector(RecipientBindingRegistry.VersionMismatch.selector, 2, 1, 2));
        registry.registerOrRotate(u2, a2, r2);
        (RecipientBindingRegistry.BindingUpdate memory u3, bytes memory a3, bytes memory r3) =
            _signedUpdate(RC, w2, 0x2222);
        assertEq(u3.expectedVersion, 2);
        registry.registerOrRotate(u3, a3, r3);
        assertTrue(registry.isCurrent(RC, w2, 3));
    }

    function test_rejectsWrongDomainTenantExpiryAndZeroWallet() public {
        address dana = vm.addr(DANA_PK);
        RecipientBindingRegistry.BindingUpdate memory u = updateFor(RC2, dana);
        u.chainId = block.chainid + 1;
        vm.expectRevert(RecipientBindingRegistry.WrongDomain.selector);
        registry.registerOrRotate(u, "", "");
        u = updateFor(RC2, dana);
        u.registry = address(0xBEEF);
        vm.expectRevert(RecipientBindingRegistry.WrongDomain.selector);
        registry.registerOrRotate(u, "", "");
        u = updateFor(RC2, dana);
        u.tenantCommitment = keccak256("other");
        vm.expectRevert(RecipientBindingRegistry.WrongTenant.selector);
        registry.registerOrRotate(u, "", "");
        u = updateFor(RC2, dana);
        u.expiresAt = uint64(block.timestamp - 1);
        vm.expectRevert(RecipientBindingRegistry.Expired.selector);
        registry.registerOrRotate(u, "", "");
        u = updateFor(RC2, address(0));
        vm.expectRevert(RecipientBindingRegistry.ZeroValue.selector);
        registry.registerOrRotate(u, "", "");
    }

    function test_revocationSelectsNoReplacementAndReactivationNeedsBothSignatures() public {
        uint64 v = revoke(RC);
        assertEq(v, 2);
        (address w, uint64 ver, bool active) = registry.bindings(RC);
        assertEq(w, address(0));
        assertEq(ver, 2);
        assertFalse(active);
        assertFalse(registry.isCurrent(RC, recipient, 1));
        // Revoking an inactive binding is refused.
        vm.expectRevert(RecipientBindingRegistry.NotActive.selector);
        this.revokeExternal(RC);
        // Reactivation: next version, both signatures.
        (RecipientBindingRegistry.BindingUpdate memory u, bytes memory a,) = _signedUpdate(RC, recipient, recipientPk);
        assertEq(u.newVersion, 3);
        vm.expectRevert(RecipientBindingRegistry.InvalidRecipientSignature.selector);
        registry.registerOrRotate(u, a, "");
        bind(RC, recipient, recipientPk);
        assertTrue(registry.isCurrent(RC, recipient, 3));
    }

    function revokeExternal(bytes32 rc) external {
        revoke(rc);
    }

    function test_governance_pauseRevokeRotateWithFixedDelay() public {
        vm.prank(makeAddr("not-governance"));
        vm.expectRevert(RecipientBindingRegistry.NotGovernance.selector);
        registry.pauseBindingUpdates();

        vm.prank(governance);
        registry.revokeBindingSigner();
        assertEq(registry.bindingSigner(), address(0));
        assertTrue(registry.updatesPaused());
        RecipientBindingRegistry.BindingUpdate memory u = updateFor(RC2, vm.addr(DANA_PK));
        vm.expectRevert(RecipientBindingRegistry.UpdatesPaused.selector);
        registry.registerOrRotate(u, "", "");
        vm.prank(governance);
        vm.expectRevert(RecipientBindingRegistry.NoBindingSigner.selector);
        registry.unpauseBindingUpdates();

        uint256 newSignerPk = 0x5167;
        vm.prank(governance);
        registry.proposeBindingSigner(vm.addr(newSignerPk));
        uint64 activation = registry.pendingBindingSignerActivation();
        assertEq(activation, uint64(block.timestamp + 48 hours));
        vm.warp(uint256(activation) - 1);
        vm.expectRevert(abi.encodeWithSelector(RecipientBindingRegistry.DelayNotElapsed.selector, activation));
        registry.activateBindingSigner();
        vm.warp(activation);
        vm.prank(makeAddr("anyone"));
        registry.activateBindingSigner();
        assertEq(registry.bindingSigner(), vm.addr(newSignerPk));
        assertTrue(registry.updatesPaused(), "activation leaves updates paused");
        vm.prank(governance);
        registry.unpauseBindingUpdates();
        signerPk = newSignerPk;
        bind(RC2, vm.addr(DANA_PK), DANA_PK);
        assertTrue(registry.isCurrent(RC2, vm.addr(DANA_PK), 1));
    }

    function test_cancelProposalAndUnpauseBlockedWhilePending() public {
        vm.startPrank(governance);
        registry.pauseBindingUpdates();
        registry.proposeBindingSigner(address(0x1234));
        vm.expectRevert(RecipientBindingRegistry.PendingProposal.selector);
        registry.unpauseBindingUpdates();
        registry.cancelBindingSignerProposal();
        registry.unpauseBindingUpdates();
        vm.stopPrank();
        vm.expectRevert(RecipientBindingRegistry.NoPendingProposal.selector);
        registry.activateBindingSigner();
    }

    function test_signerPauseDoesNotChangeFundedClaimRights() public {
        ClaimVault.EconomicTerms memory t = terms(ClaimVault.IntentMode.CLAIM, 100e6, uint64(block.timestamp + 1 days));
        fundClaimAs(sender, t);
        vm.prank(governance);
        registry.revokeBindingSigner();
        vm.prank(recipient);
        vault.claim(t.operationDigest);
        assertEq(uint8(vault.getIntent(t.operationDigest).status), uint8(ClaimVault.IntentStatus.CLAIMED));
        assertConservation();
    }
}
