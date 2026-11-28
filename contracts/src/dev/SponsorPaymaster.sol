// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BasePaymaster} from "@account-abstraction/contracts/core/BasePaymaster.sol";
import {UserOperationLib} from "@account-abstraction/contracts/core/UserOperationLib.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title SponsorPaymaster: gas sponsorship for allowlisted smart accounts, relayed only by Passround.
/// @notice Sponsorship fields live in paymasterAndData, which is part of the signed userOpHash, so
///         they are fixed before the passkey signs. Sponsorship never changes the ClaimVault caller.
/// @dev DR-0020. The EntryPoint charges the paymaster gas used times the operation's own fee, plus
///      preVerificationGas and a penalty on unused gas, and pays all of it to the `beneficiary` that the
///      submitter of handleOps names. A sponsored user who submits their own operations can therefore set a
///      high fee or large limits and collect the deposit as beneficiary. Two checks close that:
///      1. Only an allowlisted bundler (the Passround relayer EOA) may submit a sponsored operation. The
///         check reads tx.origin, which ERC-7562 bans for public bundlers. Passround sends handleOps itself
///         from the relayer and never uses a public bundler mempool, so that rule does not apply here.
///      2. Fees and gas limits are capped onchain, so even an allowlisted bundler cannot be made to pay more
///         than the envelope Passround prepares (DEFAULT_GAS and the deployment fee caps).
contract SponsorPaymaster is BasePaymaster {
    using UserOperationLib for PackedUserOperation;

    struct GasCaps {
        uint128 maxFeePerGas;
        uint128 maxPriorityFeePerGas;
        uint128 verificationGasLimit;
        uint128 callGasLimit;
        uint128 preVerificationGas;
        uint128 paymasterVerificationGasLimit;
        uint128 paymasterPostOpGasLimit;
    }

    mapping(address => bool) public sponsored;
    mapping(address => bool) public bundlers;
    /// M04: contracts any sponsored call may target (the gift vault).
    mapping(address => bool) public callTargets;
    /// M04: tokens whose `approve(spender, amount)` is sponsored when the spender is a call target.
    mapping(address => bool) public approveTokens;
    GasCaps internal _caps;

    error BundlerNotAllowed(address origin);
    error GasAboveCap(string field, uint256 value, uint256 cap);
    error InvalidCaps();
    error CallNotSponsored();

    event SponsoredSet(address indexed account, bool on);
    event BundlerSet(address indexed bundler, bool on);
    event GasCapsSet(GasCaps caps);
    event CallTargetSet(address indexed target, bool on);
    event ApproveTokenSet(address indexed token, bool on);

    constructor(IEntryPoint entryPoint_, GasCaps memory caps_) BasePaymaster(entryPoint_) {
        _setGasCaps(caps_);
    }

    function setSponsored(address account, bool on) external onlyOwner {
        sponsored[account] = on;
        emit SponsoredSet(account, on);
    }

    function setBundler(address bundler, bool on) external onlyOwner {
        bundlers[bundler] = on;
        emit BundlerSet(bundler, on);
    }

    /// @notice Allows (or stops) sponsored calls to `target`, with any function.
    function setCallTarget(address target, bool on) external onlyOwner {
        callTargets[target] = on;
        emit CallTargetSet(target, on);
    }

    /// @notice Allows (or stops) sponsored `approve` on `token`, only towards a call target.
    function setApproveToken(address token, bool on) external onlyOwner {
        approveTokens[token] = on;
        emit ApproveTokenSet(token, on);
    }

    /// @notice True when every call in an account's `execute` / `executeBatch` call data is sponsored: no ETH value,
    ///         and either a call target, or `approve(callTarget, amount)` on an approve token. Trailing bytes after
    ///         the ABI data (the ERC-8021 Builder Code suffix) are ignored.
    function callsAllowed(bytes calldata callData) public view returns (bool) {
        if (callData.length < 4) return false;
        bytes4 sel = bytes4(callData[:4]);
        if (sel == BaseAccount.execute.selector) {
            (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
            return _callAllowed(target, value, data);
        }
        if (sel == BaseAccount.executeBatch.selector) {
            BaseAccount.Call[] memory calls = abi.decode(callData[4:], (BaseAccount.Call[]));
            if (calls.length == 0) return false;
            for (uint256 i = 0; i < calls.length; i++) {
                if (!_callAllowed(calls[i].target, calls[i].value, calls[i].data)) return false;
            }
            return true;
        }
        return false;
    }

    function _callAllowed(address target, uint256 value, bytes memory data) internal view returns (bool) {
        if (value != 0) return false;
        if (callTargets[target]) return true;
        if (!approveTokens[target] || data.length < 68) return false;
        bytes4 sel;
        address spender;
        assembly ("memory-safe") {
            // Keep only the 4 selector bytes and the low 20 address bytes: no dirty bits reach the checks.
            sel := and(mload(add(data, 32)), shl(224, 0xffffffff))
            spender := and(mload(add(data, 36)), 0xffffffffffffffffffffffffffffffffffffffff)
        }
        return sel == IERC20.approve.selector && callTargets[spender];
    }

    function setGasCaps(GasCaps calldata caps_) external onlyOwner {
        _setGasCaps(caps_);
    }

    function gasCaps() external view returns (GasCaps memory) {
        return _caps;
    }

    function _setGasCaps(GasCaps memory c) internal {
        if (
            c.maxFeePerGas == 0 || c.maxPriorityFeePerGas > c.maxFeePerGas || c.verificationGasLimit == 0
                || c.callGasLimit == 0 || c.paymasterVerificationGasLimit == 0
        ) revert InvalidCaps();
        _caps = c;
        emit GasCapsSet(c);
    }

    function _validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32, uint256)
        internal
        view
        override
        returns (bytes memory context, uint256 validationData)
    {
        // forge-lint: disable-next-line(tx-origin)
        if (!bundlers[tx.origin]) revert BundlerNotAllowed(tx.origin); // see the contract notes
        GasCaps memory c = _caps;
        _cap("maxFeePerGas", userOp.unpackMaxFeePerGas(), c.maxFeePerGas);
        _cap("maxPriorityFeePerGas", userOp.unpackMaxPriorityFeePerGas(), c.maxPriorityFeePerGas);
        _cap("verificationGasLimit", userOp.unpackVerificationGasLimit(), c.verificationGasLimit);
        _cap("callGasLimit", userOp.unpackCallGasLimit(), c.callGasLimit);
        _cap("preVerificationGas", userOp.preVerificationGas, c.preVerificationGas);
        _cap(
            "paymasterVerificationGasLimit",
            userOp.unpackPaymasterVerificationGasLimit(),
            c.paymasterVerificationGasLimit
        );
        _cap("paymasterPostOpGasLimit", userOp.unpackPostOpGasLimit(), c.paymasterPostOpGasLimit);
        if (!callsAllowed(userOp.callData)) revert CallNotSponsored();
        return ("", sponsored[userOp.sender] ? 0 : 1);
    }

    function _cap(string memory field, uint256 value, uint256 cap) internal pure {
        if (value > cap) revert GasAboveCap(field, value, cap);
    }
}

/// @notice The caps that match the envelope Passround prepares: the gas limits are DEFAULT_GAS in
///         packages/chain/src/userop.ts, and the fee caps are the API's GAS_MAX_FEE_PER_GAS_WEI and
///         GAS_MAX_PRIORITY_FEE_PER_GAS_WEI defaults. A deployment passes its own fee caps.
library SponsorGasCaps {
    function passround(uint128 maxFeePerGas, uint128 maxPriorityFeePerGas)
        internal
        pure
        returns (SponsorPaymaster.GasCaps memory)
    {
        return SponsorPaymaster.GasCaps({
            maxFeePerGas: maxFeePerGas,
            maxPriorityFeePerGas: maxPriorityFeePerGas,
            verificationGasLimit: 3_000_000,
            callGasLimit: 1_500_000,
            preVerificationGas: 100_000,
            paymasterVerificationGasLimit: 300_000,
            paymasterPostOpGasLimit: 50_000
        });
    }

    function passroundDefaults() internal pure returns (SponsorPaymaster.GasCaps memory) {
        return passround(200 gwei, 10 gwei);
    }
}
