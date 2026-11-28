// Test world for the gift services: anvil with the local stack (PassroundVault + DevToken as the stock), a disposable
// migrated database with one tenant, passkey users, and GiftDeps wired to all of it.
import { randomBytes } from "node:crypto";
import { toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ANVIL_KEYS,
  deployLocalStack,
  DevTokenArtifact,
  PasskeyAccountFactoryArtifact,
  SoftwareAuthenticator,
  SponsorPaymasterArtifact,
  startAnvil,
  type Anvil,
  type LocalStack,
} from "@passround/chain";
import { provisionTenant, type KeyMaterial } from "@passround/domain";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import type { AssetDirectory, AssetEntry, GiftChannel, GiftDeps } from "../src/types.ts";

export const RP = { origin: "https://approve.passround.test", rpId: "approve.passround.test" } as const;
export const WAD = 10n ** 18n;

export interface User {
  platformUserId: string;
  auth: SoftwareAuthenticator;
  account: Address;
}

export interface GiftWorld {
  anvil: Anvil;
  stack: LocalStack;
  db: TestDatabase;
  deps: GiftDeps;
  stock: AssetEntry & {
    setPolicy(p: { authorized: boolean | null; paused: boolean }): void;
    setMultiplier(m: bigint): void;
  };
  logs: { event: string; fields: Record<string, unknown> }[];
  user(platformUserId: string): Promise<User>;
  mint(to: Address, raw: bigint): Promise<void>;
  balance(who: Address): Promise<bigint>;
  setNow(d: Date | null): void;
  stop(): Promise<void>;
}

export async function buildGiftWorld(): Promise<GiftWorld> {
  const anvil = await startAnvil();
  const stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: `0x${"aa".repeat(32)}`,
    bindingSigner: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
  });
  // D-44: the relayer owns the paymaster, so the server can sponsor new accounts.
  const t = await stack.deployer.writeContract({
    address: stack.addresses.paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "transferOwnership",
    args: [stack.relayer.account.address],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: t });
  const accept = await stack.relayer.writeContract({
    address: stack.addresses.paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "acceptOwnership",
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: accept });

  const db = await createTestDatabase();
  const material: KeyMaterial = { kek: randomBytes(32), commitmentKey: randomBytes(32), keyVersion: 1 };
  const { tenantId } = await provisionTenant(db.pool, material, "Passround test");

  let policy: { authorized: boolean | null; paused: boolean } = { authorized: null, paused: false };
  let multiplier = WAD;
  const stock = {
    symbol: "DEV",
    address: stack.addresses.usdc,
    multiplier: async () => multiplier,
    policy: async () => policy,
    setPolicy(p: { authorized: boolean | null; paused: boolean }) {
      policy = p;
    },
    setMultiplier(m: bigint) {
      multiplier = m;
    },
  };
  const assets: AssetDirectory = {
    bySymbol: (s) => (s.toUpperCase() === "DEV" ? stock : undefined),
    byAddress: (a) => (a.toLowerCase() === stock.address.toLowerCase() ? stock : undefined),
    all: () => [stock],
  };

  const users = new Map<string, User>();
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  let fixedNow: Date | null = null;

  const deps: GiftDeps = {
    pool: db.pool,
    tenantId,
    chainId: stack.chainId,
    publicClient: stack.publicClient,
    relayer: stack.relayer,
    compliance: privateKeyToAccount(ANVIL_KEYS.compliance),
    addresses: {
      entryPoint: stack.addresses.entryPoint,
      factory: stack.addresses.factory,
      paymaster: stack.addresses.paymaster,
      vault: stack.addresses.giftVault,
    },
    assets,
    senders: {
      async accountFor(_channel: GiftChannel, id: string) {
        const u = users.get(id);
        return u ? { account: u.account, key: u.auth.publicKey } : null;
      },
    },
    identitySalt: toHex(randomBytes(32)) as Hex,
    challengeKey: toHex(randomBytes(32)) as Hex,
    builderCode: "bc_passround_test",
    excludedCountries: ["US", "GB", "CU", "IR", "KP", "SY"],
    allowUnknownSignal: false,
    publicBaseUrl: "https://app.passround.test",
    rp: RP,
    now: () => fixedNow ?? new Date(),
    log: (event, fields) => logs.push({ event, fields }),
  };

  return {
    anvil,
    stack,
    db,
    deps,
    stock,
    logs,
    async user(platformUserId) {
      const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
      const account = (await stack.publicClient.readContract({
        address: stack.addresses.factory,
        abi: PasskeyAccountFactoryArtifact.abi,
        functionName: "accountAddress",
        args: [auth.publicKey.qx, auth.publicKey.qy],
      })) as Address;
      const u = { platformUserId, auth, account };
      users.set(platformUserId, u);
      return u;
    },
    async mint(to, raw) {
      const h = await stack.deployer.writeContract({
        address: stack.addresses.usdc,
        abi: DevTokenArtifact.abi,
        functionName: "mint",
        args: [to, raw],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: h });
    },
    async balance(who) {
      return (await stack.publicClient.readContract({
        address: stack.addresses.usdc,
        abi: DevTokenArtifact.abi,
        functionName: "balanceOf",
        args: [who],
      })) as bigint;
    },
    setNow(d) {
      fixedNow = d;
    },
    async stop() {
      await db.drop();
      await anvil.stop();
    },
  };
}
