// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PassroundVault} from "../src/PassroundVault.sol";
import {IPassroundVault} from "../src/IPassroundVault.sol";
import {PasskeyAccountFactory} from "../src/dev/PasskeyAccountFactory.sol";
import {SponsorPaymaster, SponsorGasCaps} from "../src/dev/SponsorPaymaster.sol";

/// @notice Base deployment (M04): passkey account factory, sponsor paymaster and PassroundVault, wired together, and
///         `deployments/<network>.json` written for the server. Base Sepolia only; Base mainnet also needs
///         MAINNET_RELEASE_AUTHORIZED=true (M09). The test stock is created first through the B20 factory (S3) and
///         passed in as STOCK_ADDRESS.
///
///         Run (owner, integration phase):
///         forge script script/DeployBase.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL --private-key $SEPOLIA_DEPLOYER_PRIVATE_KEY --broadcast
contract DeployBase is Script {
    address internal constant ENTRYPOINT_V08 = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant BASE_MAINNET = 8453;

    struct Config {
        address stock;
        string stockSymbol;
        address vaultOwner;
        address complianceSigner;
        address relayer;
        IPassroundVault.AssetConfig caps;
        uint256 paymasterDeposit;
        bool mainnetAuthorized;
    }

    struct Deployed {
        address factory;
        address paymaster;
        address vault;
    }

    error WrongChain(uint256 chainId);
    error MainnetNotAuthorized();
    error NoEntryPoint();
    error NoStockCode(address stock);
    error ZeroAddress(string name);

    /// @notice Tiny testnet caps (raw 8-decimal units of the test stock).
    function testnetCaps() public pure returns (IPassroundVault.AssetConfig memory) {
        return IPassroundVault.AssetConfig(true, 1e8, 5e8, 10e8, 100e8);
    }

    function configFromEnv() public view returns (Config memory c) {
        c.stock = vm.envAddress("STOCK_ADDRESS");
        c.stockSymbol = vm.envOr("STOCK_SYMBOL", string("PRTST"));
        c.vaultOwner = vm.envAddress("VAULT_OWNER");
        c.complianceSigner = vm.envAddress("COMPLIANCE_SIGNER");
        c.relayer = vm.envAddress("RELAYER_ADDRESS");
        c.caps = testnetCaps();
        c.paymasterDeposit = vm.envOr("PAYMASTER_DEPOSIT_WEI", uint256(0.02 ether));
        c.mainnetAuthorized = vm.envOr("MAINNET_RELEASE_AUTHORIZED", false);
    }

    /// @notice Checks the chain and the inputs before anything is deployed.
    function check(Config memory c) public view {
        if (block.chainid == BASE_MAINNET) {
            if (!c.mainnetAuthorized) revert MainnetNotAuthorized();
        } else if (block.chainid != BASE_SEPOLIA) {
            revert WrongChain(block.chainid);
        }
        if (ENTRYPOINT_V08.code.length == 0) revert NoEntryPoint();
        if (c.stock.code.length == 0) revert NoStockCode(c.stock);
        if (c.vaultOwner == address(0)) revert ZeroAddress("VAULT_OWNER");
        if (c.complianceSigner == address(0)) revert ZeroAddress("COMPLIANCE_SIGNER");
        if (c.relayer == address(0)) revert ZeroAddress("RELAYER_ADDRESS");
    }

    /// @notice Deploys and wires the contracts. The paymaster's ownership is offered to the relayer (two-step).
    function deploy(Config memory c) public returns (Deployed memory d) {
        check(c);
        PasskeyAccountFactory factory = new PasskeyAccountFactory(IEntryPoint(ENTRYPOINT_V08));
        SponsorPaymaster paymaster =
            new SponsorPaymaster(IEntryPoint(ENTRYPOINT_V08), SponsorGasCaps.passroundDefaults());
        IPassroundVault.InitialAsset[] memory assets = new IPassroundVault.InitialAsset[](1);
        assets[0] = IPassroundVault.InitialAsset(c.stock, c.caps);
        PassroundVault vault = new PassroundVault(c.vaultOwner, c.complianceSigner, assets);
        paymaster.setBundler(c.relayer, true);
        paymaster.setCallTarget(address(vault), true);
        paymaster.setApproveToken(c.stock, true);
        if (c.paymasterDeposit > 0) paymaster.deposit{value: c.paymasterDeposit}();
        // D-44: the relayer will own the paymaster (it sponsors new accounts); it accepts with acceptOwnership().
        paymaster.transferOwnership(c.relayer);
        d = Deployed(address(factory), address(paymaster), address(vault));
    }

    /// @notice `YYYY-MM-DDTHH:MM:SSZ` for a unix time.
    function isoUtc(uint256 ts) public pure returns (string memory) {
        (uint256 y, uint256 m, uint256 d) = _civil(ts / 86400);
        uint256 secs = ts % 86400;
        string memory date = string.concat(vm.toString(y), "-", _two(m), "-", _two(d));
        return string.concat(date, "T", _two(secs / 3600), ":", _two((secs / 60) % 60), ":", _two(secs % 60), "Z");
    }

    /// @dev Civil date from days since 1970-01-01 (proleptic Gregorian, H. Hinnant's algorithm).
    function _civil(uint256 dayCount) private pure returns (uint256 y, uint256 m, uint256 d) {
        uint256 z = dayCount + 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        d = doy - (153 * mp + 2) / 5 + 1;
        m = mp < 10 ? mp + 3 : mp - 9;
        y = yoe + era * 400 + (m <= 2 ? 1 : 0);
    }

    function _two(uint256 v) private pure returns (string memory) {
        return v < 10 ? string.concat("0", vm.toString(v)) : vm.toString(v);
    }

    /// @notice The `deployments/<network>.json` document (checked by `parseDeployment` in packages/chain).
    function toJson(Config memory c, Deployed memory d, uint256 deployedAt) public returns (string memory) {
        string memory asset = "asset";
        vm.serializeString(asset, "symbol", c.stockSymbol);
        string memory assetJson = vm.serializeAddress(asset, "address", c.stock);
        string memory root = "deployment";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeString(root, "network", block.chainid == BASE_MAINNET ? "base-mainnet" : "base-sepolia");
        vm.serializeAddress(root, "entryPoint", ENTRYPOINT_V08);
        vm.serializeAddress(root, "factory", d.factory);
        vm.serializeAddress(root, "paymaster", d.paymaster);
        vm.serializeAddress(root, "vault", d.vault);
        vm.serializeString(root, "deployedAt", isoUtc(deployedAt));
        // The asset list is spliced in as raw JSON (forge serializes string arrays as strings).
        string memory base = vm.serializeString(root, "assets", "__ASSETS__");
        return vm.replace(base, '"__ASSETS__"', string.concat("[", assetJson, "]"));
    }

    function run() external {
        Config memory c = configFromEnv();
        vm.startBroadcast();
        Deployed memory d = deploy(c);
        vm.stopBroadcast();
        string memory path = string.concat(
            vm.projectRoot(),
            "/../deployments/",
            block.chainid == BASE_MAINNET ? "base-mainnet" : "base-sepolia",
            ".json"
        );
        vm.writeFile(path, toJson(c, d, block.timestamp));
        console.log("PasskeyAccountFactory", d.factory);
        console.log("SponsorPaymaster", d.paymaster);
        console.log("PassroundVault", d.vault);
        console.log("wrote", path);
    }
}
