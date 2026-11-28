// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {PasskeyAccount} from "./PasskeyAccount.sol";

/// @title PasskeyAccountFactory — TESTNET STAND-IN for passkey smart-account provisioning.
/// @notice Deploys one PasskeyAccount per P-256 public key at a CREATE2 address derived only from the
///         key, so the address is known before deployment and nobody can deploy a different account
///         there. Creation is permissionless: the account is controlled by its passkey alone, and
///         whoever pays for deployment gains no authority over it.
///         This is NOT Circle Modular Wallet; the Circle integration remains a separate gate.
contract PasskeyAccountFactory {
    IEntryPoint public immutable entryPoint;

    event AccountCreated(address indexed account, bytes32 qx, bytes32 qy);

    constructor(IEntryPoint entryPoint_) {
        entryPoint = entryPoint_;
    }

    function saltFor(bytes32 qx, bytes32 qy) public pure returns (bytes32) {
        return keccak256(abi.encode(qx, qy));
    }

    /// @notice Counterfactual account address for a passkey public key.
    function accountAddress(bytes32 qx, bytes32 qy) public view returns (address) {
        bytes memory init = bytes.concat(type(PasskeyAccount).creationCode, abi.encode(entryPoint, qx, qy));
        return Create2.computeAddress(saltFor(qx, qy), keccak256(init));
    }

    /// @notice Deploys the account for (qx, qy), or returns it when it already exists (idempotent).
    function createAccount(bytes32 qx, bytes32 qy) external returns (PasskeyAccount account) {
        address predicted = accountAddress(qx, qy);
        if (predicted.code.length > 0) return PasskeyAccount(payable(predicted));
        // Emitted first; a failed creation reverts the whole call, event included.
        emit AccountCreated(predicted, qx, qy);
        account = new PasskeyAccount{salt: saltFor(qx, qy)}(entryPoint, qx, qy);
    }
}
