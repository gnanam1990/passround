// M04 scripted gift run on Base Sepolia (INTEGRATION.md, M04): environment checks and the runner. Owner-run only,
// after DeployBase, through packages/chain/scripts/sepolia-gift-run.ts. It reads deployments/base-sepolia.json, runs packages/chain
// runGiftScenario against the live chain (it waits about an hour for the gift to expire), and writes
// deployments/base-sepolia.gift-run.json with the transaction hashes. Keys come from the environment and are never
// printed.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  BASE_SEPOLIA,
  baseChain,
  parseDeployment,
  runGiftScenario,
  SponsorPaymasterArtifact,
  type BaseDeployment,
} from "../src/index.ts";

/** Error text safe to print: the RPC URL (which usually carries a provider key) is replaced. */
export function redact(message: string, secrets: string[]): string {
  let out = message;
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out;
}

export interface DeploymentReader {
  getCode(args: { address: Address }): Promise<Hex | undefined>;
  readContract(args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  }): Promise<unknown>;
}

/** Checks on chain that the deployment file names real, wired contracts before any key signs anything. */
export async function checkDeploymentOnChain(r: DeploymentReader, d: BaseDeployment, owner: Address): Promise<void> {
  const stock = d.assets[0]!.address;
  const named: [string, Address][] = [
    ["entryPoint", d.entryPoint],
    ["factory", d.factory],
    ["paymaster", d.paymaster],
    ["vault", d.vault],
    ["stock", stock],
  ];
  for (const [name, a] of named) {
    const code = await r.getCode({ address: a });
    if (!code || code === "0x") throw new Error(`deployment check: ${name} ${a} has no code`);
  }
  const pm = SponsorPaymasterArtifact.abi as readonly unknown[];
  const current = getAddress(
    (await r.readContract({ address: d.paymaster, abi: pm, functionName: "owner" })) as Address,
  );
  if (current !== getAddress(owner))
    throw new Error("deployment check: the paymaster is not owned by the relayer key (run acceptOwnership, D-44)");
  if (!(await r.readContract({ address: d.paymaster, abi: pm, functionName: "callTargets", args: [d.vault] })))
    throw new Error("deployment check: the paymaster does not sponsor calls to the vault");
  if (!(await r.readContract({ address: d.paymaster, abi: pm, functionName: "approveTokens", args: [stock] })))
    throw new Error("deployment check: the paymaster does not sponsor approve on the stock");
}

export interface SepoliaRunEnv {
  rpcUrl: string;
  deployerKey: Hex;
  relayerKey: Hex;
  complianceKey: Hex;
  builderCode: string | null;
}

const KEY = /^0x[0-9a-fA-F]{64}$/;

/** Checks the environment; the messages name variables, never values. */
export function loadRunEnv(env: NodeJS.ProcessEnv): SepoliaRunEnv {
  const problems: string[] = [];
  const key = (name: string): Hex => {
    const v = env[name]?.trim() ?? "";
    if (!KEY.test(v)) problems.push(`${name} must be a 32-byte hex private key`);
    return v as Hex;
  };
  const rpcUrl = env.BASE_SEPOLIA_RPC_URL?.trim() ?? "";
  if (!/^https:\/\/\S+$/.test(rpcUrl)) problems.push("BASE_SEPOLIA_RPC_URL must be an https URL");
  const deployerKey = key("SEPOLIA_DEPLOYER_PRIVATE_KEY");
  const relayerKey = key("RELAYER_PRIVATE_KEY");
  const complianceKey = key("COMPLIANCE_SIGNER_PRIVATE_KEY");
  const distinct = new Set([deployerKey, relayerKey, complianceKey].map((k) => k.toLowerCase()));
  if (problems.length === 0 && distinct.size !== 3)
    problems.push("the deployer, relayer and compliance signer must be three different keys");
  const code = env.BUILDER_CODE?.trim() || null;
  if (code !== null && !/^[A-Za-z0-9_]{1,64}$/.test(code)) problems.push("BUILDER_CODE has invalid characters");
  if (problems.length) throw new Error(`sepolia gift run: ${problems.join("; ")}`);
  return { rpcUrl, deployerKey, relayerKey, complianceKey, builderCode: code };
}

/** Loads and checks deployments/base-sepolia.json; refuses any other network. */
export function loadSepoliaDeployment(root: string): BaseDeployment {
  const d = parseDeployment(JSON.parse(readFileSync(join(root, "deployments", "base-sepolia.json"), "utf8")));
  if (d.chainId !== BASE_SEPOLIA.chainId) throw new Error("deployments/base-sepolia.json is not for Base Sepolia");
  return d;
}

/** Runs the scripted gift on Base Sepolia and writes the report next to the deployment. */
export async function runOnSepolia(root: string, processEnv: NodeJS.ProcessEnv): Promise<void> {
  const env = loadRunEnv(processEnv);
  try {
    await run(root, env);
  } catch (e) {
    // The original error holds the RPC URL with its provider key, so it is not attached as `cause`.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(redact((e as Error).message, [env.rpcUrl]));
  }
}

async function run(root: string, env: SepoliaRunEnv): Promise<void> {
  const d = loadSepoliaDeployment(root);
  const chain = baseChain(BASE_SEPOLIA.chainId, env.rpcUrl);
  const transport = http(env.rpcUrl);
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  if (BigInt(await publicClient.getChainId()) !== BASE_SEPOLIA.chainId) throw new Error("the RPC is not Base Sepolia");
  const deployer = createWalletClient({ account: privateKeyToAccount(env.deployerKey), chain, transport });
  const relayer = createWalletClient({ account: privateKeyToAccount(env.relayerKey), chain, transport });
  await checkDeploymentOnChain(publicClient as unknown as DeploymentReader, d, relayer.account.address);
  const stock = d.assets[0]!.address;
  const fees = await publicClient.estimateFeesPerGas();
  const report = await runGiftScenario({
    chainId: BASE_SEPOLIA.chainId,
    publicClient,
    relayer,
    complianceSigner: privateKeyToAccount(env.complianceKey),
    addresses: { entryPoint: d.entryPoint, factory: d.factory, paymaster: d.paymaster, vault: d.vault, stock },
    builderCode: env.builderCode,
    fees: { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas },
    async mint(to, amount) {
      const hash = await deployer.writeContract({
        address: stock,
        abi: parseAbi(["function mint(address to, uint256 amount)"]),
        functionName: "mint",
        args: [to, amount],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      return hash;
    },
    async sponsor(account) {
      const hash = await relayer.writeContract({
        address: d.paymaster,
        abi: SponsorPaymasterArtifact.abi,
        functionName: "setSponsored",
        args: [account, true],
      });
      await publicClient.waitForTransactionReceipt({ hash });
    },
    async waitUntil(ts) {
      for (;;) {
        const now = (await publicClient.getBlock()).timestamp;
        if (now > ts) return;
        console.log(`waiting for expiry: ${ts - now + 1n} s left`);
        await new Promise((r) => setTimeout(r, 30_000));
      }
    },
    log: (l) => console.log(l),
  });
  const out = join(root, "deployments", "base-sepolia.gift-run.json");
  writeFileSync(out, `${JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
  for (const [step, hash] of Object.entries(report.txs)) console.log(`${step}: ${BASE_SEPOLIA.explorer}/tx/${hash}`);
  console.log(`wrote ${out}`);
}
