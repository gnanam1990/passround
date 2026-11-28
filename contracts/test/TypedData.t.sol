// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PassroundTypes as T} from "../src/PassroundTypes.sol";
import {TypedDataVectors} from "../script/TypedDataVectors.s.sol";

/// @notice The committed typed-data vectors still match PassroundTypes (TS checks the same file).
contract TypedDataTest is Test, TypedDataVectors {
    function test_committedVectorsMatchSolidity() public view {
        string memory j = vm.readFile(OUT);
        bytes32 sep = T.domainSeparator(CHAIN_ID, VAULT);
        assertEq(vm.parseJsonBytes32(j, ".domainSeparator"), sep);
        assertEq(vm.parseJsonBytes32(j, ".claimTicketTypehash"), T.CLAIM_TICKET_TYPEHASH);
        assertEq(vm.parseJsonBytes32(j, ".ineligibleVerdictTypehash"), T.INELIGIBLE_VERDICT_TYPEHASH);
        assertEq(vm.parseJsonBytes32(j, ".ticketDigest"), T.typedDigest(sep, T.hashClaimTicket(ticket())));
        assertEq(vm.parseJsonBytes32(j, ".verdictDigest"), T.typedDigest(sep, T.hashIneligibleVerdict(verdict())));
    }

    function test_domainSeparatorBindsChainAndVault() public pure {
        assertTrue(T.domainSeparator(84532, VAULT) != T.domainSeparator(8453, VAULT));
        assertTrue(T.domainSeparator(84532, VAULT) != T.domainSeparator(84532, address(0xBEEF)));
    }
}
