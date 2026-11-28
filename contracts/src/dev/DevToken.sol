// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title DevToken — LOCAL DEVELOPMENT token for tests and the local chain. Never deployed to a real network.
/// @notice Stands in for the asset the lifted vault was written against (6 decimals) so the lifted tests keep
///         running. M02/M03 replace it with `MockB20` (8 decimals, multiplier, policy and pause hooks).
contract DevToken is ERC20 {
    address public immutable minter;

    constructor() ERC20("Dev Token", "DEV") {
        minter = msg.sender;
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "DevToken: not minter");
        _mint(to, amount);
    }
}
