// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {PassroundTypes as T} from "../src/PassroundTypes.sol";

/// @notice Writes the EIP-712 vectors that packages/eligibility checks against (M02):
///         `forge script script/TypedDataVectors.s.sol` -> docs/build-pack/08-reference/schemas/typed-data-vectors.json
contract TypedDataVectors is Script {
    string internal constant OUT = "../docs/build-pack/08-reference/schemas/typed-data-vectors.json";

    uint256 internal constant CHAIN_ID = 84532;
    address internal constant VAULT = 0x1111111111111111111111111111111111111111;

    function ticket() internal pure returns (T.ClaimTicket memory) {
        return T.ClaimTicket({
            giftId: keccak256("gift-1"),
            slot: 3,
            recipient: 0x2222222222222222222222222222222222222222,
            identity: keccak256("identity-1"),
            validUntil: 1_795_000_600,
            nonce: keccak256("nonce-1")
        });
    }

    function verdict() internal pure returns (T.IneligibleVerdict memory) {
        return T.IneligibleVerdict({
            giftId: keccak256("gift-1"),
            slot: 4,
            identity: keccak256("identity-2"),
            reason: keccak256("DECLARED_EXCLUDED_COUNTRY"),
            issuedAt: 1_795_000_000
        });
    }

    function run() external {
        T.ClaimTicket memory t = ticket();
        T.IneligibleVerdict memory v = verdict();
        bytes32 sep = T.domainSeparator(CHAIN_ID, VAULT);
        string memory k = "vectors";
        vm.serializeUint(k, "chainId", CHAIN_ID);
        vm.serializeAddress(k, "verifyingContract", VAULT);
        vm.serializeBytes32(k, "domainSeparator", sep);
        vm.serializeBytes32(k, "claimTicketTypehash", T.CLAIM_TICKET_TYPEHASH);
        vm.serializeBytes32(k, "ineligibleVerdictTypehash", T.INELIGIBLE_VERDICT_TYPEHASH);
        vm.serializeBytes32(k, "ticketGiftId", t.giftId);
        vm.serializeUint(k, "ticketSlot", t.slot);
        vm.serializeAddress(k, "ticketRecipient", t.recipient);
        vm.serializeBytes32(k, "ticketIdentity", t.identity);
        vm.serializeUint(k, "ticketValidUntil", t.validUntil);
        vm.serializeBytes32(k, "ticketNonce", t.nonce);
        vm.serializeBytes32(k, "ticketStructHash", T.hashClaimTicket(t));
        vm.serializeBytes32(k, "ticketDigest", T.typedDigest(sep, T.hashClaimTicket(t)));
        vm.serializeBytes32(k, "verdictGiftId", v.giftId);
        vm.serializeUint(k, "verdictSlot", v.slot);
        vm.serializeBytes32(k, "verdictIdentity", v.identity);
        vm.serializeBytes32(k, "verdictReason", v.reason);
        vm.serializeUint(k, "verdictIssuedAt", v.issuedAt);
        vm.serializeBytes32(k, "verdictStructHash", T.hashIneligibleVerdict(v));
        string memory json = vm.serializeBytes32(k, "verdictDigest", T.typedDigest(sep, T.hashIneligibleVerdict(v)));
        vm.writeJson(json, OUT);
    }
}
