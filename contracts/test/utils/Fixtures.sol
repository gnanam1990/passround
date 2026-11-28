// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, Vm} from "forge-std/Test.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {ClaimVault} from "../../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../../src/RecipientBindingRegistry.sol";
import {IRecipientBindingRegistry} from "../../src/IRecipientBindingRegistry.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";
import {DevToken} from "../../src/dev/DevToken.sol";

/// @notice Software WebAuthn authenticator for tests (P-256 via forge cheatcodes).
library WebAuthnSigner {
    uint256 internal constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;

    function authenticatorData(uint32 counter) internal pure returns (bytes memory) {
        return abi.encodePacked(sha256("approve.passround.test"), bytes1(0x05), counter);
    }

    function clientDataJSON(bytes32 challenge) internal pure returns (string memory) {
        return string.concat(
            '{"type":"webauthn.get","challenge":"',
            Base64.encodeURL(abi.encodePacked(challenge)),
            '","origin":"https://approve.passround.test","crossOrigin":false}'
        );
    }

    function sign(Vm vm, uint256 pk, bytes32 challenge) internal pure returns (bytes memory) {
        bytes memory authData = authenticatorData(1);
        string memory json = clientDataJSON(challenge);
        bytes32 h = sha256(abi.encodePacked(authData, sha256(bytes(json))));
        (bytes32 r, bytes32 s) = vm.signP256(pk, h);
        if (uint256(s) > P256_N / 2) s = bytes32(P256_N - uint256(s));
        return abi.encode(r, s, uint256(23), uint256(1), authData, json);
    }
}

abstract contract VaultFixture is Test {
    DevToken internal usdc;
    RecipientBindingRegistry internal registry;
    ClaimVault internal vault;

    bytes32 internal constant TENANT = keccak256("passround.test.tenant");
    uint96 internal constant MAX_PER_INTENT = 1_000e6;
    uint96 internal constant MAX_OUTSTANDING = 2_500e6;
    uint96 internal constant MAX_EPOCH = 4_000e6;
    uint64 internal constant EPOCH = 1 days;

    uint256 internal signerPk = 0xB1D5;
    address internal bindingSigner;
    address internal governance = makeAddr("governance");
    address internal guardian = makeAddr("guardian");
    address internal vaultGovernance = makeAddr("vaultGovernance");

    uint256 internal senderPk = 0xA11CE;
    address internal sender;
    uint256 internal recipientPk = 0xB0B;
    address internal recipient;
    uint256 internal replacementPk = 0xCA201;
    address internal replacement;

    bytes32 internal constant RC = keccak256("recipient-commitment:bob");
    uint256 internal nonceCounter;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        bindingSigner = vm.addr(signerPk);
        sender = vm.addr(senderPk);
        recipient = vm.addr(recipientPk);
        replacement = vm.addr(replacementPk);
        usdc = new DevToken();
        registry = new RecipientBindingRegistry(TENANT, governance, bindingSigner);
        vault = new ClaimVault(
            IRecipientBindingRegistry(address(registry)),
            TENANT,
            address(usdc),
            MAX_PER_INTENT,
            MAX_OUTSTANDING,
            MAX_EPOCH,
            EPOCH,
            guardian,
            vaultGovernance
        );
        usdc.mint(sender, 1_000_000e6);
        vm.prank(sender);
        usdc.approve(address(vault), type(uint256).max);
        bind(RC, recipient, recipientPk);
    }

    function sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function updateFor(bytes32 rc, address wallet)
        internal
        view
        returns (RecipientBindingRegistry.BindingUpdate memory u)
    {
        (, uint64 version,) = registry.bindings(rc);
        u = RecipientBindingRegistry.BindingUpdate({
            tenantCommitment: TENANT,
            recipientCommitment: rc,
            expectedVersion: version,
            newVersion: version + 1,
            newWallet: wallet,
            nonce: keccak256(abi.encode(rc, version, wallet)),
            expiresAt: uint64(block.timestamp + 1 hours),
            chainId: block.chainid,
            registry: address(registry)
        });
    }

    function bind(bytes32 rc, address wallet, uint256 walletPk) internal returns (uint64) {
        RecipientBindingRegistry.BindingUpdate memory u = updateFor(rc, wallet);
        bytes32 d = this.hashUpdateExternal(u);
        registry.registerOrRotate(u, sig(signerPk, d), sig(walletPk, d));
        return u.newVersion;
    }

    function hashUpdateExternal(RecipientBindingRegistry.BindingUpdate calldata u) external view returns (bytes32) {
        return registry.hashUpdate(u);
    }

    function revoke(bytes32 rc) internal returns (uint64) {
        (, uint64 version,) = registry.bindings(rc);
        RecipientBindingRegistry.BindingRevocation memory r = RecipientBindingRegistry.BindingRevocation({
            tenantCommitment: TENANT,
            recipientCommitment: rc,
            expectedVersion: version,
            newVersion: version + 1,
            nonce: keccak256(abi.encode("revoke", rc, version)),
            expiresAt: uint64(block.timestamp + 1 hours),
            chainId: block.chainid,
            registry: address(registry)
        });
        registry.revokeBinding(r, sig(signerPk, this.hashRevocationExternal(r)));
        return r.newVersion;
    }

    function hashRevocationExternal(RecipientBindingRegistry.BindingRevocation calldata r)
        external
        view
        returns (bytes32)
    {
        return registry.hashRevocation(r);
    }

    function terms(ClaimVault.IntentMode mode, uint96 amount, uint64 expiresAt)
        internal
        returns (ClaimVault.EconomicTerms memory t)
    {
        return termsFor(sender, RC, recipient, mode, amount, expiresAt);
    }

    function termsFor(address from, bytes32 rc, address to, ClaimVault.IntentMode mode, uint96 amount, uint64 expiresAt)
        internal
        returns (ClaimVault.EconomicTerms memory t)
    {
        (, uint64 version,) = registry.bindings(rc);
        t = ClaimVault.EconomicTerms({
            version: 1,
            operationDigest: bytes32(0),
            chainId: block.chainid,
            vault: address(vault),
            bindingRegistry: address(registry),
            tenantCommitment: TENANT,
            adapterAccountCommitment: keccak256("adapter"),
            channelCode: PassroundTypes.CHANNEL_TELEGRAM,
            conversationHash: keccak256("conversation"),
            sourceMessageIdHash: keccak256("message"),
            sender: from,
            recipientCommitment: rc,
            recipientMappingVersion: version,
            recipient: to,
            asset: address(usdc),
            amount: amount,
            purposeDigest: keccak256("purpose"),
            mode: mode,
            expiresAt: expiresAt,
            nonce: bytes32(++nonceCounter),
            policyDigest: keccak256("policy")
        });
        t.operationDigest = vault.computeOperationDigest(t);
    }

    function fundClaimAs(address from, ClaimVault.EconomicTerms memory t) internal {
        vm.prank(from);
        vault.fundClaim(t);
    }

    function consent(uint256 pk, bytes32 intentId, uint64 consentExpiry) internal view returns (bytes memory) {
        return sig(pk, vault.cancelConsentDigest(intentId, consentExpiry));
    }

    function assertConservation() internal view {
        assertEq(
            vault.totalFunded(),
            uint256(vault.outstandingEscrow()) + vault.totalPaid() + vault.totalClaimed() + vault.totalRefunded()
                + vault.protocolFees(),
            "INV-02 conservation"
        );
        assertEq(usdc.balanceOf(address(vault)), vault.outstandingEscrow(), "vault balance == outstanding escrow");
    }
}
