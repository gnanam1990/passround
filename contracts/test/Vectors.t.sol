// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ClaimVault} from "../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../src/RecipientBindingRegistry.sol";
import {IRecipientBindingRegistry} from "../src/IRecipientBindingRegistry.sol";
import {PassroundTypes} from "../src/PassroundTypes.sol";

/// @notice T-001 Solidity leg: the deployed ClaimVault recomputes the frozen cross-language golden
///         vectors (packages/domain/vectors/operation-digest.v1.json) byte-for-byte.
contract VectorsTest is Test {
    string internal json;
    ClaimVault internal vault;

    function setUp() public {
        json = vm.readFile("../packages/domain/vectors/operation-digest.v1.json");
        RecipientBindingRegistry r = new RecipientBindingRegistry(keccak256("t"), address(1), address(2));
        vault = new ClaimVault(
            IRecipientBindingRegistry(address(r)), keccak256("t"), address(3), 1, 1, 1, 1, address(4), address(5)
        );
    }

    function _u(string memory key) internal view returns (uint256) {
        return vm.parseUint(vm.parseJsonString(json, key));
    }

    function _terms(uint256 idx) internal view returns (ClaimVault.EconomicTerms memory t) {
        string memory p = string.concat(".valid[", vm.toString(idx), "].terms.");
        t.version = uint32(vm.parseJsonUint(json, string.concat(p, "version")));
        t.chainId = _u(string.concat(p, "chainId"));
        t.vault = vm.parseJsonAddress(json, string.concat(p, "vault"));
        t.bindingRegistry = vm.parseJsonAddress(json, string.concat(p, "bindingRegistry"));
        t.tenantCommitment = vm.parseJsonBytes32(json, string.concat(p, "tenantCommitment"));
        t.adapterAccountCommitment = vm.parseJsonBytes32(json, string.concat(p, "adapterAccountCommitment"));
        t.channelCode = bytes4(vm.parseJsonBytes(json, string.concat(p, "channelCode")));
        t.conversationHash = vm.parseJsonBytes32(json, string.concat(p, "conversationHash"));
        t.sourceMessageIdHash = vm.parseJsonBytes32(json, string.concat(p, "sourceMessageIdHash"));
        t.sender = vm.parseJsonAddress(json, string.concat(p, "sender"));
        t.recipientCommitment = vm.parseJsonBytes32(json, string.concat(p, "recipientCommitment"));
        t.recipientMappingVersion = uint64(_u(string.concat(p, "recipientMappingVersion")));
        t.recipient = vm.parseJsonAddress(json, string.concat(p, "recipient"));
        t.asset = vm.parseJsonAddress(json, string.concat(p, "asset"));
        t.amount = uint96(_u(string.concat(p, "amount")));
        t.purposeDigest = vm.parseJsonBytes32(json, string.concat(p, "purposeDigest"));
        t.mode = ClaimVault.IntentMode(uint8(vm.parseJsonUint(json, string.concat(p, "mode"))));
        t.expiresAt = uint64(_u(string.concat(p, "expiresAt")));
        t.nonce = vm.parseJsonBytes32(json, string.concat(p, "nonce"));
        t.policyDigest = vm.parseJsonBytes32(json, string.concat(p, "policyDigest"));
    }

    function test_T001_typehashMatchesFrozenVector() public view {
        assertEq(PassroundTypes.OPERATION_TYPEHASH, vm.parseJsonBytes32(json, ".typehash"));
        assertEq(keccak256(bytes(vm.parseJsonString(json, ".typeString"))), PassroundTypes.OPERATION_TYPEHASH);
    }

    function test_T001_claimVaultRecomputesEveryValidVector() public view {
        for (uint256 i; i < 2; i++) {
            bytes32 expected = vm.parseJsonBytes32(json, string.concat(".valid[", vm.toString(i), "].operationDigest"));
            assertEq(vault.computeOperationDigest(_terms(i)), expected);
        }
    }

    function test_T001_swappedModeAndChannelProduceDifferentDigests() public view {
        ClaimVault.EconomicTerms memory claim = _terms(1);
        claim.mode = ClaimVault.IntentMode.DIRECT;
        assertTrue(vault.computeOperationDigest(claim) != vm.parseJsonBytes32(json, ".valid[1].operationDigest"));
        ClaimVault.EconomicTerms memory direct = _terms(0);
        direct.channelCode = PassroundTypes.CHANNEL_IMESSAGE;
        assertTrue(vault.computeOperationDigest(direct) != vm.parseJsonBytes32(json, ".valid[0].operationDigest"));
    }

    function test_T001_unknownChannelIsUnsupported() public pure {
        assertFalse(PassroundTypes.isSupportedChannel(bytes4(0x57413031)));
    }
}
