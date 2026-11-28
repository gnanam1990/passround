# Deployments

One JSON file per network, written by `contracts/script/DeployBase.s.sol` and checked by `parseDeployment`
(`packages/chain/src/base.ts`) before the server or a script uses it. Nothing is deployed yet: the Base Sepolia deploy
is an owner step in `INTEGRATION.md` (M04).

| File | Written by | Contents |
|---|---|---|
| `base-sepolia.json` | `DeployBase.s.sol` on chain 84532 | `chainId`, `network`, `entryPoint`, `factory`, `paymaster`, `vault`, `assets` (`symbol`, `address`), `deployedAt` (UTC) |
| `base-sepolia.gift-run.json` | `packages/chain/scripts/sepolia-gift-run.ts` | the M04 scripted gift: account addresses, gift id, transaction hashes, decoded Builder Codes, final balances |
| `base-mainnet.json` | `DeployBase.s.sol` on chain 8453, only with `MAINNET_RELEASE_AUTHORIZED=true` (M09) | as above |

No keys or secrets are ever written here.
