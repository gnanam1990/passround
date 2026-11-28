// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {PassroundTypes} from "./PassroundTypes.sol";

/// @title IPassroundVault — escrow for stock gifts with slots, unlock times, signed claim tickets and refunds.
/// @notice 02-TDD.md section 3. The owner can never move gift funds, block refunds or cancels, or change a gift.
interface IPassroundVault {
    enum SlotState {
        NONE,
        OPEN,
        CLAIMED,
        REFUNDED_EXPIRED,
        REFUNDED_INELIGIBLE,
        CANCELLED
    }

    struct GiftTerms {
        address asset; // allowlisted B20 stock token
        uint96 amountPerSlot; // raw units (8 decimals)
        uint16 slots; // 1..50
        uint64 notBefore; // unix seconds; 0 = now
        uint64 expiresAt; // unix seconds; >= max(now, notBefore) + MIN_WINDOW
        bytes32 audience; // identity, chat or link-secret commitment
        bytes32 messageHash; // keccak256 of the offchain message, or 0
        bytes32 salt; // makes giftId unique
        uint8 channel; // channel code (1 Telegram .. 6 Link)
    }

    /// @notice A stored gift. `notBefore` is the effective unlock time (the funding time when the terms said 0).
    struct Gift {
        address sender;
        uint96 amountPerSlot;
        address asset;
        uint16 slots;
        uint16 openSlots;
        uint64 notBefore;
        uint64 expiresAt;
    }

    struct AssetConfig {
        bool enabled;
        uint96 maxPerSlot;
        uint128 maxGiftTotal;
        uint128 maxSenderOpen;
        uint128 maxAssetOpen;
    }

    struct InitialAsset {
        address asset;
        AssetConfig config;
    }

    event GiftFunded(
        bytes32 indexed giftId,
        address indexed sender,
        address indexed asset,
        uint96 amountPerSlot,
        uint16 slots,
        uint64 notBefore,
        uint64 expiresAt,
        bytes32 audience,
        uint8 channel
    );
    event GiftMessage(bytes32 indexed giftId, bytes32 messageHash);
    event SlotClaimed(bytes32 indexed giftId, uint16 slot, address indexed recipient, bytes32 identity);
    event SlotRefunded(bytes32 indexed giftId, uint16 slot, SlotState reason, address to);
    event IneligibleRecorded(bytes32 indexed giftId, uint16 slot, bytes32 identity, bytes32 reason);
    event AssetConfigured(
        address indexed asset,
        bool enabled,
        uint96 maxPerSlot,
        uint128 maxGiftTotal,
        uint128 maxSenderOpen,
        uint128 maxAssetOpen
    );
    event CapRaiseQueued(address indexed asset, bytes32 configHash, uint64 executableAt);
    event CapRaiseCancelled(address indexed asset, bytes32 configHash);
    event SignerChanged(address indexed signer, uint64 activeAt);
    event SignerRevoked(address indexed signer);
    event PendingSignerCancelled(address indexed signer);
    event FundingPaused(bool paused);

    error FundingIsPaused();
    error AssetNotEnabled(address asset);
    error InvalidSlots();
    error InvalidAmount();
    error InvalidChannel();
    error InvalidWindow();
    error CapExceeded(bytes32 cap);
    error GiftExists(bytes32 giftId);
    error UnknownGift(bytes32 giftId);
    error SlotNotOpen(bytes32 giftId, uint16 slot);
    error NoSlots();
    error NotRecipient();
    error NotSender();
    error NotUnlocked(uint64 notBefore);
    error GiftExpired(uint64 expiresAt);
    error NotExpired(uint64 expiresAt);
    error TicketExpired();
    error TicketTooLong();
    error NonceUsed(bytes32 nonce);
    error IdentityUsed(bytes32 identity);
    error BadSignature();
    error NoActiveSigner();
    error NoPendingSigner();
    error InvalidVerdict();
    error TransferFailed();
    error TransferAmountMismatch();
    error ConfigNeedsDelay();
    error NothingQueued(address asset);
    error QueuedConfigMismatch();
    error DelayNotElapsed(uint64 executableAt);
    error ZeroAddress();
    error RenounceDisabled();

    /// @notice Funds a gift: pulls `amountPerSlot * slots` raw units from the caller and opens every slot.
    function fund(GiftTerms calldata t) external returns (bytes32 giftId);

    /// @notice Claims one slot with a ticket from the active compliance signer. The caller must be the recipient.
    function claim(PassroundTypes.ClaimTicket calldata t, bytes calldata signerSig) external;

    /// @notice Refunds one slot to the gift's sender with a signed "not eligible" verdict. Anyone may submit.
    function refundIneligible(PassroundTypes.IneligibleVerdict calldata v, bytes calldata signerSig) external;

    /// @notice Refunds the listed open slots to the gift's sender after expiry. Anyone may call.
    function refundExpired(bytes32 giftId, uint16[] calldata slots) external;

    /// @notice The gift's sender takes back the listed open slots.
    function cancel(bytes32 giftId, uint16[] calldata slots) external;

    /// @notice The state of one slot (NONE for an unknown gift or an out-of-range slot).
    function slotState(bytes32 giftId, uint16 slot) external view returns (SlotState);

    /// @notice Raw units held for open slots of `asset`.
    function openAmount(address asset) external view returns (uint256);

    /// @notice Raw units of `asset` that `sender` has in open slots.
    function senderOpen(address sender, address asset) external view returns (uint256);
}
