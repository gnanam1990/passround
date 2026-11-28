// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title Passround frozen V1 identifiers (TDD.md section 4-5, CONTRACT-SPEC.md).
/// @notice Channel codes are fixed ASCII bytes4 values, never hashes or locale strings.
library PassroundTypes {
    bytes4 internal constant CHANNEL_TELEGRAM = 0x54473031; // "TG01"
    bytes4 internal constant CHANNEL_IMESSAGE = 0x494d3031; // "IM01"
    // DR-0009 / DR-0010: accepted only by ClaimVaultV2. The V1 vault still rejects them.
    bytes4 internal constant CHANNEL_WHATSAPP = 0x57413031; // "WA01"
    bytes4 internal constant CHANNEL_DISCORD = 0x44433031; // "DC01"
    bytes4 internal constant CHANNEL_SLACK = 0x534c3031; // "SL01"
    bytes4 internal constant CHANNEL_SMS = 0x534d3031; // "SM01"
    // DR-0011 / DR-0015: accepted from ClaimVaultV3 on. V1 and V2 still reject them.
    bytes4 internal constant CHANNEL_MESSENGER = 0x46423031; // "FB01"
    bytes4 internal constant CHANNEL_INSTAGRAM = 0x49473031; // "IG01"
    uint32 internal constant VERSION = 1;

    // Passround product constants, mirrored from packages/stocks/src/constants.ts (a Vitest test checks they match).
    uint256 internal constant BASE_MAINNET_CHAIN_ID = 8453;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint8 internal constant STOCK_DECIMALS = 8;
    uint256 internal constant WAD = 1e18;
    uint16 internal constant MIN_SLOTS = 1;
    uint16 internal constant MAX_SLOTS = 50;
    uint64 internal constant MIN_WINDOW_SECONDS = 1 hours;
    uint64 internal constant MAX_WINDOW_SECONDS = 30 days;
    uint64 internal constant TICKET_LIFETIME_SECONDS = 600;
    uint64 internal constant CAP_RAISE_DELAY_SECONDS = 2 days;
    uint64 internal constant SIGNER_CHANGE_DELAY_SECONDS = 2 days;
    uint256 internal constant MESSAGE_MAX_LENGTH = 140;
    /// B20 policy scopes (keccak256 of the scope name; docs.base.org B20 constants).
    bytes32 internal constant TRANSFER_SENDER_POLICY =
        0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5;
    bytes32 internal constant TRANSFER_RECEIVER_POLICY =
        0x8a4b3fa2d8b921852bc0089c6ef0958aa6961897be36fd731330fe2cd23f8363;
    bytes32 internal constant TRANSFER_EXECUTOR_POLICY =
        0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8;

    bytes32 internal constant OPERATION_TYPEHASH = keccak256(
        "PassroundOperation(uint32 version,uint256 chainId,address vault,address bindingRegistry,bytes32 tenantCommitment,bytes32 adapterAccountCommitment,bytes4 channelCode,bytes32 conversationHash,bytes32 sourceMessageIdHash,address sender,bytes32 recipientCommitment,uint64 recipientMappingVersion,address recipient,address asset,uint96 amount,bytes32 purposeDigest,uint8 mode,uint64 expiresAt,bytes32 nonce,bytes32 policyDigest)"
    );

    // EIP-712 types signed by the compliance signer (02-TDD.md 3.1 and 6.3). Domain: name "Passround", version "1".
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant CLAIM_TICKET_TYPEHASH = keccak256(
        "ClaimTicket(bytes32 giftId,uint16 slot,address recipient,bytes32 identity,uint64 validUntil,bytes32 nonce)"
    );
    bytes32 internal constant INELIGIBLE_VERDICT_TYPEHASH =
        keccak256("IneligibleVerdict(bytes32 giftId,uint16 slot,bytes32 identity,bytes32 reason,uint64 issuedAt)");

    struct ClaimTicket {
        bytes32 giftId;
        uint16 slot;
        address recipient;
        bytes32 identity;
        uint64 validUntil;
        bytes32 nonce;
    }

    struct IneligibleVerdict {
        bytes32 giftId;
        uint16 slot;
        bytes32 identity;
        bytes32 reason;
        uint64 issuedAt;
    }

    function domainSeparator(uint256 chainId, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH, keccak256(bytes("Passround")), keccak256(bytes("1")), chainId, verifyingContract
            )
        );
    }

    function hashClaimTicket(ClaimTicket memory t) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encode(CLAIM_TICKET_TYPEHASH, t.giftId, t.slot, t.recipient, t.identity, t.validUntil, t.nonce)
            );
    }

    function hashIneligibleVerdict(IneligibleVerdict memory v) internal pure returns (bytes32) {
        return keccak256(abi.encode(INELIGIBLE_VERDICT_TYPEHASH, v.giftId, v.slot, v.identity, v.reason, v.issuedAt));
    }

    function typedDigest(bytes32 separator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", separator, structHash));
    }

    /// @notice The frozen V1 channel set (ClaimVault). Unchanged by DR-0010.
    function isSupportedChannel(bytes4 code) internal pure returns (bool) {
        return code == CHANNEL_TELEGRAM || code == CHANNEL_IMESSAGE;
    }

    /// @notice The V2 channel set (ClaimVaultV2, DR-0010): V1 plus WhatsApp, Discord, Slack and SMS.
    function isSupportedChannelV2(bytes4 code) internal pure returns (bool) {
        return isSupportedChannel(code) || code == CHANNEL_WHATSAPP || code == CHANNEL_DISCORD || code == CHANNEL_SLACK
            || code == CHANNEL_SMS;
    }

    /// @notice The V3 base set (ClaimVaultV3, DR-0015): V2 plus Messenger and Instagram. V3 governance can add
    ///         more codes, each only after a public delay.
    function isSupportedChannelV3(bytes4 code) internal pure returns (bool) {
        return isSupportedChannelV2(code) || code == CHANNEL_MESSENGER || code == CHANNEL_INSTAGRAM;
    }

    /// @notice A channel code is four ASCII characters, each A-Z or 0-9 (for example "TG01").
    function isWellFormedChannelCode(bytes4 code) internal pure returns (bool) {
        for (uint256 i = 0; i < 4; i++) {
            uint8 c = uint8(code[i]);
            if (!((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a))) return false;
        }
        return true;
    }
}
