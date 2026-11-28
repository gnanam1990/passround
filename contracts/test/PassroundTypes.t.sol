// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PassroundTypes} from "../src/PassroundTypes.sol";

contract PassroundTypesTest is Test {
    function test_channelCodesAreAsciiBytes() public pure {
        assertEq(PassroundTypes.CHANNEL_TELEGRAM, bytes4("TG01"));
        assertEq(PassroundTypes.CHANNEL_IMESSAGE, bytes4("IM01"));
    }

    function test_unknownChannelRejected() public pure {
        assertFalse(PassroundTypes.isSupportedChannel(bytes4("WA01")));
        assertFalse(PassroundTypes.isSupportedChannel(bytes4(0)));
        assertTrue(PassroundTypes.isSupportedChannel(bytes4("TG01")));
    }
}
