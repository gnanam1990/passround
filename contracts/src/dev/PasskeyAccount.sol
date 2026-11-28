// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {SIG_VALIDATION_FAILED, SIG_VALIDATION_SUCCESS} from "@account-abstraction/contracts/core/Helpers.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";

/// @title PasskeyAccount — LOCAL DEVELOPMENT STAND-IN for a passkey modular smart account.
/// @notice Minimal ERC-4337 (EntryPoint v0.8) account controlled by one WebAuthn P-256 credential.
///         The passkey signs the EntryPoint userOpHash, which commits to the complete envelope
///         (calldata, nonce, gas, factory and paymaster fields), so any post-signing mutation fails.
///         ERC-1271 lets the same credential sign registry acceptances and cancellation consents.
///         This is NOT Circle Modular Wallet; it exists to prove the exact-UserOperation protocol locally.
contract PasskeyAccount is BaseAccount, IERC1271 {
    IEntryPoint private immutable _entryPoint;
    bytes32 public immutable qx;
    bytes32 public immutable qy;

    constructor(IEntryPoint entryPoint_, bytes32 qx_, bytes32 qy_) {
        _entryPoint = entryPoint_;
        qx = qx_;
        qy = qy_;
    }

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    function _verify(bytes32 challenge, bytes calldata signature) private view returns (bool) {
        (bool ok, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature);
        if (!ok) return false;
        return WebAuthn.verify(abi.encodePacked(challenge), auth, qx, qy, true);
    }

    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        view
        override
        returns (uint256)
    {
        return _verify(userOpHash, userOp.signature) ? SIG_VALIDATION_SUCCESS : SIG_VALIDATION_FAILED;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view override returns (bytes4) {
        return _verify(hash, signature) ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }

    receive() external payable {}
}
