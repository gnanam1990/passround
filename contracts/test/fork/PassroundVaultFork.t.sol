// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PassroundVault} from "../../src/PassroundVault.sol";
import {IPassroundVault} from "../../src/IPassroundVault.sol";
import {PassroundTypes} from "../../src/PassroundTypes.sol";

interface ILiveStock {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function mint(address to, uint256 amount) external;
}

/// @notice 03-TEST-PLAN.md fork test: fund → claim → refund with PassroundVault against a live Coinbase tokenized stock
///         (B20 precompile) on a Base mainnet fork. Opt-in, like the M01 spike:
///         `BASE_FORK_RPC=<url> forge test --network base --hardfork base:Denim --match-contract PassroundVaultForkTest`.
///         Skips when BASE_FORK_RPC is not set. A simulation, not a mainnet transaction.
contract PassroundVaultForkTest is Test {
    ILiveStock internal constant NVDAC = ILiveStock(0xb20000000000000000000078ee7ce2fE4908108C);
    address internal constant SUPPLY_MANAGER = 0xD1Ca4dAcdf3231011D175351f1f02D15C7c5664C;
    uint256 internal constant SIGNER_PK = 0xA11CE;
    uint96 internal constant PER_SLOT = 50_000; // 0.0005 share

    PassroundVault internal vault;
    address internal sender = makeAddr("sender");
    address internal receiver = makeAddr("receiver");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](1);
        assets[0] = IPassroundVault.InitialAsset(
            address(NVDAC), IPassroundVault.AssetConfig(true, PER_SLOT, 3 * PER_SLOT, 3 * PER_SLOT, 3 * PER_SLOT)
        );
        vault = new PassroundVault(makeAddr("owner"), vm.addr(SIGNER_PK), assets);
        vm.prank(SUPPLY_MANAGER);
        NVDAC.mint(sender, 3 * PER_SLOT);
    }

    function test_forkFundClaimAndRefundALiveStock() public {
        IPassroundVault.GiftTerms memory t = IPassroundVault.GiftTerms({
            asset: address(NVDAC),
            amountPerSlot: PER_SLOT,
            slots: 3,
            notBefore: 0,
            expiresAt: uint64(block.timestamp + 1 days),
            audience: keccak256("chat"),
            messageHash: bytes32(0),
            salt: bytes32(uint256(1)),
            channel: 1
        });
        vm.startPrank(sender);
        NVDAC.approve(address(vault), 3 * PER_SLOT);
        bytes32 id = vault.fund(t);
        vm.stopPrank();
        assertEq(NVDAC.balanceOf(address(vault)), 3 * PER_SLOT);

        PassroundTypes.ClaimTicket memory tk = PassroundTypes.ClaimTicket(
            id, 0, receiver, keccak256("tg:receiver"), uint64(block.timestamp + 600), keccak256("n1")
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, vault.ticketDigest(tk));
        vm.prank(receiver);
        vault.claim(tk, abi.encodePacked(r, s, v));
        assertEq(NVDAC.balanceOf(receiver), PER_SLOT);

        PassroundTypes.IneligibleVerdict memory vd = PassroundTypes.IneligibleVerdict(
            id, 1, keccak256("tg:other"), keccak256("DECLARED_EXCLUDED_COUNTRY"), uint64(block.timestamp)
        );
        (v, r, s) = vm.sign(SIGNER_PK, vault.verdictDigest(vd));
        vault.refundIneligible(vd, abi.encodePacked(r, s, v));
        assertEq(NVDAC.balanceOf(sender), PER_SLOT);

        vm.warp(block.timestamp + 1 days + 1);
        uint16[] memory last = new uint16[](1);
        last[0] = 2;
        vault.refundExpired(id, last);
        assertEq(NVDAC.balanceOf(sender), 2 * PER_SLOT);
        assertEq(NVDAC.balanceOf(address(vault)), 0);
        assertEq(vault.openAmount(address(NVDAC)), 0);
    }
}
