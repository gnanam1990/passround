// The stock registry (read-only Tokenized Stocks API) and onchain reads for multipliers and corporate actions.
// The API is treated as untrusted data: every record is validated, and its floating-point multiplier is ignored
// (the multiplier always comes from the token's own uiMultiplier()).
import { getAddress, isAddress, parseAbiItem, type Address } from "viem";
import { STOCK_DECIMALS, STOCKS_API_BASE } from "./constants.ts";

export interface StockRecord {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  iconUrl: string | null;
}

/** The part of `fetch` the registry uses (injected so tests and the server control the network). */
export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface RegistryOptions {
  baseUrl?: string;
  pageSize?: number;
  /** Stops a misbehaving API from paging forever. */
  maxPages?: number;
}

function apiBase(baseUrl: string): string {
  if (baseUrl.endsWith("/")) throw new Error("stocks API base must not end with a trailing slash (it answers 404)");
  return baseUrl;
}

async function getJson(fetch: FetchLike, url: string): Promise<unknown> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`stocks API HTTP ${r.status} for ${url}`);
  return r.json();
}

function parseRecord(raw: unknown): StockRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.contract_address === null || r.contract_address === undefined || r.contract_address === "") return null;
  const addr = String(r.contract_address);
  if (!isAddress(addr, { strict: false })) throw new Error(`stock ${String(r.symbol)} has an invalid address`);
  const symbol = String(r.symbol ?? "").trim();
  if (!/^[A-Za-z0-9.]{1,16}$/.test(symbol)) throw new Error("stock record has an invalid symbol");
  if (r.decimals !== Number(STOCK_DECIMALS))
    throw new Error(`stock ${symbol} does not have ${STOCK_DECIMALS} decimals (has ${String(r.decimals)})`);
  const icon = typeof r.icon_url === "string" && /^https:\/\//.test(r.icon_url) ? r.icon_url : null;
  return {
    symbol,
    name: String(r.name ?? symbol).slice(0, 120),
    address: getAddress(addr),
    decimals: Number(STOCK_DECIMALS),
    iconUrl: icon,
  };
}

export class Registry {
  private readonly bySym = new Map<string, StockRecord>();
  private readonly byAddr = new Map<string, StockRecord>();

  private constructor(records: StockRecord[]) {
    for (const r of records) {
      this.bySym.set(r.symbol.toUpperCase(), r);
      this.byAddr.set(r.address.toLowerCase(), r);
    }
  }

  /** Loads every page of `GET /` (page_size up to 500, following next_page_token). */
  static async load(fetch: FetchLike, opts: RegistryOptions = {}): Promise<Registry> {
    const base = apiBase(opts.baseUrl ?? STOCKS_API_BASE);
    const size = opts.pageSize ?? 500;
    const maxPages = opts.maxPages ?? 50;
    const records: StockRecord[] = [];
    const seen = new Set<string>();
    let token: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= maxPages) throw new Error(`stocks API returned more than ${maxPages} pages`);
      const q = new URLSearchParams({ page_size: String(size) });
      if (token) q.set("page_token", token);
      const body = (await getJson(fetch, `${base}?${q.toString()}`)) as { tokens?: unknown; next_page_token?: unknown };
      if (!Array.isArray(body.tokens)) throw new Error("stocks API page has no tokens list");
      for (const raw of body.tokens) {
        const rec = parseRecord(raw);
        if (rec) records.push(rec);
      }
      const next = typeof body.next_page_token === "string" && body.next_page_token ? body.next_page_token : null;
      if (!next) break;
      if (seen.has(next)) throw new Error("stocks API repeated a page token");
      seen.add(next);
      token = next;
    }
    return new Registry(records);
  }

  all(): StockRecord[] {
    return [...this.bySym.values()];
  }

  bySymbol(symbol: string): StockRecord | undefined {
    return this.bySym.get(symbol.trim().toUpperCase());
  }

  byAddress(address: string): StockRecord | undefined {
    return this.byAddr.get(address.toLowerCase());
  }
}

const UI_MULTIPLIER_ABI = [parseAbiItem("function uiMultiplier() view returns (uint256)")] as const;

export interface MultiplierClient {
  readContract(args: {
    address: Address;
    abi: typeof UI_MULTIPLIER_ABI;
    functionName: "uiMultiplier";
  }): Promise<unknown>;
}

/** Reads the token's current UI multiplier (WAD). */
export async function readMultiplier(client: MultiplierClient, asset: string): Promise<bigint> {
  const m = await client.readContract({
    address: getAddress(asset),
    abi: UI_MULTIPLIER_ABI,
    functionName: "uiMultiplier",
  });
  if (typeof m !== "bigint" || m <= 0n) throw new Error("token returned an invalid multiplier");
  return m;
}

export const ANNOUNCEMENT_EVENT = parseAbiItem(
  "event Announcement(address indexed caller, string id, string description, string uri)",
);

export interface AnnouncementLog {
  blockNumber: bigint | null;
  transactionHash: string | null;
  args: { id?: string; description?: string; uri?: string };
}

export interface CorporateActionClient {
  getLogs(args: {
    address: Address;
    event: typeof ANNOUNCEMENT_EVENT;
    fromBlock: bigint;
    toBlock?: bigint | "latest";
  }): Promise<AnnouncementLog[]>;
}

export interface CorporateActionEvent {
  asset: Address;
  /** The UUID at the end of the announcement URI: the id the API's /corporate-actions/{id} takes. */
  actionId: string;
  /** The event's own id field (not used for lookups). */
  eventId: string;
  description: string;
  blockNumber: bigint | null;
  txHash: string | null;
}

const UUID_AT_END = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

/** Announcement events of one token since `fromBlock`; events without a UUID in their URI are skipped. */
export async function corporateActions(
  client: CorporateActionClient,
  asset: string,
  fromBlock: bigint,
): Promise<CorporateActionEvent[]> {
  const address = getAddress(asset);
  const logs = await client.getLogs({ address, event: ANNOUNCEMENT_EVENT, fromBlock, toBlock: "latest" });
  const out: CorporateActionEvent[] = [];
  for (const l of logs) {
    const m = UUID_AT_END.exec(l.args.uri ?? "");
    if (!m) continue;
    out.push({
      asset: address,
      actionId: m[1]!.toLowerCase(),
      eventId: String(l.args.id ?? ""),
      description: String(l.args.description ?? "").slice(0, 280),
      blockNumber: l.blockNumber,
      txHash: l.transactionHash,
    });
  }
  return out;
}

export type CorporateActionStatus = "ANNOUNCED" | "APPLIED";

export interface CorporateAction {
  id: string;
  status: CorporateActionStatus;
  raw: Record<string, unknown>;
}

/** The API's status values: the live API sends the prefixed enum names; the short forms are accepted too. */
const STATUS_VALUES: Readonly<Record<string, CorporateActionStatus>> = {
  ANNOUNCED: "ANNOUNCED",
  APPLIED: "APPLIED",
  CORPORATE_ACTION_STATUS_ANNOUNCED: "ANNOUNCED",
  CORPORATE_ACTION_STATUS_APPLIED: "APPLIED",
};

/** `GET /corporate-actions/{id}`; only ANNOUNCED and APPLIED (short or prefixed) are accepted. */
export async function fetchCorporateAction(
  fetch: FetchLike,
  id: string,
  opts: { baseUrl?: string } = {},
): Promise<CorporateAction> {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error("invalid corporate action id");
  const base = apiBase(opts.baseUrl ?? STOCKS_API_BASE);
  const body = (await getJson(fetch, `${base}/corporate-actions/${id}`)) as Record<string, unknown>;
  const raw = body.status;
  const status = typeof raw === "string" && Object.hasOwn(STATUS_VALUES, raw) ? STATUS_VALUES[raw] : undefined;
  if (!status) throw new Error(`unknown corporate action status ${String(raw).slice(0, 64)}`);
  return { id, status, raw: body };
}
