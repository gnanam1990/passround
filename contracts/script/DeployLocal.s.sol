// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {ClaimVault} from "../src/ClaimVault.sol";
import {RecipientBindingRegistry} from "../src/RecipientBindingRegistry.sol";
import {IRecipientBindingRegistry} from "../src/IRecipientBindingRegistry.sol";
import {DevToken} from "../src/dev/DevToken.sol";

/// @notice Deterministic LOCAL deployment (anvil, chain 31337) for development and integration tests.
///         Refuses every other chain: public testnet and mainnet deployments need separate authorization.
contract DeployLocal is Script {
    function run() external {
        require(block.chainid == 31337, "DeployLocal: local anvil (31337) only");
        bytes32 tenant = vm.envBytes32("LOCAL_TENANT_COMMITMENT");
        address governance = vm.envAddress("LOCAL_GOVERNANCE");
        address signer = vm.envAddress("LOCAL_BINDING_SIGNER");
        address guardian = vm.envAddress("LOCAL_PAUSE_GUARDIAN");
        vm.startBroadcast();
        DevToken usdc = new DevToken();
        RecipientBindingRegistry registry = new RecipientBindingRegistry(tenant, governance, signer);
        ClaimVault vault = new ClaimVault(
            IRecipientBindingRegistry(address(registry)),
            tenant,
            address(usdc),
            1_000e6,
            5_000e6,
            10_000e6,
            1 days,
            guardian,
            governance
        );
        vm.stopBroadcast();
        console.log("DevToken", address(usdc));
        console.log("RecipientBindingRegistry", address(registry));
        console.log("ClaimVault", address(vault));
    }
}
