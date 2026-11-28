// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ClaimVault} from "../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../src/RecipientBindingRegistry.sol";
import {PassroundTypes} from "../src/PassroundTypes.sol";
import {DevToken} from "../src/dev/DevToken.sol";
import {VaultFixture} from "./utils/Fixtures.sol";

/// @notice Drives arbitrary call orderings by senders, recipients, guardian, governance and attackers.
contract VaultHandler is Test {
    ClaimVault public vault;
    RecipientBindingRegistry public registry;
    DevToken public usdc;
    bytes32 public immutable rc;
    bytes32 public immutable tenant;
    uint256 public immutable signerPk;
    address public sender;
    address public guardian;
    address public vaultGovernance;
    address public attacker = makeAddr("attacker");
    uint256[2] public walletPks;
    uint256 public activeWallet; // index into walletPks currently bound

    bytes32[] public ids;
    mapping(bytes32 => uint256) public recipientPkOf;
    mapping(bytes32 => uint8) public terminalStatus; // 0 = not terminal yet
    uint256 public nonce;
    uint256 public calls;
    mapping(bytes32 => uint256) public ok; // successful calls per path (coverage evidence)

    constructor(VaultFixtureView f) {
        vault = f.vaultAddr();
        registry = f.registryAddr();
        usdc = f.usdcAddr();
        rc = f.rcValue();
        tenant = f.tenantValue();
        signerPk = f.signerPkValue();
        sender = f.senderAddr();
        guardian = f.guardianAddr();
        vaultGovernance = f.vaultGovernanceAddr();
        walletPks[0] = f.recipientPkValue();
        walletPks[1] = f.replacementPkValue();
    }

    function _sig(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }

    function _terms(ClaimVault.IntentMode mode, uint96 amount, uint64 expiresAt)
        internal
        returns (ClaimVault.EconomicTerms memory t)
    {
        (address w, uint64 version, bool active) = registry.bindings(rc);
        if (!active) w = vm.addr(walletPks[activeWallet]);
        t.version = 1;
        t.chainId = block.chainid;
        t.vault = address(vault);
        t.bindingRegistry = address(registry);
        t.tenantCommitment = tenant;
        t.adapterAccountCommitment = keccak256("adapter");
        t.channelCode = PassroundTypes.CHANNEL_IMESSAGE;
        t.conversationHash = keccak256("c");
        t.sourceMessageIdHash = keccak256(abi.encode(nonce));
        t.sender = sender;
        t.recipientCommitment = rc;
        t.recipientMappingVersion = version;
        t.recipient = w;
        t.asset = address(usdc);
        t.amount = amount;
        t.purposeDigest = keccak256("p");
        t.mode = mode;
        t.expiresAt = expiresAt;
        t.nonce = bytes32(++nonce);
        t.policyDigest = keccak256("policy");
        t.operationDigest = vault.computeOperationDigest(t);
    }

    function fund(uint96 amountSeed, uint32 ttlSeed) external {
        calls++;
        uint96 amount = uint96(bound(amountSeed, 1, 1_200e6));
        uint64 ttl = uint64(bound(ttlSeed, 60, 3 days));
        ClaimVault.EconomicTerms memory t = _terms(ClaimVault.IntentMode.CLAIM, amount, uint64(block.timestamp) + ttl);
        vm.prank(sender);
        try vault.fundClaim(t) {
            ids.push(t.operationDigest);
            recipientPkOf[t.operationDigest] = walletPks[activeWallet];
            ok[keccak256("fund")]++;
        } catch {}
    }

    function payDirect(uint96 amountSeed) external {
        calls++;
        uint96 amount = uint96(bound(amountSeed, 1, 1_200e6));
        ClaimVault.EconomicTerms memory t =
            _terms(ClaimVault.IntentMode.DIRECT, amount, uint64(block.timestamp + 1 hours));
        vm.prank(sender);
        try vault.payDirect(t) {
            terminalStatus[t.operationDigest] = uint8(ClaimVault.IntentStatus.SETTLED);
            ids.push(t.operationDigest);
            ok[keccak256("direct")]++;
        } catch {}
    }

    /// Reserved payment (DR-0003): no wallet in the terms; only the sender can release later.
    function reserve(uint96 amountSeed, uint32 ttlSeed) external {
        calls++;
        uint96 amount = uint96(bound(amountSeed, 1, 1_200e6));
        uint64 ttl = uint64(bound(ttlSeed, 60, 3 days));
        ClaimVault.EconomicTerms memory t = _terms(ClaimVault.IntentMode.RESERVE, amount, uint64(block.timestamp) + ttl);
        t.recipient = address(0);
        t.recipientMappingVersion = 0;
        t.operationDigest = vault.computeOperationDigest(t);
        vm.prank(sender);
        try vault.reserve(t) {
            ids.push(t.operationDigest);
            ok[keccak256("reserve")]++;
        } catch {}
    }

    /// Any caller tries to release to the current wallet, the previous wallet or the attacker.
    function release(uint256 idSeed, uint256 callerSeed, uint256 walletSeed) external {
        calls++;
        bytes32 id = _pick(idSeed);
        (, uint64 version,) = registry.bindings(rc);
        uint256 w = walletSeed % 3;
        address wallet = w == 2 ? attacker : vm.addr(walletPks[(activeWallet + w) % 2]);
        vm.prank(_caller(callerSeed, id));
        try vault.release(id, wallet, version) {
            ok[keccak256("release")]++;
        } catch {}
        _settle(id);
    }

    function _pick(uint256 seed) internal view returns (bytes32) {
        return ids.length == 0 ? bytes32(seed) : ids[seed % ids.length];
    }

    function _caller(uint256 seed, bytes32 id) internal view returns (address) {
        uint256 k = seed % 6;
        if (k == 0) return sender;
        if (k == 1) return vm.addr(recipientPkOf[id] == 0 ? walletPks[0] : recipientPkOf[id]);
        if (k == 2) return guardian;
        if (k == 3) return vaultGovernance;
        if (k == 4) return attacker;
        return vm.addr(walletPks[(activeWallet + 1) % 2]);
    }

    function _settle(bytes32 id) internal {
        ClaimVault.IntentStatus st = vault.getIntent(id).status;
        bool terminal = st == ClaimVault.IntentStatus.SETTLED || st == ClaimVault.IntentStatus.CLAIMED
            || st == ClaimVault.IntentStatus.REFUNDED || st == ClaimVault.IntentStatus.CANCELLED
            || st == ClaimVault.IntentStatus.RELEASED;
        if (terminal && terminalStatus[id] == 0) terminalStatus[id] = uint8(st);
    }

    function claim(uint256 idSeed, uint256 callerSeed) external {
        calls++;
        bytes32 id = _pick(idSeed);
        vm.prank(_caller(callerSeed, id));
        try vault.claim(id) {
            ok[keccak256("claim")]++;
        } catch {}
        _settle(id);
    }

    function refund(uint256 idSeed, uint256 callerSeed) external {
        calls++;
        bytes32 id = _pick(idSeed);
        vm.prank(_caller(callerSeed, id));
        try vault.refundExpired(id) {
            ok[keccak256("refund")]++;
        } catch {}
        _settle(id);
    }

    function cancel(uint256 idSeed, uint256 callerSeed, bool validConsent) external {
        calls++;
        bytes32 id = _pick(idSeed);
        uint64 ce = uint64(block.timestamp + 30 minutes);
        uint256 pk = validConsent && recipientPkOf[id] != 0 ? recipientPkOf[id] : 0xBAD;
        bytes memory c = _sig(pk, vault.cancelConsentDigest(id, ce));
        vm.prank(_caller(callerSeed, id));
        try vault.cancelByConsent(id, ce, c) {
            ok[keccak256("cancel")]++;
        } catch {}
        _settle(id);
    }

    function warp(uint32 secondsSeed) external {
        calls++;
        vm.warp(block.timestamp + bound(secondsSeed, 1, 2 days));
    }

    function governanceAction(uint256 seed) external {
        calls++;
        address who = _caller(seed >> 8, bytes32(0));
        uint256 k = seed % 4;
        vm.prank(who);
        if (k == 0) {
            try vault.pauseFunding() {} catch {}
        } else if (k == 1) {
            try vault.proposeFundingUnpause() {} catch {}
        } else if (k == 2) {
            try vault.cancelFundingUnpause() {} catch {}
        } else {
            try vault.executeFundingUnpause() {} catch {}
        }
    }

    function rotateBinding() external {
        calls++;
        uint256 next = (activeWallet + 1) % 2;
        (, uint64 version,) = registry.bindings(rc);
        RecipientBindingRegistry.BindingUpdate memory u = RecipientBindingRegistry.BindingUpdate({
            tenantCommitment: tenant,
            recipientCommitment: rc,
            expectedVersion: version,
            newVersion: version + 1,
            newWallet: vm.addr(walletPks[next]),
            nonce: keccak256(abi.encode(version, next)),
            expiresAt: uint64(block.timestamp + 1 hours),
            chainId: block.chainid,
            registry: address(registry)
        });
        bytes32 d = this.hashUpdate(u);
        try registry.registerOrRotate(u, _sig(signerPk, d), _sig(walletPks[next], d)) {
            activeWallet = next;
            ok[keccak256("rotate")]++;
        } catch {}
    }

    function hashUpdate(RecipientBindingRegistry.BindingUpdate calldata u) external view returns (bytes32) {
        return registry.hashUpdate(u);
    }
}

interface VaultFixtureView {
    function vaultAddr() external view returns (ClaimVault);
    function registryAddr() external view returns (RecipientBindingRegistry);
    function usdcAddr() external view returns (DevToken);
    function rcValue() external view returns (bytes32);
    function tenantValue() external view returns (bytes32);
    function signerPkValue() external view returns (uint256);
    function senderAddr() external view returns (address);
    function guardianAddr() external view returns (address);
    function vaultGovernanceAddr() external view returns (address);
    function recipientPkValue() external view returns (uint256);
    function replacementPkValue() external view returns (uint256);
}

contract ClaimVaultInvariantTest is StdInvariant, VaultFixture, VaultFixtureView {
    VaultHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new VaultHandler(this);
        vm.prank(sender);
        usdc.approve(address(vault), type(uint256).max);
        targetContract(address(handler));
    }

    function vaultAddr() external view returns (ClaimVault) {
        return vault;
    }

    function registryAddr() external view returns (RecipientBindingRegistry) {
        return registry;
    }

    function usdcAddr() external view returns (DevToken) {
        return usdc;
    }

    function rcValue() external pure returns (bytes32) {
        return RC;
    }

    function tenantValue() external pure returns (bytes32) {
        return TENANT;
    }

    function signerPkValue() external view returns (uint256) {
        return signerPk;
    }

    function senderAddr() external view returns (address) {
        return sender;
    }

    function guardianAddr() external view returns (address) {
        return guardian;
    }

    function vaultGovernanceAddr() external view returns (address) {
        return vaultGovernance;
    }

    function recipientPkValue() external view returns (uint256) {
        return recipientPk;
    }

    function replacementPkValue() external view returns (uint256) {
        return replacementPk;
    }

    /// Coverage evidence: a fixed pseudo-random sequence succeeds on every economic path.
    function test_handlerExercisesEveryEconomicPath() public {
        for (uint256 k; k < 400; k++) {
            uint256 r = uint256(keccak256(abi.encode("passround-coverage-2", k)));
            uint256 op = r % 9;
            if (op == 0) handler.fund(uint96(r >> 8), uint32(r >> 40));
            else if (op == 1) handler.payDirect(uint96(r >> 8));
            else if (op == 2) handler.claim(r >> 8, 1);
            else if (op == 3) handler.refund(r >> 8, 0);
            else if (op == 4) handler.cancel(r >> 8, 0, true);
            else if (op == 5) handler.warp(uint32(r >> 8));
            else if (op == 6) handler.reserve(uint96(r >> 8), uint32(r >> 40));
            else if (op == 7) handler.release(r >> 8, 0, 0);
            else handler.rotateBinding();
            invariant_conservation();
            invariant_outstandingMatchesFundedIntents();
            invariant_hardCapsHold();
        }
        string[8] memory paths = ["fund", "direct", "claim", "refund", "cancel", "rotate", "reserve", "release"];
        for (uint256 i; i < 8; i++) {
            assertGt(handler.ok(keccak256(bytes(paths[i]))), 0, paths[i]);
        }
    }

    /// INV-02: funded = claimable + paid + claimed + refunded + protocolFees(=0); vault balance = escrow.
    function invariant_conservation() public view {
        assertConservation();
    }

    /// Escrow equals the exact sum of FUNDED and RESERVED intents (independently recomputed).
    function invariant_outstandingMatchesFundedIntents() public view {
        uint256 sum;
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; i++) {
            ClaimVault.Intent memory it = vault.getIntent(handler.ids(i));
            if (it.status == ClaimVault.IntentStatus.FUNDED || it.status == ClaimVault.IntentStatus.RESERVED) {
                sum += it.amount;
            }
        }
        assertEq(sum, vault.outstandingEscrow());
    }

    /// INV-07 / INV-01: a terminal outcome never changes; claimed never also refunds.
    function invariant_terminalOutcomesAreStableAndExclusive() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; i++) {
            bytes32 id = handler.ids(i);
            uint8 recorded = handler.terminalStatus(id);
            if (recorded != 0) assertEq(uint8(vault.getIntent(id).status), recorded);
            assertTrue(vault.isOperationUsed(id));
        }
    }

    /// NFR-07: immutable ceilings are never exceeded under any ordering.
    function invariant_hardCapsHold() public view {
        assertLe(vault.outstandingEscrow(), MAX_OUTSTANDING);
        assertLe(vault.epochVolume(vault.currentEpoch()), MAX_EPOCH);
    }

    /// No value appears or disappears: actors + vault hold exactly the minted supply.
    function invariant_tokenSupplyConserved() public view {
        uint256 held = usdc.balanceOf(sender) + usdc.balanceOf(recipient) + usdc.balanceOf(replacement)
            + usdc.balanceOf(address(vault)) + usdc.balanceOf(handler.attacker());
        assertEq(held, usdc.totalSupply());
        assertEq(usdc.balanceOf(handler.attacker()), 0, "attacker never receives value");
        assertEq(usdc.balanceOf(guardian) + usdc.balanceOf(vaultGovernance), 0, "operators never receive value");
    }
}
