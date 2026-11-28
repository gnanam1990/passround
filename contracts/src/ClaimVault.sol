// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PassroundTypes} from "./PassroundTypes.sol";
import {IRecipientBindingRegistry} from "./IRecipientBindingRegistry.sol";

/// @title ClaimVault (CONTRACT-SPEC.md) — V1, non-upgradeable, tenant-scoped.
/// @notice One operation digest causes at most one economic effect (INV-01). Direct payments settle
///         atomically sender -> recipient; claim escrow holds funds for the sender-approved recipient
///         wallet, which alone can claim, with sender-only expiry refund and recipient-consented
///         cancellation (FR-04..FR-06, INV-07). A reserved payment (DR-0003) holds funds for a recipient
///         identity that has no wallet yet; only the SENDER can release it, to a wallet the registry
///         currently binds to that identity and that the sender names in the signed call, and the sender
///         alone is refunded after expiry. There is no admin withdrawal, operator destination choice,
///         rescue path, fee, or upgrade hook (INV-10). Hard exposure ceilings and the funding pause are
///         immutable contract boundaries (NFR-07); pause never blocks claim, release, cancel or refund.
contract ClaimVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum IntentStatus {
        NONE,
        FUNDED,
        SETTLED,
        CLAIMED,
        REFUNDED,
        CANCELLED,
        RESERVED,
        RELEASED
    }

    enum IntentMode {
        DIRECT,
        CLAIM,
        RESERVE
    }

    struct Intent {
        address sender;
        address recipient;
        address asset;
        uint96 amount;
        bytes32 recipientCommitment;
        uint64 recipientMappingVersion;
        bytes32 operationDigest;
        uint64 expiresAt;
        IntentMode mode;
        IntentStatus status;
    }

    struct EconomicTerms {
        uint32 version;
        bytes32 operationDigest;
        uint256 chainId;
        address vault;
        address bindingRegistry;
        bytes32 tenantCommitment;
        bytes32 adapterAccountCommitment;
        bytes4 channelCode;
        bytes32 conversationHash;
        bytes32 sourceMessageIdHash;
        address sender;
        bytes32 recipientCommitment;
        uint64 recipientMappingVersion;
        address recipient;
        address asset;
        uint96 amount;
        bytes32 purposeDigest;
        IntentMode mode;
        uint64 expiresAt;
        bytes32 nonce;
        bytes32 policyDigest;
    }

    bytes32 public constant CANCEL_CONSENT_TYPEHASH =
        keccak256("PassroundCancelConsent(bytes32 intentId,string action,uint64 consentExpiry)");
    bytes32 private constant CANCEL_ACTION_HASH = keccak256("CANCEL");
    uint64 public constant FUNDING_UNPAUSE_DELAY = 24 hours;
    /// @notice V1 charges no onchain protocol fee (INV-02). A fee needs a new versioned contract.
    uint256 public constant protocolFees = 0;

    mapping(bytes32 intentId => Intent) public intents;
    mapping(bytes32 operationDigest => bool) public usedOperationDigest;
    IRecipientBindingRegistry public immutable bindingRegistry;
    bytes32 public immutable tenantCommitment;
    address public immutable supportedAsset;
    uint96 public immutable maxPerIntent;
    uint96 public immutable maxOutstandingEscrow;
    uint96 public immutable maxEpochVolume;
    uint64 public immutable epochSeconds;
    address public immutable pauseGuardian;
    address public immutable vaultGovernance;
    uint64 public pendingUnpauseActivation;
    uint96 public outstandingEscrow;
    mapping(uint64 epoch => uint96 volume) public epochVolume;
    bool public fundingPaused;

    // Independently recomputable conservation counters (INV-02).
    uint256 public totalFunded;
    uint256 public totalPaid;
    uint256 public totalClaimed;
    uint256 public totalRefunded; // expiry refunds and consented cancellations

    event IntentFunded(
        bytes32 indexed intentId,
        bytes32 indexed operationDigest,
        address indexed sender,
        address recipient,
        address asset,
        uint256 amount,
        bytes32 recipientCommitment,
        uint64 recipientMappingVersion,
        uint64 expiresAt,
        uint8 mode
    );
    event IntentSettled(bytes32 indexed intentId, address indexed recipient, uint256 amount);
    event IntentClaimed(bytes32 indexed intentId, address indexed recipient, uint256 amount);
    event IntentRefunded(bytes32 indexed intentId, address indexed sender, uint256 amount);
    event IntentCancelled(bytes32 indexed intentId, address indexed sender, bytes32 consentDigest);
    event IntentReleased(
        bytes32 indexed intentId, address indexed recipient, uint64 recipientMappingVersion, uint256 amount
    );
    event FundingPaused(address by);
    event FundingUnpauseProposed(uint64 activation);
    event FundingUnpauseCancelled(address by);
    event FundingUnpaused();

    error UnsupportedVersion();
    error UnsupportedChannel();
    error WrongMode();
    error DigestMismatch();
    error WrongDomain();
    error WrongTenant();
    error SenderMismatch();
    error UnsupportedAsset();
    error ZeroValue();
    error CreationExpired();
    error OperationAlreadyUsed();
    error StaleRecipientBinding();
    error FundingIsPaused();
    error PerIntentCapExceeded();
    error OutstandingCapExceeded();
    error EpochCapExceeded();
    error NotFunded();
    error NotClaimMode();
    error NotRecipient();
    error NotSender();
    error ClaimWindowClosed();
    error NotYetExpired();
    error ConsentExpired();
    error InvalidConsent();
    error TransferAmountMismatch();
    error Unauthorized();
    error NotReserved();
    error ReleaseWindowClosed();
    error SelfRelease();
    error NotPaused();
    error NoPendingUnpause();
    error UnpauseDelayNotElapsed(uint64 activation);

    constructor(
        IRecipientBindingRegistry bindingRegistry_,
        bytes32 tenantCommitment_,
        address supportedAsset_,
        uint96 maxPerIntent_,
        uint96 maxOutstandingEscrow_,
        uint96 maxEpochVolume_,
        uint64 epochSeconds_,
        address pauseGuardian_,
        address vaultGovernance_
    ) EIP712("PassroundClaimVault", "1") {
        if (
            address(bindingRegistry_) == address(0) || tenantCommitment_ == bytes32(0) || supportedAsset_ == address(0)
                || maxPerIntent_ == 0 || maxOutstandingEscrow_ == 0 || maxEpochVolume_ == 0 || epochSeconds_ == 0
                || pauseGuardian_ == address(0) || vaultGovernance_ == address(0)
        ) revert ZeroValue();
        if (bindingRegistry_.tenantCommitment() != tenantCommitment_) revert WrongTenant();
        bindingRegistry = bindingRegistry_;
        tenantCommitment = tenantCommitment_;
        supportedAsset = supportedAsset_;
        maxPerIntent = maxPerIntent_;
        maxOutstandingEscrow = maxOutstandingEscrow_;
        maxEpochVolume = maxEpochVolume_;
        epochSeconds = epochSeconds_;
        pauseGuardian = pauseGuardian_;
        vaultGovernance = vaultGovernance_;
    }

    // ------------------------------------------------------------ channels

    /// @notice Whether this vault accepts operations from channel `code`. V1 accepts TG01 and IM01 only.
    function supportsChannel(bytes4 code) external view returns (bool) {
        return _supportsChannel(code);
    }

    /// @dev The only extension point: ClaimVaultV2 (DR-0010) widens the channel set and changes nothing else;
    ///      ClaimVaultV3 (DR-0015) also reads its timelocked channel allowlist, hence `view` (same bytecode).
    function _supportsChannel(bytes4 code) internal view virtual returns (bool) {
        return PassroundTypes.isSupportedChannel(code);
    }

    // ------------------------------------------------------------ digest

    /// @notice Recomputes the frozen TDD.md section 5 digest. abi.encode of 21 static words, split in two
    ///         halves (identical bytes to a single abi.encode for static types) to stay within the stack.
    function computeOperationDigest(EconomicTerms calldata t) public pure returns (bytes32) {
        bytes memory head = abi.encode(
            PassroundTypes.OPERATION_TYPEHASH,
            t.version,
            t.chainId,
            t.vault,
            t.bindingRegistry,
            t.tenantCommitment,
            t.adapterAccountCommitment,
            t.channelCode,
            t.conversationHash,
            t.sourceMessageIdHash
        );
        bytes memory tail = abi.encode(
            t.sender,
            t.recipientCommitment,
            t.recipientMappingVersion,
            t.recipient,
            t.asset,
            t.amount,
            t.purposeDigest,
            uint8(t.mode),
            t.expiresAt,
            t.nonce,
            t.policyDigest
        );
        return keccak256(bytes.concat(head, tail));
    }

    function _verifyTerms(EconomicTerms calldata t, IntentMode expected) private view {
        if (t.version != PassroundTypes.VERSION) revert UnsupportedVersion();
        if (!_supportsChannel(t.channelCode)) revert UnsupportedChannel();
        if (t.mode != expected) revert WrongMode();
        if (t.operationDigest == bytes32(0) || computeOperationDigest(t) != t.operationDigest) revert DigestMismatch();
        if (t.chainId != block.chainid || t.vault != address(this) || t.bindingRegistry != address(bindingRegistry)) {
            revert WrongDomain();
        }
        if (t.tenantCommitment != tenantCommitment) revert WrongTenant();
        if (t.sender != msg.sender) revert SenderMismatch();
        if (t.asset != supportedAsset) revert UnsupportedAsset();
        if (t.amount == 0 || t.recipientCommitment == bytes32(0)) revert ZeroValue();
        if (block.timestamp >= t.expiresAt) revert CreationExpired();
        if (usedOperationDigest[t.operationDigest]) revert OperationAlreadyUsed();
        if (expected == IntentMode.RESERVE) {
            // No wallet is chosen yet: the recipient fields stay empty until the sender releases (DR-0003).
            if (t.recipient != address(0) || t.recipientMappingVersion != 0) revert WrongMode();
        } else {
            if (t.recipient == address(0)) revert ZeroValue();
            // Unavoidable freshness boundary: holds even for a UserOperation sent straight to EntryPoint (INV-11).
            if (!bindingRegistry.isCurrent(t.recipientCommitment, t.recipient, t.recipientMappingVersion)) {
                revert StaleRecipientBinding();
            }
        }
        if (fundingPaused) revert FundingIsPaused();
        if (t.amount > maxPerIntent) revert PerIntentCapExceeded();
    }

    function currentEpoch() public view returns (uint64) {
        return uint64(block.timestamp / epochSeconds);
    }

    function _consumeEpoch(uint96 amount) private {
        uint64 e = currentEpoch();
        uint256 next = uint256(epochVolume[e]) + amount;
        if (next > maxEpochVolume) revert EpochCapExceeded();
        epochVolume[e] = uint96(next);
    }

    function _record(EconomicTerms calldata t, IntentStatus status) private {
        usedOperationDigest[t.operationDigest] = true;
        intents[t.operationDigest] = Intent({
            sender: t.sender,
            recipient: t.recipient,
            asset: t.asset,
            amount: t.amount,
            recipientCommitment: t.recipientCommitment,
            recipientMappingVersion: t.recipientMappingVersion,
            operationDigest: t.operationDigest,
            expiresAt: t.expiresAt,
            mode: t.mode,
            status: status
        });
        totalFunded += t.amount;
        emit IntentFunded(
            t.operationDigest,
            t.operationDigest,
            t.sender,
            t.recipient,
            t.asset,
            t.amount,
            t.recipientCommitment,
            t.recipientMappingVersion,
            t.expiresAt,
            uint8(t.mode)
        );
    }

    /// @dev Moves exactly `amount` and proves it by balance deltas (rejects fee-on-transfer / hostile tokens).
    function _pull(address from, address to, uint96 amount) private {
        IERC20 token = IERC20(supportedAsset);
        uint256 before = token.balanceOf(to);
        token.safeTransferFrom(from, to, amount);
        if (token.balanceOf(to) - before != amount) revert TransferAmountMismatch();
    }

    function _push(address to, uint96 amount) private {
        IERC20 token = IERC20(supportedAsset);
        uint256 vaultBefore = token.balanceOf(address(this));
        uint256 toBefore = token.balanceOf(to);
        token.safeTransfer(to, amount);
        if (vaultBefore - token.balanceOf(address(this)) != amount || token.balanceOf(to) - toBefore != amount) {
            revert TransferAmountMismatch();
        }
    }

    // ---------------------------------------------------------- economics

    /// @notice Direct registered-recipient settlement through the router (FR-06).
    function payDirect(EconomicTerms calldata terms) external nonReentrant {
        _verifyTerms(terms, IntentMode.DIRECT);
        _consumeEpoch(terms.amount);
        _record(terms, IntentStatus.SETTLED);
        totalPaid += terms.amount;
        emit IntentSettled(terms.operationDigest, terms.recipient, terms.amount);
        _pull(msg.sender, terms.recipient, terms.amount); // msg.sender == terms.sender (verified)
    }

    /// @notice Funds a noncustodial escrow bound to the sender-approved recipient wallet (FR-04).
    function fundClaim(EconomicTerms calldata terms) external nonReentrant {
        _verifyTerms(terms, IntentMode.CLAIM);
        _consumeEpoch(terms.amount);
        uint256 nextOutstanding = uint256(outstandingEscrow) + terms.amount;
        if (nextOutstanding > maxOutstandingEscrow) revert OutstandingCapExceeded();
        outstandingEscrow = uint96(nextOutstanding);
        _record(terms, IntentStatus.FUNDED);
        _pull(msg.sender, address(this), terms.amount); // msg.sender == terms.sender (verified)
    }

    /// @notice Holds funds for a recipient identity that has no wallet yet (DR-0003). Nobody can receive
    ///         them until the sender releases to a registry-bound wallet; after expiry only the sender is refunded.
    function reserve(EconomicTerms calldata terms) external nonReentrant {
        _verifyTerms(terms, IntentMode.RESERVE);
        _consumeEpoch(terms.amount);
        uint256 nextOutstanding = uint256(outstandingEscrow) + terms.amount;
        if (nextOutstanding > maxOutstandingEscrow) revert OutstandingCapExceeded();
        outstandingEscrow = uint96(nextOutstanding);
        _record(terms, IntentStatus.RESERVED);
        _pull(msg.sender, address(this), terms.amount); // msg.sender == terms.sender (verified)
    }

    /// @notice Sender-only release of a reserved payment to the wallet the sender names, which must be the
    ///         wallet the registry currently binds to the reserved recipient identity at `version`.
    ///         The operator and the binding signer cannot call this, so they can never choose the wallet.
    function release(bytes32 intentId, address wallet, uint64 version) external nonReentrant {
        Intent storage i = intents[intentId];
        if (i.status != IntentStatus.RESERVED) revert NotReserved();
        if (msg.sender != i.sender) revert NotSender();
        if (block.timestamp > i.expiresAt) revert ReleaseWindowClosed();
        if (wallet == address(0)) revert ZeroValue();
        if (wallet == i.sender) revert SelfRelease();
        if (!bindingRegistry.isCurrent(i.recipientCommitment, wallet, version)) revert StaleRecipientBinding();
        i.status = IntentStatus.RELEASED;
        i.recipient = wallet;
        i.recipientMappingVersion = version;
        outstandingEscrow -= i.amount;
        totalPaid += i.amount;
        emit IntentReleased(intentId, wallet, version, i.amount);
        _push(wallet, i.amount);
    }

    /// @notice One-time claim by the stored recipient wallet only; no destination parameter exists.
    function claim(bytes32 intentId) external nonReentrant {
        Intent storage i = intents[intentId];
        if (i.status != IntentStatus.FUNDED) revert NotFunded();
        if (i.mode != IntentMode.CLAIM) revert NotClaimMode();
        if (msg.sender != i.recipient) revert NotRecipient();
        if (block.timestamp > i.expiresAt) revert ClaimWindowClosed();
        i.status = IntentStatus.CLAIMED;
        outstandingEscrow -= i.amount;
        totalClaimed += i.amount;
        emit IntentClaimed(intentId, i.recipient, i.amount);
        _push(i.recipient, i.amount);
    }

    /// @notice Sender-only refund strictly after expiry (claim escrow or unreleased reservation).
    function refundExpired(bytes32 intentId) external nonReentrant {
        Intent storage i = intents[intentId];
        if (i.status != IntentStatus.FUNDED && i.status != IntentStatus.RESERVED) revert NotFunded();
        if (msg.sender != i.sender) revert NotSender();
        if (block.timestamp <= i.expiresAt) revert NotYetExpired();
        i.status = IntentStatus.REFUNDED;
        outstandingEscrow -= i.amount;
        totalRefunded += i.amount;
        emit IntentRefunded(intentId, i.sender, i.amount);
        _push(i.sender, i.amount);
    }

    function cancelConsentDigest(bytes32 intentId, uint64 consentExpiry) public view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(abi.encode(CANCEL_CONSENT_TYPEHASH, intentId, CANCEL_ACTION_HASH, consentExpiry))
            );
    }

    /// @notice Pre-expiry cancellation: stored sender submits, stored recipient wallet consents (EOA or ERC-1271).
    function cancelByConsent(bytes32 intentId, uint64 consentExpiry, bytes calldata recipientSignature)
        external
        nonReentrant
    {
        Intent storage i = intents[intentId];
        if (i.status != IntentStatus.FUNDED) revert NotFunded();
        if (msg.sender != i.sender) revert NotSender();
        if (block.timestamp > i.expiresAt) revert ClaimWindowClosed();
        if (block.timestamp > consentExpiry) revert ConsentExpired();
        bytes32 consentDigest = cancelConsentDigest(intentId, consentExpiry);
        if (!SignatureChecker.isValidSignatureNow(i.recipient, consentDigest, recipientSignature)) {
            revert InvalidConsent();
        }
        i.status = IntentStatus.CANCELLED;
        outstandingEscrow -= i.amount;
        totalRefunded += i.amount;
        emit IntentCancelled(intentId, i.sender, consentDigest);
        _push(i.sender, i.amount);
    }

    // -------------------------------------------------------------- reads

    function getIntent(bytes32 intentId) external view returns (Intent memory) {
        return intents[intentId];
    }

    function isOperationUsed(bytes32 operationDigest) external view returns (bool) {
        return usedOperationDigest[operationDigest];
    }

    function canClaim(bytes32 intentId, address account) external view returns (bool) {
        Intent storage i = intents[intentId];
        return i.status == IntentStatus.FUNDED && i.mode == IntentMode.CLAIM && account == i.recipient
            && block.timestamp <= i.expiresAt;
    }

    function canRefund(bytes32 intentId) external view returns (bool) {
        Intent storage i = intents[intentId];
        return (i.status == IntentStatus.FUNDED || i.status == IntentStatus.RESERVED) && block.timestamp > i.expiresAt;
    }

    function canRelease(bytes32 intentId, address wallet, uint64 version) external view returns (bool) {
        Intent storage i = intents[intentId];
        return i.status == IntentStatus.RESERVED && block.timestamp <= i.expiresAt && wallet != address(0)
            && wallet != i.sender && bindingRegistry.isCurrent(i.recipientCommitment, wallet, version);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ------------------------------------------------------ pause governance

    function pauseFunding() external {
        if (msg.sender != pauseGuardian && msg.sender != vaultGovernance) revert Unauthorized();
        fundingPaused = true;
        pendingUnpauseActivation = 0;
        emit FundingPaused(msg.sender);
    }

    function proposeFundingUnpause() external {
        if (msg.sender != vaultGovernance) revert Unauthorized();
        if (!fundingPaused) revert NotPaused();
        uint64 activation = uint64(block.timestamp) + FUNDING_UNPAUSE_DELAY;
        pendingUnpauseActivation = activation;
        emit FundingUnpauseProposed(activation);
    }

    function cancelFundingUnpause() external {
        if (msg.sender != pauseGuardian && msg.sender != vaultGovernance) revert Unauthorized();
        if (pendingUnpauseActivation == 0) revert NoPendingUnpause();
        pendingUnpauseActivation = 0;
        emit FundingUnpauseCancelled(msg.sender);
    }

    /// @notice Permissionless after the fixed delay; the guardian alone can never unpause.
    function executeFundingUnpause() external {
        uint64 activation = pendingUnpauseActivation;
        if (activation == 0) revert NoPendingUnpause();
        if (block.timestamp < activation) revert UnpauseDelayNotElapsed(activation);
        fundingPaused = false;
        pendingUnpauseActivation = 0;
        emit FundingUnpaused();
    }
}
