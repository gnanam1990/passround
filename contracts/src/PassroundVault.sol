// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IB20} from "./interfaces/IB20.sol";
import {IPassroundVault} from "./IPassroundVault.sol";
import {PassroundTypes} from "./PassroundTypes.sol";

/// @title PassroundVault — escrow for tokenized-stock gifts (02-TDD.md section 3).
/// @notice A sender funds a gift of N equal slots of one allowlisted B20 stock. Each slot ends exactly once: claimed by
///         a person holding a ticket from the compliance signer, refunded to the sender on a signed "not eligible"
///         verdict, refunded to the sender by anyone after expiry, or cancelled by the sender.
///         The owner can tighten limits and pause new gifts at once, can loosen limits, add assets and change the
///         signer only after a public 2-day delay, and has no function that moves gift funds.
///         No fee, no upgrade, no admin rescue.
contract PassroundVault is IPassroundVault, Ownable2Step, ReentrancyGuard {
    /// @notice Channel codes for `GiftTerms.channel`.
    uint8 public constant CHANNEL_TELEGRAM = 1;
    uint8 public constant CHANNEL_DISCORD = 2;
    uint8 public constant CHANNEL_SLACK = 3;
    uint8 public constant CHANNEL_LINE = 4;
    uint8 public constant CHANNEL_WEB = 5;
    uint8 public constant CHANNEL_LINK = 6;

    struct PendingConfig {
        bytes32 configHash;
        uint64 executableAt;
    }

    mapping(bytes32 giftId => Gift) private _gifts;
    /// Terminal slot states only; a slot of a known gift with no entry here is OPEN.
    mapping(bytes32 giftId => mapping(uint16 slot => SlotState)) private _closed;
    mapping(address asset => AssetConfig) private _assets;
    mapping(address asset => PendingConfig) private _pending;
    mapping(address asset => uint256) private _openAmount;
    mapping(address sender => mapping(address asset => uint256)) private _senderOpen;

    /// @notice Ticket nonces already used (global, so a nonce never works twice anywhere).
    mapping(bytes32 nonce => bool) public nonceUsed;
    /// @notice Identities that already took a slot of a gift (by claim or by an ineligible verdict).
    mapping(bytes32 giftId => mapping(bytes32 identity => bool)) public identityUsed;

    /// @notice New gifts are refused while true. Claims, refunds and cancels are never paused.
    bool public fundingPaused;

    address private _activeSigner;
    address private _pendingSigner;
    uint64 private _pendingSignerActiveAt;

    /// @param owner_ The owner (a multisig on mainnet).
    /// @param signer_ The first compliance signer, active at once (nothing can be funded before deployment).
    /// @param assets Assets enabled at deployment; later additions go through the 2-day queue.
    constructor(address owner_, address signer_, InitialAsset[] memory assets) Ownable(owner_) {
        if (signer_ == address(0)) revert ZeroAddress();
        _activeSigner = signer_;
        emit SignerChanged(signer_, uint64(block.timestamp));
        for (uint256 i = 0; i < assets.length; i++) {
            if (assets[i].asset == address(0)) revert ZeroAddress();
            _applyConfig(assets[i].asset, assets[i].config);
        }
    }

    // ------------------------------------------------------------------ gifts

    /// @inheritdoc IPassroundVault
    function fund(GiftTerms calldata t) external nonReentrant returns (bytes32 giftId) {
        if (fundingPaused) revert FundingIsPaused();
        AssetConfig memory cfg = _assets[t.asset];
        if (!cfg.enabled) revert AssetNotEnabled(t.asset);
        if (t.slots < PassroundTypes.MIN_SLOTS || t.slots > PassroundTypes.MAX_SLOTS) revert InvalidSlots();
        if (t.amountPerSlot == 0) revert InvalidAmount();
        if (t.channel < CHANNEL_TELEGRAM || t.channel > CHANNEL_LINK) revert InvalidChannel();
        uint64 start = t.notBefore > block.timestamp ? t.notBefore : uint64(block.timestamp);
        if (
            t.expiresAt < start + PassroundTypes.MIN_WINDOW_SECONDS
                || t.expiresAt > start + PassroundTypes.MAX_WINDOW_SECONDS
        ) revert InvalidWindow();

        uint256 total = uint256(t.amountPerSlot) * t.slots;
        if (t.amountPerSlot > cfg.maxPerSlot) revert CapExceeded("maxPerSlot");
        if (total > cfg.maxGiftTotal) revert CapExceeded("maxGiftTotal");
        uint256 senderTotal = _senderOpen[msg.sender][t.asset] + total;
        if (senderTotal > cfg.maxSenderOpen) revert CapExceeded("maxSenderOpen");
        uint256 assetTotal = _openAmount[t.asset] + total;
        if (assetTotal > cfg.maxAssetOpen) revert CapExceeded("maxAssetOpen");

        giftId = keccak256(abi.encode(block.chainid, address(this), msg.sender, t));
        if (_gifts[giftId].sender != address(0)) revert GiftExists(giftId);
        _gifts[giftId] = Gift({
            sender: msg.sender,
            amountPerSlot: t.amountPerSlot,
            asset: t.asset,
            slots: t.slots,
            openSlots: t.slots,
            notBefore: start,
            expiresAt: t.expiresAt
        });
        _senderOpen[msg.sender][t.asset] = senderTotal;
        _openAmount[t.asset] = assetTotal;

        emit GiftFunded(
            giftId, msg.sender, t.asset, t.amountPerSlot, t.slots, start, t.expiresAt, t.audience, t.channel
        );
        if (t.messageHash != bytes32(0)) emit GiftMessage(giftId, t.messageHash);
        _pull(t.asset, msg.sender, total, giftId);
    }

    /// @inheritdoc IPassroundVault
    function claim(PassroundTypes.ClaimTicket calldata t, bytes calldata signerSig) external nonReentrant {
        Gift storage g = _openGiftSlot(t.giftId, t.slot);
        if (msg.sender != t.recipient) revert NotRecipient();
        if (block.timestamp < g.notBefore) revert NotUnlocked(g.notBefore);
        if (block.timestamp > g.expiresAt) revert GiftExpired(g.expiresAt);
        if (t.validUntil < block.timestamp) revert TicketExpired();
        if (t.validUntil > block.timestamp + PassroundTypes.TICKET_LIFETIME_SECONDS) revert TicketTooLong();
        if (nonceUsed[t.nonce]) revert NonceUsed(t.nonce);
        if (identityUsed[t.giftId][t.identity]) revert IdentityUsed(t.identity);
        _requireSigner(ticketDigest(t), signerSig);

        nonceUsed[t.nonce] = true;
        identityUsed[t.giftId][t.identity] = true;
        _close(t.giftId, g, t.slot, SlotState.CLAIMED);
        emit SlotClaimed(t.giftId, t.slot, t.recipient, t.identity);
        _push(g.asset, t.recipient, g.amountPerSlot, t.giftId);
    }

    /// @inheritdoc IPassroundVault
    function refundIneligible(PassroundTypes.IneligibleVerdict calldata v, bytes calldata signerSig)
        external
        nonReentrant
    {
        Gift storage g = _openGiftSlot(v.giftId, v.slot);
        if (v.reason == bytes32(0) || v.issuedAt > block.timestamp) revert InvalidVerdict();
        if (identityUsed[v.giftId][v.identity]) revert IdentityUsed(v.identity);
        _requireSigner(verdictDigest(v), signerSig);

        identityUsed[v.giftId][v.identity] = true;
        _close(v.giftId, g, v.slot, SlotState.REFUNDED_INELIGIBLE);
        emit IneligibleRecorded(v.giftId, v.slot, v.identity, v.reason);
        emit SlotRefunded(v.giftId, v.slot, SlotState.REFUNDED_INELIGIBLE, g.sender);
        _push(g.asset, g.sender, g.amountPerSlot, v.giftId);
    }

    /// @inheritdoc IPassroundVault
    function refundExpired(bytes32 giftId, uint16[] calldata slots) external nonReentrant {
        Gift storage g = _knownGift(giftId);
        if (block.timestamp <= g.expiresAt) revert NotExpired(g.expiresAt);
        _refundSlots(giftId, g, slots, SlotState.REFUNDED_EXPIRED);
    }

    /// @inheritdoc IPassroundVault
    function cancel(bytes32 giftId, uint16[] calldata slots) external nonReentrant {
        Gift storage g = _knownGift(giftId);
        if (msg.sender != g.sender) revert NotSender();
        _refundSlots(giftId, g, slots, SlotState.CANCELLED);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Applies an asset config at once, but only if it tightens: it never enables a disabled asset and never
    ///         raises a cap, and drops any queued change for the asset. Anything else must go through `queueAssetConfig`.
    function setAssetConfig(address asset, AssetConfig calldata cfg) external onlyOwner {
        if (!_isTightening(_assets[asset], cfg)) revert ConfigNeedsDelay();
        // A queued change would undo this tightening when it matures, so it is dropped.
        PendingConfig memory p = _pending[asset];
        if (p.executableAt != 0) {
            delete _pending[asset];
            emit CapRaiseCancelled(asset, p.configHash);
        }
        _applyConfig(asset, cfg);
    }

    /// @notice Queues any asset config (enable a new asset or raise a cap); executable after 2 days.
    function queueAssetConfig(address asset, AssetConfig calldata cfg) external onlyOwner {
        if (asset == address(0)) revert ZeroAddress();
        bytes32 h = keccak256(abi.encode(cfg));
        uint64 at = uint64(block.timestamp) + PassroundTypes.CAP_RAISE_DELAY_SECONDS;
        _pending[asset] = PendingConfig(h, at);
        emit CapRaiseQueued(asset, h, at);
    }

    /// @notice Drops a queued asset config.
    function cancelAssetConfig(address asset) external onlyOwner {
        PendingConfig memory p = _pending[asset];
        if (p.executableAt == 0) revert NothingQueued(asset);
        delete _pending[asset];
        emit CapRaiseCancelled(asset, p.configHash);
    }

    /// @notice Applies a queued asset config once its delay has passed. Anyone may call (the change was public).
    function executeAssetConfig(address asset, AssetConfig calldata cfg) external {
        PendingConfig memory p = _pending[asset];
        if (p.executableAt == 0) revert NothingQueued(asset);
        if (keccak256(abi.encode(cfg)) != p.configHash) revert QueuedConfigMismatch();
        if (block.timestamp < p.executableAt) revert DelayNotElapsed(p.executableAt);
        delete _pending[asset];
        _applyConfig(asset, cfg);
    }

    /// @notice Pauses or resumes new gifts. Never affects claims, refunds or cancels.
    function setFundingPaused(bool paused) external onlyOwner {
        fundingPaused = paused;
        emit FundingPaused(paused);
    }

    /// @notice Names the next compliance signer; it becomes active 2 days from now and replaces the current one.
    function proposeSigner(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        _syncSigner();
        uint64 at = uint64(block.timestamp) + PassroundTypes.SIGNER_CHANGE_DELAY_SECONDS;
        _pendingSigner = next;
        _pendingSignerActiveAt = at;
        emit SignerChanged(next, at);
    }

    /// @notice Revokes the active signer at once. Claims and verdict refunds stop until a proposed signer becomes
    ///         active; expiry refunds and cancels keep working.
    function revokeSigner() external onlyOwner {
        _syncSigner();
        address revoked = _activeSigner;
        _activeSigner = address(0);
        emit SignerRevoked(revoked);
    }

    /// @notice Withdraws a proposed signer that is not active yet (a matured proposal is already the signer).
    function cancelPendingSigner() external onlyOwner {
        _syncSigner();
        address p = _pendingSigner;
        if (p == address(0)) revert NoPendingSigner();
        _pendingSigner = address(0);
        _pendingSignerActiveAt = 0;
        emit PendingSignerCancelled(p);
    }

    /// @notice Disabled: an ownerless vault could never tighten limits or pause new gifts.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IPassroundVault
    function slotState(bytes32 giftId, uint16 slot) external view returns (SlotState) {
        Gift storage g = _gifts[giftId];
        if (g.sender == address(0) || slot >= g.slots) return SlotState.NONE;
        SlotState s = _closed[giftId][slot];
        return s == SlotState.NONE ? SlotState.OPEN : s;
    }

    /// @inheritdoc IPassroundVault
    function openAmount(address asset) external view returns (uint256) {
        return _openAmount[asset];
    }

    /// @inheritdoc IPassroundVault
    function senderOpen(address sender, address asset) external view returns (uint256) {
        return _senderOpen[sender][asset];
    }

    /// @notice The stored gift (all zero for an unknown id).
    function gift(bytes32 giftId) external view returns (Gift memory) {
        return _gifts[giftId];
    }

    /// @notice The live config of an asset.
    function assetConfig(address asset) external view returns (AssetConfig memory) {
        return _assets[asset];
    }

    /// @notice A queued asset config (zero when nothing is queued).
    function pendingAssetConfig(address asset) external view returns (bytes32 configHash, uint64 executableAt) {
        PendingConfig memory p = _pending[asset];
        return (p.configHash, p.executableAt);
    }

    /// @notice The signer whose tickets and verdicts are accepted now (zero after a revoke).
    function currentSigner() public view returns (address) {
        if (_pendingSigner != address(0) && block.timestamp >= _pendingSignerActiveAt) return _pendingSigner;
        return _activeSigner;
    }

    /// @notice The proposed signer and when it becomes active (zero when none is waiting).
    function pendingSigner() external view returns (address signer, uint64 activeAt) {
        return (_pendingSigner, _pendingSignerActiveAt);
    }

    /// @notice EIP-712 domain separator: name "Passround", version "1", this chain, this vault.
    function domainSeparator() public view returns (bytes32) {
        return PassroundTypes.domainSeparator(block.chainid, address(this));
    }

    /// @notice The EIP-712 digest the signer signs for a claim ticket.
    function ticketDigest(PassroundTypes.ClaimTicket calldata t) public view returns (bytes32) {
        return PassroundTypes.typedDigest(domainSeparator(), PassroundTypes.hashClaimTicket(t));
    }

    /// @notice The EIP-712 digest the signer signs for an ineligible verdict.
    function verdictDigest(PassroundTypes.IneligibleVerdict calldata v) public view returns (bytes32) {
        return PassroundTypes.typedDigest(domainSeparator(), PassroundTypes.hashIneligibleVerdict(v));
    }

    // ------------------------------------------------------------------ internals

    function _knownGift(bytes32 giftId) private view returns (Gift storage g) {
        g = _gifts[giftId];
        if (g.sender == address(0)) revert UnknownGift(giftId);
    }

    function _openGiftSlot(bytes32 giftId, uint16 slot) private view returns (Gift storage g) {
        g = _knownGift(giftId);
        if (slot >= g.slots || _closed[giftId][slot] != SlotState.NONE) revert SlotNotOpen(giftId, slot);
    }

    /// @dev Moves one OPEN slot to a terminal state and releases it from the open totals.
    function _close(bytes32 giftId, Gift storage g, uint16 slot, SlotState to) private {
        if (slot >= g.slots || _closed[giftId][slot] != SlotState.NONE) revert SlotNotOpen(giftId, slot);
        _closed[giftId][slot] = to;
        g.openSlots -= 1;
        _openAmount[g.asset] -= g.amountPerSlot;
        _senderOpen[g.sender][g.asset] -= g.amountPerSlot;
    }

    function _refundSlots(bytes32 giftId, Gift storage g, uint16[] calldata slots, SlotState to) private {
        if (slots.length == 0) revert NoSlots();
        for (uint256 i = 0; i < slots.length; i++) {
            _close(giftId, g, slots[i], to);
            emit SlotRefunded(giftId, slots[i], to, g.sender);
        }
        _push(g.asset, g.sender, uint256(g.amountPerSlot) * slots.length, giftId);
    }

    function _requireSigner(bytes32 digest, bytes calldata sig) private view {
        address s = currentSigner();
        if (s == address(0)) revert NoActiveSigner();
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, sig);
        if (err != ECDSA.RecoverError.NoError || recovered != s) revert BadSignature();
    }

    /// @dev Promotes a proposed signer whose delay has passed into the active slot.
    function _syncSigner() private {
        if (_pendingSigner != address(0) && block.timestamp >= _pendingSignerActiveAt) {
            _activeSigner = _pendingSigner;
            _pendingSigner = address(0);
            _pendingSignerActiveAt = 0;
        }
    }

    function _isTightening(AssetConfig memory cur, AssetConfig calldata next) private pure returns (bool) {
        return (!next.enabled || cur.enabled) && next.maxPerSlot <= cur.maxPerSlot
            && next.maxGiftTotal <= cur.maxGiftTotal && next.maxSenderOpen <= cur.maxSenderOpen
            && next.maxAssetOpen <= cur.maxAssetOpen;
    }

    function _applyConfig(address asset, AssetConfig memory cfg) private {
        _assets[asset] = cfg;
        emit AssetConfigured(asset, cfg.enabled, cfg.maxPerSlot, cfg.maxGiftTotal, cfg.maxSenderOpen, cfg.maxAssetOpen);
    }

    /// @dev Pulls exactly `amount` into the vault (kept from the Tyzer vault: the balance must rise by exactly that).
    function _pull(address asset, address from, uint256 amount, bytes32 memo) private {
        IB20 token = IB20(asset);
        uint256 before = token.balanceOf(address(this));
        if (!token.transferFromWithMemo(from, address(this), amount, memo)) revert TransferFailed();
        if (token.balanceOf(address(this)) - before != amount) revert TransferAmountMismatch();
    }

    /// @dev Pays exactly `amount` out: the vault must drop and the receiver must rise by exactly that.
    function _push(address asset, address to, uint256 amount, bytes32 memo) private {
        IB20 token = IB20(asset);
        uint256 vaultBefore = token.balanceOf(address(this));
        uint256 toBefore = token.balanceOf(to);
        if (!token.transferWithMemo(to, amount, memo)) revert TransferFailed();
        if (vaultBefore - token.balanceOf(address(this)) != amount || token.balanceOf(to) - toBefore != amount) {
            revert TransferAmountMismatch();
        }
    }
}
