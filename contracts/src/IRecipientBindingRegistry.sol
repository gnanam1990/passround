// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Read surface ClaimVault depends on for INV-11 (mapping freshness at execution).
interface IRecipientBindingRegistry {
    function tenantCommitment() external view returns (bytes32);

    /// @return true only when the binding is active and equals both `wallet` and `version`.
    function isCurrent(bytes32 recipientCommitment, address wallet, uint64 version) external view returns (bool);
}
