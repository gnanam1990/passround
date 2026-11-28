// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {VaultBase} from "./VaultBase.sol";
import {PassroundVault} from "../../src/PassroundVault.sol";
import {IPassroundVault} from "../../src/IPassroundVault.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";
import {MockB20} from "../mocks/MockB20.sol";

/// @notice 02-TDD.md 3.3 owner permissions, and the red-team case "owner key tries to move vault funds".
contract PassroundVaultOwnerTest is VaultBase {
    function raised() internal pure returns (IPassroundVault.AssetConfig memory c) {
        c = IPassroundVault.AssetConfig(true, MAX_PER_SLOT * 2, MAX_GIFT_TOTAL * 2, MAX_SENDER_OPEN, MAX_ASSET_OPEN);
    }

    function test_capRaiseNeedsTwoDays() public {
        vm.startPrank(owner);
        vm.expectRevert(IPassroundVault.ConfigNeedsDelay.selector);
        vault.setAssetConfig(address(stock), raised());
        uint64 at = uint64(block.timestamp + 2 days);
        vm.expectEmit(address(vault));
        emit IPassroundVault.CapRaiseQueued(address(stock), keccak256(abi.encode(raised())), at);
        vault.queueAssetConfig(address(stock), raised());
        vm.stopPrank();
        vm.warp(uint256(at) - 1);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.DelayNotElapsed.selector, at));
        vault.executeAssetConfig(address(stock), raised());
        vm.warp(at);
        vm.prank(stranger); // anyone may execute a public, delayed change
        vault.executeAssetConfig(address(stock), raised());
        assertEq(vault.assetConfig(address(stock)).maxPerSlot, MAX_PER_SLOT * 2);
        (, uint64 pendingAt) = vault.pendingAssetConfig(address(stock));
        assertEq(pendingAt, 0);
    }

    function test_executeNeedsTheExactQueuedConfig() public {
        vm.prank(owner);
        vault.queueAssetConfig(address(stock), raised());
        vm.warp(block.timestamp + 2 days);
        IPassroundVault.AssetConfig memory other = raised();
        other.maxAssetOpen += 1;
        vm.expectRevert(IPassroundVault.QueuedConfigMismatch.selector);
        vault.executeAssetConfig(address(stock), other);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NothingQueued.selector, address(0xbeef)));
        vault.executeAssetConfig(address(0xbeef), other);
    }

    function test_aTighteningDropsAQueuedChange() public {
        vm.startPrank(owner);
        vault.queueAssetConfig(address(stock), raised());
        IPassroundVault.AssetConfig memory off = defaultConfig();
        off.enabled = false;
        vm.expectEmit(address(vault));
        emit IPassroundVault.CapRaiseCancelled(address(stock), keccak256(abi.encode(raised())));
        vault.setAssetConfig(address(stock), off);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NothingQueued.selector, address(stock)));
        vault.executeAssetConfig(address(stock), raised());
        assertFalse(vault.assetConfig(address(stock)).enabled);
    }

    function test_aPendingSignerCanBeCancelled() public {
        address bad = vm.addr(0xBAD);
        vm.startPrank(owner);
        vault.proposeSigner(bad);
        vm.expectEmit(address(vault));
        emit IPassroundVault.PendingSignerCancelled(bad);
        vault.cancelPendingSigner();
        vm.expectRevert(IPassroundVault.NoPendingSigner.selector);
        vault.cancelPendingSigner();
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        assertEq(vault.currentSigner(), signer);
        (address p, uint64 at) = vault.pendingSigner();
        assertEq(p, address(0));
        assertEq(at, 0);
    }

    function test_cancelPendingSignerAfterRevokeLeavesNoSigner() public {
        vm.startPrank(owner);
        vault.proposeSigner(vm.addr(0xBAD));
        vault.revokeSigner();
        vault.cancelPendingSigner();
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        assertEq(vault.currentSigner(), address(0));
    }

    function test_aMaturedProposalIsNotCancelledButAlreadyActive() public {
        address next = vm.addr(0xC0FFEE);
        vm.prank(owner);
        vault.proposeSigner(next);
        vm.warp(block.timestamp + 2 days);
        vm.prank(owner);
        vm.expectRevert(IPassroundVault.NoPendingSigner.selector);
        vault.cancelPendingSigner();
        assertEq(vault.currentSigner(), next);
    }

    function test_aQueuedRaiseCanBeCancelled() public {
        vm.startPrank(owner);
        vault.queueAssetConfig(address(stock), raised());
        vault.cancelAssetConfig(address(stock));
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NothingQueued.selector, address(stock)));
        vault.cancelAssetConfig(address(stock));
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.NothingQueued.selector, address(stock)));
        vault.executeAssetConfig(address(stock), raised());
    }

    function test_enablingANewAssetNeedsTwoDays() public {
        MockB20 tsla = new MockB20("TSLAc");
        vm.startPrank(owner);
        vm.expectRevert(IPassroundVault.ConfigNeedsDelay.selector);
        vault.setAssetConfig(address(tsla), defaultConfig());
        vault.queueAssetConfig(address(tsla), defaultConfig());
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        vault.executeAssetConfig(address(tsla), defaultConfig());
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.asset = address(tsla);
        fundAs(sender, t);
    }

    function test_reEnablingADisabledAssetNeedsTwoDays() public {
        IPassroundVault.AssetConfig memory off = defaultConfig();
        off.enabled = false;
        vm.startPrank(owner);
        vault.setAssetConfig(address(stock), off);
        vm.expectRevert(IPassroundVault.ConfigNeedsDelay.selector);
        vault.setAssetConfig(address(stock), defaultConfig());
        vm.stopPrank();
    }

    function test_loweringAndDisablingAreImmediate() public {
        IPassroundVault.AssetConfig memory lower = IPassroundVault.AssetConfig(true, 1, 2, 3, 4);
        vm.prank(owner);
        vault.setAssetConfig(address(stock), lower);
        assertEq(vault.assetConfig(address(stock)).maxAssetOpen, 4);
        lower.enabled = false;
        vm.prank(owner);
        vault.setAssetConfig(address(stock), lower);
        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(IPassroundVault.AssetNotEnabled.selector, address(stock)));
        vault.fund(terms(1, 1));
    }

    function test_disablingAnAssetLeavesOpenGiftsWorking() public {
        bytes32 id = fundDefault(2);
        IPassroundVault.AssetConfig memory off = defaultConfig();
        off.enabled = false;
        vm.prank(owner);
        vault.setAssetConfig(address(stock), off);
        claimAs(id, 0, alice, keccak256("a"));
        vm.prank(sender);
        vault.cancel(id, one(1));
        assertEq(stock.balanceOf(address(vault)), 0);
    }

    function test_signerChangeNeedsTwoDays() public {
        address next = vm.addr(0xC0FFEE);
        vm.prank(owner);
        vault.proposeSigner(next);
        (address p, uint64 at) = vault.pendingSigner();
        assertEq(p, next);
        assertEq(at, uint64(block.timestamp + 2 days));
        assertEq(vault.currentSigner(), signer);
        vm.warp(uint256(at) - 1);
        assertEq(vault.currentSigner(), signer);
        vm.warp(at);
        assertEq(vault.currentSigner(), next);
    }

    function test_revokeIsImmediateAndStopsClaimsButNotRefunds() public {
        bytes32 id = fundDefault(3);
        vm.expectEmit(address(vault));
        emit IPassroundVault.SignerRevoked(signer);
        vm.prank(owner);
        vault.revokeSigner();
        assertEq(vault.currentSigner(), address(0));
        PassroundTypes.ClaimTicket memory t = ticket(id, 0, alice, keccak256("a"));
        bytes memory sig = signTicket(t);
        vm.prank(alice);
        vm.expectRevert(IPassroundVault.NoActiveSigner.selector);
        vault.claim(t, sig);
        vm.prank(sender);
        vault.cancel(id, one(0));
        vm.warp(uint256(vault.gift(id).expiresAt) + 1);
        vault.refundExpired(id, two(1, 2));
        assertEq(stock.balanceOf(sender), 3 * SHARE);
    }

    function test_revokeAlsoRevokesAMaturedProposal() public {
        address next = vm.addr(0xC0FFEE);
        vm.prank(owner);
        vault.proposeSigner(next);
        vm.warp(block.timestamp + 2 days);
        vm.expectEmit(address(vault));
        emit IPassroundVault.SignerRevoked(next);
        vm.prank(owner);
        vault.revokeSigner();
        assertEq(vault.currentSigner(), address(0));
    }

    function test_aProposalMadeBeforeARevokeStillActivatesAfterItsDelay() public {
        address next = vm.addr(0xC0FFEE);
        vm.startPrank(owner);
        vault.proposeSigner(next);
        vault.revokeSigner();
        vm.stopPrank();
        assertEq(vault.currentSigner(), address(0));
        vm.warp(block.timestamp + 2 days);
        assertEq(vault.currentSigner(), next);
    }

    function test_pauseBlocksOnlyFund() public {
        bytes32 id = fundDefault(3);
        vm.prank(owner);
        vault.setFundingPaused(true);
        IPassroundVault.GiftTerms memory t = terms(SHARE, 1);
        t.salt = bytes32(uint256(5));
        stock.mint(sender, SHARE);
        vm.startPrank(sender);
        stock.approve(address(vault), SHARE);
        vm.expectRevert(IPassroundVault.FundingIsPaused.selector);
        vault.fund(t);
        vault.cancel(id, one(0));
        vm.stopPrank();
        claimAs(id, 1, alice, keccak256("a"));
        PassroundTypes.IneligibleVerdict memory v = verdict(id, 2, keccak256("b"));
        vault.refundIneligible(v, sign(signerPk, verdictDigest(v)));
        vm.prank(owner);
        vault.setFundingPaused(false);
        fundAs(sender, t);
    }

    function test_ownershipIsTwoStepAndCannotBeRenounced() public {
        address next = makeAddr("nextOwner");
        vm.prank(owner);
        vault.transferOwnership(next);
        assertEq(vault.owner(), owner);
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
        vm.prank(next);
        vm.expectRevert(IPassroundVault.RenounceDisabled.selector);
        vault.renounceOwnership();
    }

    function test_constructorRejectsZeroSignerOrAsset() public {
        IPassroundVault.InitialAsset[] memory none = new IPassroundVault.InitialAsset[](0);
        vm.expectRevert(IPassroundVault.ZeroAddress.selector);
        new PassroundVault(owner, address(0), none);
        IPassroundVault.InitialAsset[] memory bad = new IPassroundVault.InitialAsset[](1);
        bad[0] = IPassroundVault.InitialAsset(address(0), defaultConfig());
        vm.expectRevert(IPassroundVault.ZeroAddress.selector);
        new PassroundVault(owner, signer, bad);
    }

    function test_zeroAddressesAreRefused() public {
        vm.startPrank(owner);
        vm.expectRevert(IPassroundVault.ZeroAddress.selector);
        vault.proposeSigner(address(0));
        vm.expectRevert(IPassroundVault.ZeroAddress.selector);
        vault.queueAssetConfig(address(0), defaultConfig());
        vm.stopPrank();
    }

    // --------------------------------------------------- "no owner path moves gift funds"

    /// Every external function of the vault, by class. A new function fails `test_everyExternalFunctionIsClassified`
    /// until it is added here (and, if it is an owner function, to `_callEveryOwnerFunction`).
    string[] internal ownerFunctions = [
        "setAssetConfig(address,(bool,uint96,uint128,uint128,uint128))",
        "queueAssetConfig(address,(bool,uint96,uint128,uint128,uint128))",
        "cancelAssetConfig(address)",
        "setFundingPaused(bool)",
        "proposeSigner(address)",
        "revokeSigner()",
        "cancelPendingSigner()",
        "transferOwnership(address)",
        "renounceOwnership()"
    ];
    /// Move funds, but only from the caller (fund) or to the claimer or the gift's sender (the rest).
    string[] internal giftFunctions = [
        "fund((address,uint96,uint16,uint64,uint64,bytes32,bytes32,bytes32,uint8))",
        "claim((bytes32,uint16,address,bytes32,uint64,bytes32),bytes)",
        "refundIneligible((bytes32,uint16,bytes32,bytes32,uint64),bytes)",
        "refundExpired(bytes32,uint16[])",
        "cancel(bytes32,uint16[])"
    ];
    /// Anyone may call; they only complete a change that was already made public.
    string[] internal permissionlessAdmin =
        ["executeAssetConfig(address,(bool,uint96,uint128,uint128,uint128))", "acceptOwnership()"];
    string[] internal views = [
        "CHANNEL_DISCORD()",
        "CHANNEL_LINE()",
        "CHANNEL_LINK()",
        "CHANNEL_SLACK()",
        "CHANNEL_TELEGRAM()",
        "CHANNEL_WEB()",
        "assetConfig(address)",
        "currentSigner()",
        "domainSeparator()",
        "fundingPaused()",
        "gift(bytes32)",
        "identityUsed(bytes32,bytes32)",
        "nonceUsed(bytes32)",
        "openAmount(address)",
        "owner()",
        "pendingAssetConfig(address)",
        "pendingOwner()",
        "pendingSigner()",
        "senderOpen(address,address)",
        "slotState(bytes32,uint16)",
        "ticketDigest((bytes32,uint16,address,bytes32,uint64,bytes32))",
        "verdictDigest((bytes32,uint16,bytes32,bytes32,uint64))"
    ];

    function _inList(string[] storage list, bytes32 h) internal view returns (bool) {
        for (uint256 i = 0; i < list.length; i++) {
            if (keccak256(bytes(list[i])) == h) return true;
        }
        return false;
    }

    function _classified(string memory sig) internal view returns (bool) {
        bytes32 h = keccak256(bytes(sig));
        return
            _inList(ownerFunctions, h) || _inList(giftFunctions, h) || _inList(permissionlessAdmin, h)
                || _inList(views, h);
    }

    function test_everyExternalFunctionIsClassified() public view {
        string memory json = vm.readFile("out/PassroundVault.sol/PassroundVault.json");
        string[] memory sigs = vm.parseJsonKeys(json, ".methodIdentifiers");
        uint256 expected = ownerFunctions.length + giftFunctions.length + permissionlessAdmin.length + views.length;
        assertEq(sigs.length, expected, "the vault ABI changed: classify the new function");
        for (uint256 i = 0; i < sigs.length; i++) {
            assertTrue(_classified(sigs[i]), sigs[i]);
        }
    }

    function test_strangersCannotCallOwnerFunctions() public {
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        IPassroundVault.AssetConfig memory cfg = defaultConfig();
        IPassroundVault.AssetConfig memory up = raised();
        vm.startPrank(stranger);
        vm.expectRevert(err);
        vault.setAssetConfig(address(stock), cfg);
        vm.expectRevert(err);
        vault.queueAssetConfig(address(stock), up);
        vm.expectRevert(err);
        vault.cancelAssetConfig(address(stock));
        vm.expectRevert(err);
        vault.setFundingPaused(true);
        vm.expectRevert(err);
        vault.proposeSigner(stranger);
        vm.expectRevert(err);
        vault.revokeSigner();
        vm.expectRevert(err);
        vault.cancelPendingSigner();
        vm.expectRevert(err);
        vault.transferOwnership(stranger);
        vm.expectRevert(err);
        vault.renounceOwnership();
        vm.stopPrank();
    }

    /// Calls every owner function (and the permissionless admin ones) with hostile arguments on a funded vault and
    /// checks that no token balance moves and the gift is unchanged.
    function test_noOwnerPathMovesGiftFunds() public {
        bytes32 id = fundDefault(3);
        uint256 vaultBal = stock.balanceOf(address(vault));
        uint256 ownerBal = stock.balanceOf(owner);
        uint256 senderBal = stock.balanceOf(sender);
        uint256 open = vault.openAmount(address(stock));

        _callEveryOwnerFunction();

        assertEq(stock.balanceOf(address(vault)), vaultBal);
        assertEq(stock.balanceOf(owner), ownerBal);
        assertEq(stock.balanceOf(sender), senderBal);
        assertEq(vault.openAmount(address(stock)), open);
        IPassroundVault.Gift memory g = vault.gift(id);
        assertEq(g.openSlots, 3);
        assertEq(g.sender, sender);
        assertEq(g.amountPerSlot, SHARE);
        // And the sender can still take everything back.
        vm.prank(sender);
        vault.cancel(id, _all(3));
        assertEq(stock.balanceOf(sender), senderBal + 3 * SHARE);
    }

    function _callEveryOwnerFunction() internal {
        IPassroundVault.AssetConfig memory zero;
        IPassroundVault.AssetConfig memory wild = IPassroundVault.AssetConfig(true, type(uint96).max, 1, 1, 1);
        vm.startPrank(owner);
        vault.setAssetConfig(address(stock), zero);
        vault.queueAssetConfig(address(stock), wild);
        vault.cancelAssetConfig(address(stock));
        vault.queueAssetConfig(address(stock), wild);
        vault.setFundingPaused(true);
        vault.proposeSigner(stranger);
        vault.cancelPendingSigner();
        vault.proposeSigner(owner);
        vault.revokeSigner();
        vault.transferOwnership(owner);
        vm.expectRevert(IPassroundVault.RenounceDisabled.selector);
        vault.renounceOwnership();
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days);
        vault.executeAssetConfig(address(stock), wild);
        vm.prank(owner);
        vault.acceptOwnership();
    }

    function _all(uint16 n) internal pure returns (uint16[] memory a) {
        a = new uint16[](n);
        for (uint16 i = 0; i < n; i++) {
            a[i] = i;
        }
    }
}
