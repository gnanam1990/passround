// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ClaimVault} from "../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../src/RecipientBindingRegistry.sol";
import {PasskeyAccount} from "../src/dev/PasskeyAccount.sol";
import {SponsorPaymaster, SponsorGasCaps} from "../src/dev/SponsorPaymaster.sol";
import {VaultFixture, WebAuthnSigner} from "./utils/Fixtures.sol";

/// @notice Real ERC-4337 EntryPoint v0.8 path with WebAuthn (P-256) passkey smart accounts.
///         Covers the exact-UserOperation protocol, sponsorship, front-running and direct EntryPoint
///         bypass (T-003 contract leg, T-005 contract leg, T-006, T-007, T-008, T-040).
contract EntryPointIntegrationTest is VaultFixture {
    EntryPoint internal ep;
    SponsorPaymaster internal pm;
    PasskeyAccount internal senderAcct;
    PasskeyAccount internal recipientAcct;
    PasskeyAccount internal attackerAcct;
    uint256 constant SENDER_P256 = 0x5E4D;
    uint256 constant RECIPIENT_P256 = 0x2EC1;
    uint256 constant ATTACKER_P256 = 0xBAD1;
    bytes32 constant RC_ACCT = keccak256("recipient-commitment:passkey-bob");
    address internal bundler = makeAddr("bundler");
    address internal rogueBundler = makeAddr("rogue-bundler");
    uint96 constant AMT = 300e6;

    function _account(uint256 pk) internal returns (PasskeyAccount a) {
        (uint256 x, uint256 y) = vm.publicKeyP256(pk);
        a = new PasskeyAccount(IEntryPoint(address(ep)), bytes32(x), bytes32(y));
        vm.deal(address(a), 10 ether);
    }

    function setUp() public override {
        super.setUp();
        ep = new EntryPoint();
        pm = new SponsorPaymaster(IEntryPoint(address(ep)), SponsorGasCaps.passroundDefaults());
        pm.setBundler(bundler, true); // the Passround relayer
        pm.setCallTarget(address(vault), true); // M04: only vault calls and approve(vault) are sponsored
        pm.setApproveToken(address(usdc), true);
        pm.deposit{value: 50 ether}();
        senderAcct = _account(SENDER_P256);
        recipientAcct = _account(RECIPIENT_P256);
        attackerAcct = _account(ATTACKER_P256);
        usdc.mint(address(senderAcct), 10_000e6);
        // Bind the passkey recipient account; its acceptance is an ERC-1271 WebAuthn signature.
        RecipientBindingRegistry.BindingUpdate memory u = updateFor(RC_ACCT, address(recipientAcct));
        bytes32 d = this.hashUpdateExternal(u);
        registry.registerOrRotate(u, sig(signerPk, d), WebAuthnSigner.sign(vm, RECIPIENT_P256, d));
    }

    function _op(address acct, bytes memory callData, bool sponsored)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = acct;
        op.nonce = ep.getNonce(acct, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(3_000_000) << 128) | uint256(1_500_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
        op.paymasterAndData = sponsored ? abi.encodePacked(address(pm), uint128(300_000), uint128(50_000)) : bytes("");
    }

    function _sign(PackedUserOperation memory op, uint256 pk) internal view returns (PackedUserOperation memory) {
        op.signature = WebAuthnSigner.sign(vm, pk, ep.getUserOpHash(op));
        return op;
    }

    function _handle(PackedUserOperation memory op, address by) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(by, by);
        ep.handleOps(ops, payable(by));
    }

    function _claimTerms(uint64 expiresAt) internal returns (ClaimVault.EconomicTerms memory) {
        return
            termsFor(address(senderAcct), RC_ACCT, address(recipientAcct), ClaimVault.IntentMode.CLAIM, AMT, expiresAt);
    }

    function _fundingBatch(ClaimVault.EconomicTerms memory t, bytes memory vaultCall)
        internal
        view
        returns (bytes memory)
    {
        BaseAccount.Call[] memory calls = new BaseAccount.Call[](2);
        calls[0] = BaseAccount.Call(address(usdc), 0, abi.encodeCall(IERC20.approve, (address(vault), t.amount)));
        calls[1] = BaseAccount.Call(address(vault), 0, vaultCall);
        return abi.encodeCall(BaseAccount.executeBatch, (calls));
    }

    function _fund(ClaimVault.EconomicTerms memory t) internal {
        bytes memory cd = _fundingBatch(t, abi.encodeCall(ClaimVault.fundClaim, (t)));
        _handle(_sign(_op(address(senderAcct), cd, false), SENDER_P256), bundler);
    }

    function _single(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(BaseAccount.execute, (target, 0, data));
    }

    // ------------------------------------------------------------------ tests

    function test_T006_fundClaimThroughExactSignedUserOperation() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(t);
        ClaimVault.Intent memory i = vault.getIntent(t.operationDigest);
        assertEq(i.sender, address(senderAcct), "ClaimVault observed the smart account as sender");
        assertEq(i.recipient, address(recipientAcct));
        assertEq(uint8(i.status), uint8(ClaimVault.IntentStatus.FUNDED));
        assertEq(usdc.allowance(address(senderAcct), address(vault)), 0, "exact-amount approval fully consumed");
        assertEq(usdc.balanceOf(address(vault)), AMT);
        assertConservation();
    }

    function test_T007_claimUserPaidAndSponsored_smartAccountIsCaller() public {
        ClaimVault.EconomicTerms memory a = _claimTerms(uint64(block.timestamp + 2 days));
        ClaimVault.EconomicTerms memory b = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(a);
        _fund(b);
        // User-paid claim.
        uint256 ethBefore = address(recipientAcct).balance;
        _handle(
            _sign(
                _op(
                    address(recipientAcct),
                    _single(address(vault), abi.encodeCall(ClaimVault.claim, (a.operationDigest))),
                    false
                ),
                RECIPIENT_P256
            ),
            bundler
        );
        assertLt(address(recipientAcct).balance, ethBefore, "recipient paid gas");
        // Sponsored claim: paymaster pays, caller is still the smart account.
        pm.setSponsored(address(recipientAcct), true);
        ethBefore = address(recipientAcct).balance;
        _handle(
            _sign(
                _op(
                    address(recipientAcct),
                    _single(address(vault), abi.encodeCall(ClaimVault.claim, (b.operationDigest))),
                    true
                ),
                RECIPIENT_P256
            ),
            bundler
        );
        assertEq(address(recipientAcct).balance, ethBefore, "sponsored: recipient paid no gas");
        assertEq(usdc.balanceOf(address(recipientAcct)), 2 * uint256(AMT));
        assertEq(uint8(vault.getIntent(b.operationDigest).status), uint8(ClaimVault.IntentStatus.CLAIMED));
        assertConservation();
    }

    function test_T008_frontRunningSponsoredClaimCannotRedirect_andReplayFails() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(t);
        pm.setSponsored(address(recipientAcct), true);
        PackedUserOperation memory op = _sign(
            _op(
                address(recipientAcct),
                _single(address(vault), abi.encodeCall(ClaimVault.claim, (t.operationDigest))),
                true
            ),
            RECIPIENT_P256
        );
        // DR-0020: a mempool observer cannot submit a sponsored operation at all.
        vm.expectRevert();
        this.handleExternalBy(op, rogueBundler);
        _handle(op, bundler);
        assertEq(usdc.balanceOf(address(recipientAcct)), AMT, "funds reach the stored recipient wallet");
        assertEq(usdc.balanceOf(rogueBundler), 0);
        vm.expectRevert(); // AA25 invalid account nonce: the same signed op cannot run twice
        _handle(op, bundler);
        assertEq(usdc.balanceOf(address(recipientAcct)), AMT, "no second transfer");
    }

    function test_T008_unboundSmartAccountWrappingClaimMovesNothing() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(t);
        _handle(
            _sign(
                _op(
                    address(attackerAcct),
                    _single(address(vault), abi.encodeCall(ClaimVault.claim, (t.operationDigest))),
                    false
                ),
                ATTACKER_P256
            ),
            bundler
        );
        assertEq(uint8(vault.getIntent(t.operationDigest).status), uint8(ClaimVault.IntentStatus.FUNDED));
        assertEq(usdc.balanceOf(address(attackerAcct)), 0);
    }

    function test_T003_anyEnvelopeMutationAfterSigningFails() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        bytes memory cd = _fundingBatch(t, abi.encodeCall(ClaimVault.fundClaim, (t)));
        PackedUserOperation memory signed = _sign(_op(address(senderAcct), cd, false), SENDER_P256);

        PackedUserOperation[6] memory mutated;
        for (uint256 k; k < 6; k++) {
            mutated[k] = _copy(signed); // structs in memory are references: copy deeply
        }
        ClaimVault.EconomicTerms memory t2 = t;
        t2.amount = AMT + 1;
        mutated[0].callData = _fundingBatch(t2, abi.encodeCall(ClaimVault.fundClaim, (t2))); // calldata / amount
        mutated[1].accountGasLimits = bytes32((uint256(3_000_001) << 128) | uint256(1_500_000)); // gas
        mutated[2].gasFees = bytes32((uint256(1 gwei) << 128) | uint256(3 gwei)); // fees
        mutated[3].paymasterAndData = abi.encodePacked(address(pm), uint128(300_000), uint128(50_000)); // paymaster
        mutated[4].nonce = signed.nonce + 1; // nonce
        bytes memory s = bytes.concat(signed.signature);
        s[40] = bytes1(uint8(s[40]) ^ 0x01);
        mutated[5].signature = s; // signature
        pm.setSponsored(address(senderAcct), true);
        for (uint256 k; k < 6; k++) {
            vm.expectRevert();
            this.handleExternal(mutated[k]);
        }
        assertFalse(vault.isOperationUsed(t.operationDigest));
        // The untouched envelope still works exactly once.
        _handle(signed, bundler);
        assertTrue(vault.isOperationUsed(t.operationDigest));
    }

    function _copy(PackedUserOperation memory o) internal pure returns (PackedUserOperation memory c) {
        c.sender = o.sender;
        c.nonce = o.nonce;
        c.initCode = bytes.concat(o.initCode);
        c.callData = bytes.concat(o.callData);
        c.accountGasLimits = o.accountGasLimits;
        c.preVerificationGas = o.preVerificationGas;
        c.gasFees = o.gasFees;
        c.paymasterAndData = bytes.concat(o.paymasterAndData);
        c.signature = bytes.concat(o.signature);
    }

    function handleExternal(PackedUserOperation memory op) external {
        _handle(op, bundler);
    }

    function handleExternalBy(PackedUserOperation memory op, address by) external {
        _handle(op, by);
    }

    function test_T005_directEntryPointBypassAfterRotationIsRejectedOnchain() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        ClaimVault.EconomicTerms memory d = termsFor(
            address(senderAcct),
            RC_ACCT,
            address(recipientAcct),
            ClaimVault.IntentMode.DIRECT,
            AMT,
            uint64(block.timestamp + 2 days)
        );
        PackedUserOperation memory claimOp = _sign(
            _op(address(senderAcct), _fundingBatch(t, abi.encodeCall(ClaimVault.fundClaim, (t))), false), SENDER_P256
        );
        // Mapping rotates N -> N+1 before submission (Passround API would refuse; an attacker bypasses it).
        RecipientBindingRegistry.BindingUpdate memory u = updateFor(RC_ACCT, replacement);
        bytes32 ud = this.hashUpdateExternal(u);
        registry.registerOrRotate(u, sig(signerPk, ud), sig(replacementPk, ud));

        uint256 senderBefore = usdc.balanceOf(address(senderAcct));
        _handle(claimOp, rogueBundler); // straight to EntryPoint: the op executes but the vault call reverts
        assertFalse(vault.isOperationUsed(t.operationDigest), "stale claim funding rejected by ClaimVault");
        PackedUserOperation memory directOp = _sign(
            _op(address(senderAcct), _fundingBatch(d, abi.encodeCall(ClaimVault.payDirect, (d))), false), SENDER_P256
        );
        _handle(directOp, rogueBundler);
        assertFalse(vault.isOperationUsed(d.operationDigest), "stale direct payment rejected by ClaimVault");
        assertEq(usdc.balanceOf(address(senderAcct)), senderBefore, "no value moved");
        assertEq(usdc.balanceOf(address(recipientAcct)), 0, "prior address is not paid");
        assertEq(usdc.balanceOf(replacement), 0, "replacement is not paid without fresh approval");
    }

    function test_T040_erc1271PasskeyConsentCancellation() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(t);
        uint64 ce = uint64(block.timestamp + 1 hours);
        bytes memory consentSig =
            WebAuthnSigner.sign(vm, RECIPIENT_P256, vault.cancelConsentDigest(t.operationDigest, ce));
        uint256 before = usdc.balanceOf(address(senderAcct));
        _handle(
            _sign(
                _op(
                    address(senderAcct),
                    _single(
                        address(vault), abi.encodeCall(ClaimVault.cancelByConsent, (t.operationDigest, ce, consentSig))
                    ),
                    false
                ),
                SENDER_P256
            ),
            bundler
        );
        assertEq(uint8(vault.getIntent(t.operationDigest).status), uint8(ClaimVault.IntentStatus.CANCELLED));
        assertEq(usdc.balanceOf(address(senderAcct)) - before, AMT);
        // Consent signed by a different passkey is invalid.
        ClaimVault.EconomicTerms memory t2 = _claimTerms(uint64(block.timestamp + 2 days));
        _fund(t2);
        bytes memory forged = WebAuthnSigner.sign(vm, ATTACKER_P256, vault.cancelConsentDigest(t2.operationDigest, ce));
        _handle(
            _sign(
                _op(
                    address(senderAcct),
                    _single(
                        address(vault), abi.encodeCall(ClaimVault.cancelByConsent, (t2.operationDigest, ce, forged))
                    ),
                    false
                ),
                SENDER_P256
            ),
            bundler
        );
        assertEq(uint8(vault.getIntent(t2.operationDigest).status), uint8(ClaimVault.IntentStatus.FUNDED));
        assertConservation();
    }

    function test_T009_refundThroughSenderSmartAccountAfterExpiry() public {
        ClaimVault.EconomicTerms memory t = _claimTerms(uint64(block.timestamp + 1 days));
        _fund(t);
        vm.warp(uint256(t.expiresAt) + 1);
        uint256 before = usdc.balanceOf(address(senderAcct));
        _handle(
            _sign(
                _op(
                    address(senderAcct),
                    _single(address(vault), abi.encodeCall(ClaimVault.refundExpired, (t.operationDigest))),
                    false
                ),
                SENDER_P256
            ),
            bundler
        );
        assertEq(usdc.balanceOf(address(senderAcct)) - before, AMT);
        assertEq(uint8(vault.getIntent(t.operationDigest).status), uint8(ClaimVault.IntentStatus.REFUNDED));
    }

    // ---------------------------------------------------------------- DR-0020: paymaster drain (scan M3)

    /// A sponsored no-op whose fees and limits the submitter chose, signed by the account's own passkey.
    function _selfMadeSponsoredOp(uint256 priority, uint256 maxFee)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        // M04: a call the paymaster policy sponsors (approve towards the vault), so only the gas checks decide.
        op = _op(
            address(attackerAcct), _single(address(usdc), abi.encodeCall(IERC20.approve, (address(vault), 0))), true
        );
        op.gasFees = bytes32((priority << 128) | maxFee);
        op = _sign(op, ATTACKER_P256);
    }

    function test_M3_sponsoredUserCannotSubmitTheirOwnOperationsAndCollectTheDeposit() public {
        pm.setSponsored(address(attackerAcct), true); // an onboarded user
        address attackerEoa = makeAddr("attacker-eoa");
        vm.fee(1 gwei);
        // Before DR-0020 this paid the attacker (as beneficiary) gas x 1000 gwei out of the paymaster deposit.
        PackedUserOperation memory op = _selfMadeSponsoredOp(1_000 gwei, 1_001 gwei);
        uint256 depositBefore = ep.balanceOf(address(pm));
        vm.expectRevert();
        this.handleExternalBy(op, attackerEoa);
        // Even with fees inside the caps, only the allowlisted relayer may submit.
        op = _selfMadeSponsoredOp(1 gwei, 2 gwei);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEntryPoint.FailedOpWithRevert.selector,
                0,
                "AA33 reverted",
                abi.encodeWithSelector(SponsorPaymaster.BundlerNotAllowed.selector, attackerEoa)
            )
        );
        this.handleExternalBy(op, attackerEoa);
        assertEq(ep.balanceOf(address(pm)), depositBefore, "deposit untouched");
        assertEq(attackerEoa.balance, 0, "attacker collected nothing");
    }

    function test_M3_feesAndLimitsAboveTheCapsAreRefusedEvenFromTheRelayer() public {
        pm.setSponsored(address(attackerAcct), true);
        PackedUserOperation[] memory bad = new PackedUserOperation[](6);
        bad[0] = _selfMadeSponsoredOp(1 gwei, 201 gwei); // maxFeePerGas
        bad[1] = _selfMadeSponsoredOp(11 gwei, 20 gwei); // maxPriorityFeePerGas
        address a = address(attackerAcct);
        bytes memory cd = _single(address(usdc), abi.encodeCall(IERC20.balanceOf, (address(this))));
        bad[2] = _op(a, cd, true);
        bad[2].accountGasLimits = bytes32((uint256(3_000_000) << 128) | uint256(1_500_001)); // callGasLimit
        bad[3] = _op(a, cd, true);
        bad[3].preVerificationGas = 100_001;
        bad[4] = _op(a, cd, true);
        bad[4].paymasterAndData = abi.encodePacked(address(pm), uint128(300_000), uint128(50_001)); // postOp gas
        bad[5] = _op(a, cd, true);
        bad[5].accountGasLimits = bytes32((uint256(3_000_001) << 128) | uint256(1_500_000)); // verification
        uint256 depositBefore = ep.balanceOf(address(pm));
        for (uint256 k; k < bad.length; k++) {
            bad[k] = _sign(bad[k], ATTACKER_P256);
            if (k == 0) {
                vm.expectRevert(
                    abi.encodeWithSelector(
                        IEntryPoint.FailedOpWithRevert.selector,
                        0,
                        "AA33 reverted",
                        abi.encodeWithSelector(
                            SponsorPaymaster.GasAboveCap.selector, "maxFeePerGas", 201 gwei, 200 gwei
                        )
                    )
                );
            } else {
                vm.expectRevert();
            }
            this.handleExternal(bad[k]);
        }
        assertEq(ep.balanceOf(address(pm)), depositBefore);
        // The envelope Passround prepares is inside every cap.
        _handle(_selfMadeSponsoredOp(1 gwei, 2 gwei), bundler);
        assertLt(ep.balanceOf(address(pm)), depositBefore, "sponsored by the paymaster");
    }

    function test_M3_onlyTheOwnerSetsBundlersAndCaps() public {
        address stranger = makeAddr("stranger");
        SponsorPaymaster.GasCaps memory c = SponsorGasCaps.passroundDefaults();
        vm.startPrank(stranger);
        vm.expectRevert();
        pm.setBundler(stranger, true);
        vm.expectRevert();
        pm.setGasCaps(c);
        vm.expectRevert();
        pm.setSponsored(stranger, true);
        vm.stopPrank();
        c.maxPriorityFeePerGas = c.maxFeePerGas + 1;
        vm.expectRevert(SponsorPaymaster.InvalidCaps.selector);
        pm.setGasCaps(c);
        c = SponsorGasCaps.passround(0, 0);
        vm.expectRevert(SponsorPaymaster.InvalidCaps.selector);
        pm.setGasCaps(c);
        assertTrue(pm.bundlers(bundler));
        assertFalse(pm.bundlers(stranger));
        assertEq(pm.gasCaps().maxFeePerGas, 200 gwei);
    }
}
