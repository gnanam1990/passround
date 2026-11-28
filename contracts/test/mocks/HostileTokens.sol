// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Takes a 1% fee on every transfer (must be rejected by exact balance-delta checks).
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @notice Returns false instead of reverting (SafeERC20 must treat this as failure).
contract FalseReturningToken is ERC20 {
    bool public fail;

    constructor() ERC20("False", "FALSE") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setFail(bool f) external {
        fail = f;
    }

    function transfer(address to, uint256 v) public override returns (bool) {
        if (fail) return false;
        return super.transfer(to, v);
    }

    function transferFrom(address f, address to, uint256 v) public override returns (bool) {
        if (fail) return false;
        return super.transferFrom(f, to, v);
    }
}

/// @notice Calls back into a target during transfers to attempt reentrancy.
contract ReentrantToken is ERC20 {
    address public target;
    bytes public payload;
    bool public reentered;
    bytes public lastRevert;

    constructor() ERC20("Reenter", "RE") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (target != address(0) && !reentered && from != address(0)) {
            reentered = true;
            (bool ok, bytes memory ret) = target.call(payload);
            if (ok) revert("reentrancy succeeded");
            lastRevert = ret;
        }
    }
}
