// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

interface IStock {
    function decimals() external view returns (uint8);
    function uiMultiplier() external view returns (uint256);
    function policyId(bytes32 scope) external view returns (uint64);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function mint(address to, uint256 amount) external;
    function transferWithMemo(address to, uint256 amount, bytes32 memo) external returns (bool);
    function transferFromWithMemo(address from, address to, uint256 amount, bytes32 memo) external returns (bool);
}

/// @notice The smallest escrow shape Passround needs: pull from a sender, hold, push to someone.
contract SpikeVault {
    function pull(IStock t, address from, uint256 amount, bytes32 memo) external {
        uint256 before = t.balanceOf(address(this));
        require(t.transferFromWithMemo(from, address(this), amount, memo), "pull");
        require(t.balanceOf(address(this)) - before == amount, "pull delta");
    }

    function push(IStock t, address to, uint256 amount, bytes32 memo) external {
        require(t.transferWithMemo(to, amount, memo), "push");
    }
}

/// @notice S1/S3 spike (M01): a live Coinbase tokenized stock, run through the B20 precompile on a Base mainnet fork.
///         Opt-in: `BASE_FORK_RPC=<url> forge test --network base --hardfork base:Denim --match-contract B20ForkTest`.
///         Skips when BASE_FORK_RPC is not set. A fork simulation, not a mainnet transaction (S1 still needs one).
contract B20ForkTest is Test {
    IStock internal constant NVDAC = IStock(0xb20000000000000000000078ee7ce2fE4908108C);
    /// Holds MINT_ROLE on the live tokens (from the Tokenized Stocks API `/chains`, checked with hasRole).
    address internal constant SUPPLY_MANAGER = 0xD1Ca4dAcdf3231011D175351f1f02D15C7c5664C;
    bytes32 internal constant TRANSFER_EXECUTOR_POLICY =
        0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
    }

    function test_forkReadsLiveStockThroughThePrecompile() public view {
        assertEq(NVDAC.decimals(), 8);
        assertGe(NVDAC.uiMultiplier(), 1e18);
        assertEq(NVDAC.policyId(TRANSFER_EXECUTOR_POLICY), 5);
    }

    function test_forkVaultContractCanPullHoldAndPushAStock() public {
        address sender = makeAddr("sender");
        address receiver = makeAddr("receiver");
        SpikeVault vault = new SpikeVault();
        uint256 amount = 100_000; // 0.001 share in raw 8-decimal units
        vm.prank(SUPPLY_MANAGER);
        NVDAC.mint(sender, amount);

        vm.prank(sender);
        NVDAC.approve(address(vault), amount);
        vault.pull(NVDAC, sender, amount, keccak256("gift-1"));
        assertEq(NVDAC.balanceOf(address(vault)), amount);

        vault.push(NVDAC, receiver, amount, keccak256("gift-1"));
        assertEq(NVDAC.balanceOf(receiver), amount);
        assertEq(NVDAC.balanceOf(address(vault)), 0);
    }
}
