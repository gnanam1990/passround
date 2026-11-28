// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title DevToken — LOCAL DEVELOPMENT token for tests and the local chain. Never deployed to a real network.
/// @notice An 8-decimal stand-in for a stock token in the lifted tests and the local chain. M03 adds `MockB20`
///         (multiplier, policy and pause hooks) for the gift vault.
contract DevToken is ERC20 {
    address public immutable minter;

    constructor() ERC20("Dev Token", "DEV") {
        minter = msg.sender;
    }

    function decimals() public pure override returns (uint8) {
        return 8;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "DevToken: not minter");
        _mint(to, amount);
    }
}
