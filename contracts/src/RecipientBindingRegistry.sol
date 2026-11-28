// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IRecipientBindingRegistry} from "./IRecipientBindingRegistry.sol";

/// @title RecipientBindingRegistry (CONTRACT-SPEC.md "RecipientBindingRegistry")
/// @notice Tenant-scoped, append-only freshness boundary for recipient wallet bindings (INV-11).
///         Stores only a salted nonidentifying commitment, the active wallet and a sequential version
///         (INV-05). Every change is a jointly signed update (tenant binding signer attests channel
///         authentication; the new recipient wallet accepts) or a signer-attested revocation.
///         The binding signer can never move funds or make a payment valid without a fresh sender
///         signature; governance can only pause and rotate the signer through a fixed timelock.
contract RecipientBindingRegistry is IRecipientBindingRegistry, EIP712 {
    struct Binding {
        address wallet;
        uint64 version;
        bool active;
    }

    struct BindingUpdate {
        bytes32 tenantCommitment;
        bytes32 recipientCommitment;
        uint64 expectedVersion;
        uint64 newVersion;
        address newWallet;
        bytes32 nonce;
        uint64 expiresAt;
        uint256 chainId;
        address registry;
    }

    struct BindingRevocation {
        bytes32 tenantCommitment;
        bytes32 recipientCommitment;
        uint64 expectedVersion;
        uint64 newVersion;
        bytes32 nonce;
        uint64 expiresAt;
        uint256 chainId;
        address registry;
    }

    bytes32 public constant BINDING_UPDATE_TYPEHASH = keccak256(
        "BindingUpdate(bytes32 tenantCommitment,bytes32 recipientCommitment,uint64 expectedVersion,uint64 newVersion,address newWallet,bytes32 nonce,uint64 expiresAt,uint256 chainId,address registry)"
    );
    bytes32 public constant BINDING_REVOCATION_TYPEHASH = keccak256(
        "BindingRevocation(bytes32 tenantCommitment,bytes32 recipientCommitment,uint64 expectedVersion,uint64 newVersion,bytes32 nonce,uint64 expiresAt,uint256 chainId,address registry)"
    );
    uint64 public constant BINDING_SIGNER_ROTATION_DELAY = 48 hours;

    bytes32 public immutable override tenantCommitment;
    address public immutable governance;

    mapping(bytes32 recipientCommitment => Binding) public bindings;
    mapping(bytes32 updateDigest => bool) public usedBindingUpdate;
    address public bindingSigner;
    address public pendingBindingSigner;
    uint64 public pendingBindingSignerActivation;
    bool public updatesPaused;

    event BindingUpdated(
        bytes32 indexed updateDigest, bytes32 indexed recipientCommitment, uint64 newVersion, address newWallet
    );
    event BindingRevoked(bytes32 indexed revocationDigest, bytes32 indexed recipientCommitment, uint64 newVersion);
    event BindingUpdatesPaused();
    event BindingUpdatesUnpaused();
    event BindingSignerRevoked(address signer);
    event BindingSignerProposed(address signer, uint64 activation);
    event BindingSignerProposalCancelled(address signer);
    event BindingSignerActivated(address signer);

    error UpdatesPaused();
    error NoBindingSigner();
    error NotGovernance();
    error WrongTenant();
    error WrongDomain();
    error Expired();
    error ZeroValue();
    error VersionMismatch(uint64 current, uint64 expected, uint64 next);
    error DigestUsed();
    error InvalidAuthoritySignature();
    error InvalidRecipientSignature();
    error NotActive();
    error PendingProposal();
    error NoPendingProposal();
    error DelayNotElapsed(uint64 activation);

    modifier onlyGovernance() {
        if (msg.sender != governance) revert NotGovernance();
        _;
    }

    constructor(bytes32 tenantCommitment_, address governance_, address initialBindingSigner)
        EIP712("PassroundRecipientBindingRegistry", "1")
    {
        if (tenantCommitment_ == bytes32(0) || governance_ == address(0) || initialBindingSigner == address(0)) {
            revert ZeroValue();
        }
        tenantCommitment = tenantCommitment_;
        governance = governance_;
        bindingSigner = initialBindingSigner;
    }

    // ------------------------------------------------------------------ updates

    function hashUpdate(BindingUpdate calldata u) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    BINDING_UPDATE_TYPEHASH,
                    u.tenantCommitment,
                    u.recipientCommitment,
                    u.expectedVersion,
                    u.newVersion,
                    u.newWallet,
                    u.nonce,
                    u.expiresAt,
                    u.chainId,
                    u.registry
                )
            )
        );
    }

    function hashRevocation(BindingRevocation calldata r) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    BINDING_REVOCATION_TYPEHASH,
                    r.tenantCommitment,
                    r.recipientCommitment,
                    r.expectedVersion,
                    r.newVersion,
                    r.nonce,
                    r.expiresAt,
                    r.chainId,
                    r.registry
                )
            )
        );
    }

    function _checkCommon(
        bytes32 tenant,
        bytes32 rc,
        uint64 expected,
        uint64 next,
        uint64 expiresAt,
        uint256 chainId,
        address registry
    ) private view {
        if (updatesPaused) revert UpdatesPaused();
        if (bindingSigner == address(0)) revert NoBindingSigner();
        if (tenant != tenantCommitment) revert WrongTenant();
        if (chainId != block.chainid || registry != address(this)) revert WrongDomain();
        if (block.timestamp > expiresAt) revert Expired();
        if (rc == bytes32(0)) revert ZeroValue();
        uint64 current = bindings[rc].version;
        // Sequential compare-and-set: at most one N -> N+1 update can ever succeed.
        if (expected != current || next != current + 1) revert VersionMismatch(current, expected, next);
    }

    /// @notice Registers or rotates a binding. Callable by any relayer; authority comes only from signatures.
    function registerOrRotate(
        BindingUpdate calldata u,
        bytes calldata authoritySignature,
        bytes calldata recipientSignature
    ) external returns (bytes32 updateDigest) {
        _checkCommon(
            u.tenantCommitment,
            u.recipientCommitment,
            u.expectedVersion,
            u.newVersion,
            u.expiresAt,
            u.chainId,
            u.registry
        );
        if (u.newWallet == address(0)) revert ZeroValue();
        updateDigest = hashUpdate(u);
        if (usedBindingUpdate[updateDigest]) revert DigestUsed();
        if (!SignatureChecker.isValidSignatureNow(bindingSigner, updateDigest, authoritySignature)) {
            revert InvalidAuthoritySignature();
        }
        if (!SignatureChecker.isValidSignatureNow(u.newWallet, updateDigest, recipientSignature)) {
            revert InvalidRecipientSignature();
        }
        usedBindingUpdate[updateDigest] = true;
        bindings[u.recipientCommitment] = Binding({wallet: u.newWallet, version: u.newVersion, active: true});
        emit BindingUpdated(updateDigest, u.recipientCommitment, u.newVersion, u.newWallet);
    }

    /// @notice Deactivates a binding at the next version. Selects no replacement wallet and cannot affect
    ///         already-funded ClaimVault intents, so it needs no current-wallet signature.
    function revokeBinding(BindingRevocation calldata r, bytes calldata authoritySignature)
        external
        returns (bytes32 revocationDigest)
    {
        _checkCommon(
            r.tenantCommitment,
            r.recipientCommitment,
            r.expectedVersion,
            r.newVersion,
            r.expiresAt,
            r.chainId,
            r.registry
        );
        if (!bindings[r.recipientCommitment].active) revert NotActive();
        revocationDigest = hashRevocation(r);
        if (usedBindingUpdate[revocationDigest]) revert DigestUsed();
        if (!SignatureChecker.isValidSignatureNow(bindingSigner, revocationDigest, authoritySignature)) {
            revert InvalidAuthoritySignature();
        }
        usedBindingUpdate[revocationDigest] = true;
        bindings[r.recipientCommitment] = Binding({wallet: address(0), version: r.newVersion, active: false});
        emit BindingRevoked(revocationDigest, r.recipientCommitment, r.newVersion);
    }

    function isCurrent(bytes32 recipientCommitment, address wallet, uint64 version)
        external
        view
        override
        returns (bool)
    {
        Binding storage b = bindings[recipientCommitment];
        return b.active && wallet != address(0) && b.wallet == wallet && b.version == version;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // --------------------------------------------------------------- governance

    function pauseBindingUpdates() external onlyGovernance {
        updatesPaused = true;
        emit BindingUpdatesPaused();
    }

    function revokeBindingSigner() external onlyGovernance {
        address old = bindingSigner;
        bindingSigner = address(0);
        updatesPaused = true;
        emit BindingSignerRevoked(old);
        emit BindingUpdatesPaused();
    }

    function proposeBindingSigner(address signer) external onlyGovernance {
        if (signer == address(0)) revert ZeroValue();
        pendingBindingSigner = signer;
        uint64 activation = uint64(block.timestamp) + BINDING_SIGNER_ROTATION_DELAY;
        pendingBindingSignerActivation = activation;
        emit BindingSignerProposed(signer, activation);
    }

    function cancelBindingSignerProposal() external onlyGovernance {
        address p = pendingBindingSigner;
        if (p == address(0)) revert NoPendingProposal();
        pendingBindingSigner = address(0);
        pendingBindingSignerActivation = 0;
        emit BindingSignerProposalCancelled(p);
    }

    /// @notice Permissionless after the fixed delay. Leaves updates paused for an explicit unpause.
    function activateBindingSigner() external {
        address p = pendingBindingSigner;
        if (p == address(0)) revert NoPendingProposal();
        if (block.timestamp < pendingBindingSignerActivation) revert DelayNotElapsed(pendingBindingSignerActivation);
        bindingSigner = p;
        pendingBindingSigner = address(0);
        pendingBindingSignerActivation = 0;
        updatesPaused = true;
        emit BindingSignerActivated(p);
    }

    function unpauseBindingUpdates() external onlyGovernance {
        if (bindingSigner == address(0)) revert NoBindingSigner();
        if (pendingBindingSigner != address(0)) revert PendingProposal();
        updatesPaused = false;
        emit BindingUpdatesUnpaused();
    }
}
