// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ClaimVault} from "./ClaimVault.sol";
import {PassroundTypes} from "./PassroundTypes.sol";
import {IRecipientBindingRegistry} from "./IRecipientBindingRegistry.sol";

/// @title ClaimVaultV3 (DR-0015) — ClaimVaultV2 plus Messenger and Instagram, and a timelocked channel allowlist.
/// @notice Identical to ClaimVault in every rule (digest, caps, pause, claim, release, refund, cancel,
///         conservation). The only differences are the accepted channel codes:
///         - the base set is V2 plus FB01 (Messenger) and IG01 (Instagram);
///         - governance can ADD a well-formed code, but only through a public proposal that activates after
///           CHANNEL_ADD_DELAY. The pause guardian or governance can cancel a pending proposal. Activation is
///           permissionless after the delay.
///         A channel code moves no money: it only lets operations from that channel be funded. Codes can never
///         be removed, so an open intent is never stranded by a channel change (claim, release, refund and
///         cancel do not check the channel). It is a new, separately deployed, non-upgradeable contract.
contract ClaimVaultV3 is ClaimVault {
    uint64 public constant CHANNEL_ADD_DELAY = 48 hours;

    /// @notice Activation time of a pending channel proposal; 0 when none.
    mapping(bytes4 code => uint64 activation) public pendingChannelActivation;
    /// @notice Codes added through governance (the base set is not listed here).
    mapping(bytes4 code => bool added) public addedChannel;

    event ChannelProposed(bytes4 indexed code, uint64 activation);
    event ChannelProposalCancelled(bytes4 indexed code, address by);
    event ChannelAdded(bytes4 indexed code);

    error MalformedChannelCode();
    error ChannelAlreadySupported();
    error ChannelAlreadyProposed();
    error NoPendingChannel();
    error ChannelDelayNotElapsed(uint64 activation);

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
    )
        ClaimVault(
            bindingRegistry_,
            tenantCommitment_,
            supportedAsset_,
            maxPerIntent_,
            maxOutstandingEscrow_,
            maxEpochVolume_,
            epochSeconds_,
            pauseGuardian_,
            vaultGovernance_
        )
    {}

    function _supportsChannel(bytes4 code) internal view override returns (bool) {
        return PassroundTypes.isSupportedChannelV3(code) || addedChannel[code];
    }

    /// @notice Governance proposes a new channel code; it can be activated after CHANNEL_ADD_DELAY.
    function proposeChannel(bytes4 code) external {
        if (msg.sender != vaultGovernance) revert Unauthorized();
        if (!PassroundTypes.isWellFormedChannelCode(code)) revert MalformedChannelCode();
        if (_supportsChannel(code)) revert ChannelAlreadySupported();
        if (pendingChannelActivation[code] != 0) revert ChannelAlreadyProposed();
        uint64 activation = uint64(block.timestamp) + CHANNEL_ADD_DELAY;
        pendingChannelActivation[code] = activation;
        emit ChannelProposed(code, activation);
    }

    /// @notice The pause guardian or governance can cancel a pending proposal at any time before activation.
    function cancelChannel(bytes4 code) external {
        if (msg.sender != pauseGuardian && msg.sender != vaultGovernance) revert Unauthorized();
        if (pendingChannelActivation[code] == 0) revert NoPendingChannel();
        pendingChannelActivation[code] = 0;
        emit ChannelProposalCancelled(code, msg.sender);
    }

    /// @notice Permissionless after the delay: anyone can complete a proposal nobody cancelled.
    function activateChannel(bytes4 code) external {
        uint64 activation = pendingChannelActivation[code];
        if (activation == 0) revert NoPendingChannel();
        if (block.timestamp < activation) revert ChannelDelayNotElapsed(activation);
        pendingChannelActivation[code] = 0;
        addedChannel[code] = true;
        emit ChannelAdded(code);
    }
}
