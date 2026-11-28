// Public stats (M05 step 7): counted from the vault's own events, not from the database, with explorer links.
import { PassroundVaultArtifact } from "@passround/chain";
import type { GiftDeps } from "./types.ts";

export interface PublicStats {
  giftsFunded: number;
  slotsFunded: number;
  slotsClaimed: number;
  slotsRefunded: number;
  fromBlock: string;
  toBlock: string;
  recent: { kind: string; tx: string; url: string }[];
}

export interface StatsOptions {
  fromBlock: bigint;
  explorer: string;
  chunk?: bigint;
  recent?: number;
}

/** Counts gifts and slots from GiftFunded, SlotClaimed and SlotRefunded events between `fromBlock` and the head. */
export async function publicStats(d: GiftDeps, o: StatsOptions): Promise<PublicStats> {
  const head = await d.publicClient.getBlockNumber({ cacheTime: 0 });
  const chunk = o.chunk ?? 5_000n;
  const stats: PublicStats = {
    giftsFunded: 0,
    slotsFunded: 0,
    slotsClaimed: 0,
    slotsRefunded: 0,
    fromBlock: o.fromBlock.toString(),
    toBlock: head.toString(),
    recent: [],
  };
  const recent: { kind: string; tx: string; block: bigint }[] = [];
  for (let from = o.fromBlock; from <= head; from += chunk) {
    const to = from + chunk - 1n < head ? from + chunk - 1n : head;
    const logs = (await d.publicClient.getContractEvents({
      address: d.addresses.vault,
      abi: PassroundVaultArtifact.abi,
      fromBlock: from,
      toBlock: to,
    })) as unknown as {
      eventName: string;
      args: Record<string, unknown>;
      transactionHash: string;
      blockNumber: bigint;
    }[];
    for (const l of logs) {
      if (l.eventName === "GiftFunded") {
        stats.giftsFunded++;
        stats.slotsFunded += Number(l.args.slots);
      } else if (l.eventName === "SlotClaimed") stats.slotsClaimed++;
      else if (l.eventName === "SlotRefunded") stats.slotsRefunded++;
      else continue;
      recent.push({ kind: l.eventName, tx: l.transactionHash, block: l.blockNumber });
    }
  }
  const base = o.explorer.replace(/\/$/, "");
  stats.recent = recent
    .sort((a, b) => (a.block === b.block ? 0 : a.block > b.block ? -1 : 1))
    .slice(0, o.recent ?? 10)
    .map((r) => ({ kind: r.kind, tx: r.tx, url: `${base}/tx/${r.tx}` }));
  return stats;
}

/** Caches publicStats for `ttlMs` so a public route cannot be used to hammer the RPC. */
export function cachedStats(d: GiftDeps, o: StatsOptions, ttlMs = 60_000): () => Promise<PublicStats> {
  let at = 0;
  let value: Promise<PublicStats> | null = null;
  return () => {
    const now = Date.now();
    if (!value || now - at > ttlMs) {
      at = now;
      value = publicStats(d, o).catch((e) => {
        value = null;
        throw e;
      });
    }
    return value;
  };
}
