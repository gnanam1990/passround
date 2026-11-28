// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {PasskeyAccount} from "../src/dev/PasskeyAccount.sol";
import {PasskeyAccountFactory} from "../src/dev/PasskeyAccountFactory.sol";
import {WebAuthnSigner} from "./utils/Fixtures.sol";

/// @notice Testnet account provisioning: deterministic per-key address, idempotent creation, and the
///         created account is a working passkey ERC-4337 account (testnet readiness).
contract PasskeyAccountFactoryTest is Test {
    EntryPoint internal ep;
    PasskeyAccountFactory internal factory;
    uint256 constant PK = 0xA11CE;

    function setUp() public {
        ep = new EntryPoint();
        factory = new PasskeyAccountFactory(IEntryPoint(address(ep)));
    }

    function _key(uint256 pk) internal pure returns (bytes32 qx, bytes32 qy) {
        (uint256 x, uint256 y) = vm.publicKeyP256(pk);
        return (bytes32(x), bytes32(y));
    }

    function test_predictedAddressIsTheCreatedAccount() public {
        (bytes32 qx, bytes32 qy) = _key(PK);
        address predicted = factory.accountAddress(qx, qy);
        assertEq(predicted.code.length, 0);
        PasskeyAccount a = factory.createAccount(qx, qy);
        assertEq(address(a), predicted);
        assertEq(a.qx(), qx);
        assertEq(a.qy(), qy);
        assertEq(address(a.entryPoint()), address(ep));
    }

    function test_createIsIdempotentAndCallerIndependent() public {
        (bytes32 qx, bytes32 qy) = _key(PK);
        vm.prank(makeAddr("anyone"));
        PasskeyAccount a = factory.createAccount(qx, qy);
        vm.prank(makeAddr("someone-else"));
        PasskeyAccount b = factory.createAccount(qx, qy);
        assertEq(address(a), address(b));
    }

    function test_differentKeysGetDifferentAccounts() public view {
        (bytes32 qx, bytes32 qy) = _key(PK);
        (bytes32 qx2, bytes32 qy2) = _key(PK + 1);
        assertTrue(factory.accountAddress(qx, qy) != factory.accountAddress(qx2, qy2));
    }

    function test_createdAccountExecutesAPasskeySignedUserOperation() public {
        (bytes32 qx, bytes32 qy) = _key(PK);
        PasskeyAccount a = factory.createAccount(qx, qy);
        vm.deal(address(a), 1 ether);
        address payee = makeAddr("payee");
        PackedUserOperation memory op;
        op.sender = address(a);
        op.nonce = ep.getNonce(address(a), 0);
        op.callData = abi.encodeCall(BaseAccount.execute, (payee, 0.1 ether, ""));
        op.accountGasLimits = bytes32((uint256(3_000_000) << 128) | uint256(1_500_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
        op.signature = WebAuthnSigner.sign(vm, PK, ep.getUserOpHash(op));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        address bundler = makeAddr("bundler");
        vm.prank(bundler, bundler);
        ep.handleOps(ops, payable(bundler));
        assertEq(payee.balance, 0.1 ether);
    }

    function test_aDifferentKeyCannotOperateTheAccount() public {
        (bytes32 qx, bytes32 qy) = _key(PK);
        PasskeyAccount a = factory.createAccount(qx, qy);
        vm.deal(address(a), 1 ether);
        bytes32 h = keccak256("anything");
        assertEq(a.isValidSignature(h, WebAuthnSigner.sign(vm, PK + 7, h)), bytes4(0xffffffff));
        assertEq(a.isValidSignature(h, WebAuthnSigner.sign(vm, PK, h)), a.isValidSignature.selector);
    }
}
