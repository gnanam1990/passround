// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title DevToken — LOCAL DEVELOPMENT token for tests and the local chain. Never deployed to a real network.
/// @notice An 8-decimal stand-in for a stock token in the lifted tests and the local chain. It has the B20 memo
///         transfers the gift vault uses; `test/mocks/MockB20.sol` adds multiplier, policy and pause hooks.
contract DevToken is ERC20 {
    address public immutable minter;

    event TransferMemo(address indexed from, address indexed to, uint256 amount, bytes32 indexed memo);

    constructor() ERC20("Dev Token", "DEV") {
        minter = msg.sender;
    }

    /// @notice 8 decimals, like a tokenized stock.
    function decimals() public pure override returns (uint8) {
        return 8;
    }

    /// @notice Mints test units (deployer only).
    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "DevToken: not minter");
        _mint(to, amount);
    }

    /// @notice B20-style memo transfer, so the gift vault uses one code path on the local chain and on Base.
    function transferWithMemo(address to, uint256 amount, bytes32 memo) external returns (bool) {
        _transfer(msg.sender, to, amount);
        emit TransferMemo(msg.sender, to, amount, memo);
        return true;
    }

    /// @notice B20-style memo transfer from an allowance.
    function transferFromWithMemo(address from, address to, uint256 amount, bytes32 memo) external returns (bool) {
        _spendAllowance(from, msg.sender, amount);
        _transfer(from, to, amount);
        emit TransferMemo(from, to, amount, memo);
        return true;
    }
}
