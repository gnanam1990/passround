// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test stand-in for a Base B20 tokenized stock (M03 step 7): 8 decimals, settable `uiMultiplier` (WAD),
///         a transfer policy that can block an address, per-feature pause, memo transfers with a memo event,
///         and a revert on a transfer to the token itself. `feeBps` makes it a fee-on-transfer token for the
///         exact-delta tests.
contract MockB20 is ERC20 {
    bytes32 public constant FEATURE_TRANSFER = keccak256("TRANSFER");

    uint256 public uiMultiplier = 1e18;
    uint16 public feeBps;
    mapping(address account => bool) public blocked;
    mapping(bytes32 feature => bool) public paused;

    event TransferMemo(address indexed from, address indexed to, uint256 amount, bytes32 indexed memo);

    error PolicyForbids(address account);
    error FeaturePaused(bytes32 feature);
    error TransferToToken();

    constructor(string memory symbol_) ERC20(symbol_, symbol_) {}

    function decimals() public pure override returns (uint8) {
        return 8;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setUiMultiplier(uint256 m) external {
        uiMultiplier = m;
    }

    function setBlocked(address account, bool b) external {
        blocked[account] = b;
    }

    function setPaused(bytes32 feature, bool p) external {
        paused[feature] = p;
    }

    function setFeeBps(uint16 bps) external {
        feeBps = bps;
    }

    /// @notice Mirrors the B20 PolicyRegistry check the vault would see.
    function isAuthorized(address account) external view returns (bool) {
        return !blocked[account];
    }

    function transferWithMemo(address to, uint256 amount, bytes32 memo) external returns (bool) {
        _transfer(msg.sender, to, amount);
        emit TransferMemo(msg.sender, to, amount, memo);
        return true;
    }

    function transferFromWithMemo(address from, address to, uint256 amount, bytes32 memo) external returns (bool) {
        _spendAllowance(from, msg.sender, amount);
        _transfer(from, to, amount);
        emit TransferMemo(from, to, amount, memo);
        return true;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            if (paused[FEATURE_TRANSFER]) revert FeaturePaused(FEATURE_TRANSFER);
            if (to == address(this)) revert TransferToToken();
            if (blocked[from]) revert PolicyForbids(from);
            if (blocked[to]) revert PolicyForbids(to);
            if (blocked[msg.sender]) revert PolicyForbids(msg.sender);
            uint256 fee = (value * feeBps) / 10_000;
            if (fee > 0) super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
            return;
        }
        super._update(from, to, value);
    }
}

/// @notice Returns false from the memo transfers instead of reverting (the vault must treat it as a failure).
contract FalseB20 {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferWithMemo(address, uint256, bytes32) external pure returns (bool) {
        return false;
    }

    function transferFromWithMemo(address, address, uint256, bytes32) external pure returns (bool) {
        return false;
    }
}
