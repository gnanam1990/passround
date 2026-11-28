// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PassroundVault} from "../../src/PassroundVault.sol";
import {IPassroundVault} from "../../src/IPassroundVault.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";
import {MockB20} from "../mocks/MockB20.sol";

/// @notice Drives the vault with random funds, claims, verdict refunds, expiry refunds, cancels, time jumps,
///         multiplier changes and owner pause/revoke/propose, and records anything an invariant forbids.
contract VaultHandler is Test {
    uint256 internal constant MAX_GIFTS = 20;
    uint256 internal constant SIGNER_PK = 0xA11CE;

    PassroundVault public vault;
    MockB20[2] public stocks;
    address public owner;
    address[3] internal senders;

    struct GiftRef {
        bytes32 id;
        address sender;
        address asset;
        uint96 perSlot;
        uint16 slots;
        uint64 notBefore;
        uint64 expiresAt;
    }

    GiftRef[] internal gifts;
    mapping(address asset => uint256) public pulled;
    mapping(address asset => uint256) public paid;
    mapping(bytes32 giftId => mapping(uint16 slot => uint256)) public payouts;
    /// The terminal state each settled slot reached (NONE while the handler has not settled it).
    mapping(bytes32 giftId => mapping(uint16 slot => IPassroundVault.SlotState)) public settledAs;
    mapping(bytes32 giftId => mapping(bytes32 identity => uint256)) public identityTakes;

    bool public claimOutsideWindow; // invariant 3
    bool public refundToOther; // invariant 4
    bool public refundBlocked; // invariant 5
    bool public identityTwice; // invariant 6
    bool public payoutTwice; // invariant 2
    uint256 internal nonce;
    /// Successful calls per action, so a test can prove the handler reaches the success paths.
    mapping(bytes4 action => uint256) public successes;

    constructor(PassroundVault v, MockB20 a, MockB20 b, address o) {
        vault = v;
        stocks[0] = a;
        stocks[1] = b;
        owner = o;
        senders[0] = makeAddr("s0");
        senders[1] = makeAddr("s1");
        senders[2] = makeAddr("s2");
    }

    function giftCount() external view returns (uint256) {
        return gifts.length;
    }

    function giftAt(uint256 i) external view returns (GiftRef memory) {
        return gifts[i];
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return PassroundTypes.typedDigest(vault.domainSeparator(), structHash);
    }

    function _sign(bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _pick(uint256 seed) internal view returns (GiftRef memory g, bool ok) {
        if (gifts.length == 0) return (g, false);
        return (gifts[seed % gifts.length], true);
    }

    function _settled(GiftRef memory g, uint16 slot, IPassroundVault.SlotState s) internal {
        if (++payouts[g.id][slot] > 1) payoutTwice = true;
        settledAs[g.id][slot] = s;
        paid[g.asset] += g.perSlot;
    }

    function fund(uint256 who, uint256 assetSeed, uint96 perSlot, uint16 slots, uint32 delay, uint32 window) external {
        if (gifts.length >= MAX_GIFTS) return;
        address s = senders[who % 3];
        MockB20 token = stocks[assetSeed % 2];
        slots = uint16(bound(slots, 1, 8));
        perSlot = uint96(bound(perSlot, 1, 3e8));
        IPassroundVault.GiftTerms memory t = IPassroundVault.GiftTerms({
            asset: address(token),
            amountPerSlot: perSlot,
            slots: slots,
            notBefore: uint64(block.timestamp + bound(delay, 0, 2 days)),
            expiresAt: 0,
            audience: bytes32(0),
            messageHash: bytes32(0),
            salt: bytes32(++nonce),
            channel: 1
        });
        t.expiresAt = t.notBefore + uint64(bound(window, 1 hours, 5 days));
        uint256 total = uint256(perSlot) * slots;
        token.mint(s, total);
        vm.startPrank(s);
        token.approve(address(vault), total);
        try vault.fund(t) returns (bytes32 id) {
            gifts.push(GiftRef(id, s, address(token), perSlot, slots, vault.gift(id).notBefore, t.expiresAt));
            pulled[address(token)] += total;
            successes[this.fund.selector]++;
        } catch {}
        vm.stopPrank();
    }

    function claim(uint256 giftSeed, uint16 slot, uint8 identitySeed, uint8 recipientSeed) external {
        (GiftRef memory g, bool ok) = _pick(giftSeed);
        if (!ok) return;
        slot = uint16(bound(slot, 0, g.slots - 1));
        bytes32 identity = keccak256(abi.encode("identity", identitySeed % 6));
        address recipient = address(uint160(0x5000 + (recipientSeed % 8)));
        PassroundTypes.ClaimTicket memory t = PassroundTypes.ClaimTicket(
            g.id, slot, recipient, identity, uint64(block.timestamp + 600), bytes32(++nonce)
        );
        bytes memory sig = _sign(_digest(PassroundTypes.hashClaimTicket(t)));
        uint256 before = MockB20(g.asset).balanceOf(recipient);
        vm.prank(recipient);
        try vault.claim(t, sig) {
            if (block.timestamp < g.notBefore || block.timestamp > g.expiresAt) claimOutsideWindow = true;
            if (++identityTakes[g.id][identity] > 1) identityTwice = true;
            if (MockB20(g.asset).balanceOf(recipient) - before != g.perSlot) payoutTwice = true;
            _settled(g, slot, IPassroundVault.SlotState.CLAIMED);
            successes[this.claim.selector]++;
        } catch {}
    }

    function refundIneligible(uint256 giftSeed, uint16 slot, uint8 identitySeed) external {
        (GiftRef memory g, bool ok) = _pick(giftSeed);
        if (!ok) return;
        slot = uint16(bound(slot, 0, g.slots - 1));
        bytes32 identity = keccak256(abi.encode("identity", identitySeed % 6));
        PassroundTypes.IneligibleVerdict memory v =
            PassroundTypes.IneligibleVerdict(g.id, slot, identity, keccak256("DECLINED"), uint64(block.timestamp));
        bytes memory sig = _sign(_digest(PassroundTypes.hashIneligibleVerdict(v)));
        uint256 before = MockB20(g.asset).balanceOf(g.sender);
        try vault.refundIneligible(v, sig) {
            if (MockB20(g.asset).balanceOf(g.sender) - before != g.perSlot) refundToOther = true;
            if (++identityTakes[g.id][identity] > 1) identityTwice = true;
            _settled(g, slot, IPassroundVault.SlotState.REFUNDED_INELIGIBLE);
            successes[this.refundIneligible.selector]++;
        } catch {}
    }

    function refundExpired(uint256 giftSeed, uint16 slot) external {
        (GiftRef memory g, bool ok) = _pick(giftSeed);
        if (!ok) return;
        slot = uint16(bound(slot, 0, g.slots - 1));
        bool shouldWork = block.timestamp > g.expiresAt && vault.slotState(g.id, slot) == IPassroundVault.SlotState.OPEN;
        uint16[] memory list = new uint16[](1);
        list[0] = slot;
        uint256 before = MockB20(g.asset).balanceOf(g.sender);
        try vault.refundExpired(g.id, list) {
            if (MockB20(g.asset).balanceOf(g.sender) - before != g.perSlot) refundToOther = true;
            _settled(g, slot, IPassroundVault.SlotState.REFUNDED_EXPIRED);
            successes[this.refundExpired.selector]++;
        } catch {
            if (shouldWork) refundBlocked = true;
        }
    }

    function cancel(uint256 giftSeed, uint16 slot) external {
        (GiftRef memory g, bool ok) = _pick(giftSeed);
        if (!ok) return;
        slot = uint16(bound(slot, 0, g.slots - 1));
        bool shouldWork = vault.slotState(g.id, slot) == IPassroundVault.SlotState.OPEN;
        uint16[] memory list = new uint16[](1);
        list[0] = slot;
        uint256 before = MockB20(g.asset).balanceOf(g.sender);
        vm.prank(g.sender);
        try vault.cancel(g.id, list) {
            if (MockB20(g.asset).balanceOf(g.sender) - before != g.perSlot) refundToOther = true;
            _settled(g, slot, IPassroundVault.SlotState.CANCELLED);
            successes[this.cancel.selector]++;
        } catch {
            if (shouldWork) refundBlocked = true;
        }
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 3 days));
    }

    function setMultiplier(uint256 assetSeed, uint256 m) external {
        stocks[assetSeed % 2].setUiMultiplier(bound(m, 1e16, 1e20));
    }

    function ownerAction(uint8 action) external {
        uint8 a = action % 4;
        vm.startPrank(owner);
        if (a == 0) vault.setFundingPaused(true);
        else if (a == 1) vault.setFundingPaused(false);
        else if (a == 2) vault.revokeSigner();
        else vault.proposeSigner(vm.addr(SIGNER_PK)); // the same key comes back after 2 days
        vm.stopPrank();
    }
}

/// @notice 02-TDD.md 3.4 invariants 1–7 (DoD: at least 256 runs × depth 100).
contract PassroundVaultInvariantTest is Test {
    PassroundVault internal vault;
    VaultHandler internal handler;
    MockB20 internal a;
    MockB20 internal b;

    function setUp() public {
        vm.warp(1_800_000_000);
        address owner = makeAddr("owner");
        a = new MockB20("NVDAc");
        b = new MockB20("TSLAc");
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](2);
        IPassroundVault.AssetConfig memory cfg = IPassroundVault.AssetConfig(true, 3e8, 25e8, 50e8, 300e8);
        assets[0] = IPassroundVault.InitialAsset(address(a), cfg);
        assets[1] = IPassroundVault.InitialAsset(address(b), cfg);
        vault = new PassroundVault(owner, vm.addr(0xA11CE), assets);
        handler = new VaultHandler(vault, a, b, owner);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](8);
        selectors[0] = VaultHandler.fund.selector;
        selectors[1] = VaultHandler.claim.selector;
        selectors[2] = VaultHandler.refundIneligible.selector;
        selectors[3] = VaultHandler.refundExpired.selector;
        selectors[4] = VaultHandler.cancel.selector;
        selectors[5] = VaultHandler.warp.selector;
        selectors[6] = VaultHandler.setMultiplier.selector;
        selectors[7] = VaultHandler.ownerAction.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// Invariants 1 and 7: the balance covers open slots, open = Σ open slots, and raw in = raw out + raw open
    /// whatever the multipliers did.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_balancesAndOpenAmounts() public view {
        MockB20[2] memory tokens = [a, b];
        for (uint256 t = 0; t < 2; t++) {
            address asset = address(tokens[t]);
            uint256 sumOpen;
            for (uint256 i = 0; i < handler.giftCount(); i++) {
                VaultHandler.GiftRef memory g = handler.giftAt(i);
                if (g.asset != asset) continue;
                for (uint16 s = 0; s < g.slots; s++) {
                    if (vault.slotState(g.id, s) == IPassroundVault.SlotState.OPEN) sumOpen += g.perSlot;
                }
            }
            assertEq(vault.openAmount(asset), sumOpen, "open amount");
            assertGe(tokens[t].balanceOf(address(vault)), vault.openAmount(asset), "balance covers open");
            assertEq(handler.pulled(asset), handler.paid(asset) + vault.openAmount(asset), "raw in = raw out + open");
            assertEq(tokens[t].balanceOf(address(vault)), handler.pulled(asset) - handler.paid(asset), "exact raw");
        }
    }

    /// Invariant 2: a slot pays out at most once and only moves from OPEN to one terminal state.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_slotsSettleOnce() public view {
        assertFalse(handler.payoutTwice(), "a slot paid twice");
        for (uint256 i = 0; i < handler.giftCount(); i++) {
            VaultHandler.GiftRef memory g = handler.giftAt(i);
            for (uint16 s = 0; s < g.slots; s++) {
                IPassroundVault.SlotState live = vault.slotState(g.id, s);
                IPassroundVault.SlotState settled = handler.settledAs(g.id, s);
                if (settled == IPassroundVault.SlotState.NONE) {
                    assertEq(uint8(live), uint8(IPassroundVault.SlotState.OPEN), "closed without a payout");
                } else {
                    assertEq(uint8(live), uint8(settled), "terminal state changed");
                }
            }
        }
    }

    /// Invariant 3: no claim before notBefore or after expiresAt.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_claimsOnlyInsideTheWindow() public view {
        assertFalse(handler.claimOutsideWindow());
    }

    /// Invariant 4: refunds go only to the gift's sender.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_refundsOnlyToTheSender() public view {
        assertFalse(handler.refundToOther());
    }

    /// Invariant 5: expiry refunds and cancels are never blocked by pause or signer revocation.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_refundsAndCancelsNeverBlocked() public view {
        assertFalse(handler.refundBlocked());
    }

    /// Invariant 6: one identity takes at most one slot per gift.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_oneSlotPerIdentity() public view {
        assertFalse(handler.identityTwice());
    }

    /// The handler is not a no-op: a fixed sequence reaches every success path.
    function test_handlerReachesEverySuccessPath() public {
        handler.fund(0, 0, 1e8, 4, 0, 2 days);
        handler.claim(0, 0, 1, 1);
        handler.refundIneligible(0, 1, 2);
        handler.cancel(0, 2);
        handler.warp(3 days);
        handler.refundExpired(0, 3);
        assertEq(handler.successes(VaultHandler.fund.selector), 1);
        assertEq(handler.successes(VaultHandler.claim.selector), 1);
        assertEq(handler.successes(VaultHandler.refundIneligible.selector), 1);
        assertEq(handler.successes(VaultHandler.cancel.selector), 1);
        assertEq(handler.successes(VaultHandler.refundExpired.selector), 1);
        assertEq(a.balanceOf(address(vault)), 0);
        invariant_balancesAndOpenAmounts();
        invariant_slotsSettleOnce();
    }
}
