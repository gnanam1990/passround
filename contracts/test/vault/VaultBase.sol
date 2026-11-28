// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PassroundVault} from "../../src/PassroundVault.sol";
import {IPassroundVault} from "../../src/IPassroundVault.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";
import {MockB20} from "../mocks/MockB20.sol";

/// @notice Shared set-up for the PassroundVault tests: one stock, an owner, a compliance signer and three people.
abstract contract VaultBase is Test {
    uint96 internal constant SHARE = 1e8; // one share in raw 8-decimal units
    uint96 internal constant MAX_PER_SLOT = 10 * SHARE;
    uint128 internal constant MAX_GIFT_TOTAL = 25 * uint128(SHARE);
    uint128 internal constant MAX_SENDER_OPEN = 50 * uint128(SHARE);
    uint128 internal constant MAX_ASSET_OPEN = 300 * uint128(SHARE);
    uint8 internal constant TELEGRAM = 1;

    PassroundVault internal vault;
    MockB20 internal stock;
    address internal owner = makeAddr("owner");
    uint256 internal signerPk = 0xA11CE;
    address internal signer;
    address internal sender = makeAddr("sender");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");
    uint256 internal nonceCounter;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerPk);
        stock = new MockB20("NVDAc");
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](1);
        assets[0] = IPassroundVault.InitialAsset(address(stock), defaultConfig());
        vault = new PassroundVault(owner, signer, assets);
    }

    function defaultConfig() internal pure returns (IPassroundVault.AssetConfig memory) {
        return IPassroundVault.AssetConfig(true, MAX_PER_SLOT, MAX_GIFT_TOTAL, MAX_SENDER_OPEN, MAX_ASSET_OPEN);
    }

    function terms(uint96 perSlot, uint16 slots) internal view returns (IPassroundVault.GiftTerms memory) {
        return IPassroundVault.GiftTerms({
            asset: address(stock),
            amountPerSlot: perSlot,
            slots: slots,
            notBefore: 0,
            expiresAt: uint64(block.timestamp + 7 days),
            audience: keccak256("chat:1"),
            messageHash: keccak256("happy birthday"),
            salt: bytes32(uint256(1)),
            channel: TELEGRAM
        });
    }

    function fundAs(address who, IPassroundVault.GiftTerms memory t) internal returns (bytes32) {
        MockB20 token = MockB20(t.asset);
        uint256 total = uint256(t.amountPerSlot) * t.slots;
        token.mint(who, total);
        vm.startPrank(who);
        token.approve(address(vault), total);
        bytes32 id = vault.fund(t);
        vm.stopPrank();
        return id;
    }

    function fundDefault(uint16 slots) internal returns (bytes32) {
        return fundAs(sender, terms(SHARE, slots));
    }

    function ticket(bytes32 giftId, uint16 slot, address recipient, bytes32 identity)
        internal
        returns (PassroundTypes.ClaimTicket memory)
    {
        return PassroundTypes.ClaimTicket({
            giftId: giftId,
            slot: slot,
            recipient: recipient,
            identity: identity,
            validUntil: uint64(block.timestamp + 600),
            nonce: keccak256(abi.encode("nonce", ++nonceCounter))
        });
    }

    function sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function ticketDigest(PassroundTypes.ClaimTicket memory t, uint256 chainId) internal view returns (bytes32) {
        return PassroundTypes.typedDigest(
            PassroundTypes.domainSeparator(chainId, address(vault)), PassroundTypes.hashClaimTicket(t)
        );
    }

    function verdictDigest(PassroundTypes.IneligibleVerdict memory v) internal view returns (bytes32) {
        return PassroundTypes.typedDigest(
            PassroundTypes.domainSeparator(block.chainid, address(vault)), PassroundTypes.hashIneligibleVerdict(v)
        );
    }

    function signTicket(PassroundTypes.ClaimTicket memory t) internal view returns (bytes memory) {
        return sign(signerPk, ticketDigest(t, block.chainid));
    }

    function claimAs(bytes32 giftId, uint16 slot, address who, bytes32 identity) internal {
        PassroundTypes.ClaimTicket memory t = ticket(giftId, slot, who, identity);
        bytes memory sig = signTicket(t);
        vm.prank(who);
        vault.claim(t, sig);
    }

    function verdict(bytes32 giftId, uint16 slot, bytes32 identity)
        internal
        view
        returns (PassroundTypes.IneligibleVerdict memory)
    {
        return PassroundTypes.IneligibleVerdict({
            giftId: giftId,
            slot: slot,
            identity: identity,
            reason: keccak256("DECLARED_EXCLUDED_COUNTRY"),
            issuedAt: uint64(block.timestamp)
        });
    }

    function one(uint16 s) internal pure returns (uint16[] memory a) {
        a = new uint16[](1);
        a[0] = s;
    }

    function two(uint16 s0, uint16 s1) internal pure returns (uint16[] memory a) {
        a = new uint16[](2);
        a[0] = s0;
        a[1] = s1;
    }
}
