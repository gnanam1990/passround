// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title IB20 — the part of a Base B20 token the Passround vault uses.
/// @notice B20 tokens are native precompiles on Base. The vault only moves tokens with the memo transfers, so every
///         movement carries the gift id onchain. Display multipliers are never read by the vault.
interface IB20 {
    /// @notice Raw balance (8 decimals for tokenized stocks).
    function balanceOf(address account) external view returns (uint256);

    /// @notice Moves `amount` raw units from the caller to `to`, tagged with `memo`.
    function transferWithMemo(address to, uint256 amount, bytes32 memo) external returns (bool);

    /// @notice Moves `amount` raw units from `from` to `to` using the caller's allowance, tagged with `memo`.
    function transferFromWithMemo(address from, address to, uint256 amount, bytes32 memo) external returns (bool);
}
