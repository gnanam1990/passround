// M02: the stock registry (Tokenized Stocks API) and the corporate-action reader. Network calls are injected.
import { describe, expect, it } from "vitest";
import {
  corporateActions,
  fetchCorporateAction,
  readMultiplier,
  Registry,
  type CorporateActionClient,
  type FetchLike,
} from "../src/index.ts";

const NVDA = "0xb20000000000000000000078ee7ce2fE4908108C";
const TSLA = "0xb2000000000000000000001e800a7f5189430cD0";

function fakeFetch(pages: Record<string, unknown>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const body = pages[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({ code: 5, message: "Not Found" }) };
    return { ok: true, status: 200, json: async () => body };
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const BASE = "https://api.coinbase.com/v1/tokenized-stocks";
const rec = (symbol: string, address: string | null, decimals = 8) => ({
  symbol,
  name: `${symbol} Inc.`,
  decimals,
  contract_address: address,
  icon_url: `https://icons.example/${symbol}.png`,
  multiplier: 1.0005379395763694,
  total_supply: 72958.85,
});

describe("Registry", () => {
  it("fetches every page, skips records without an address, and looks up by symbol and address", async () => {
    const f = fakeFetch({
      [`${BASE}?page_size=500`]: { tokens: [rec("NVDAc", NVDA), rec("GHOSTc", null)], next_page_token: "p2" },
      [`${BASE}?page_size=500&page_token=p2`]: { tokens: [rec("TSLAc", TSLA)] },
    });
    const r = await Registry.load(f, { baseUrl: BASE });
    expect(f.calls).toHaveLength(2);
    expect(r.all().map((s) => s.symbol)).toEqual(["NVDAc", "TSLAc"]);
    expect(r.bySymbol("nvdac")?.address).toBe(NVDA);
    expect(r.byAddress(TSLA.toLowerCase())?.symbol).toBe("TSLAc");
    expect(r.bySymbol("GHOSTc")).toBeUndefined();
    expect(r.bySymbol("NVDAc")).toEqual({
      symbol: "NVDAc",
      name: "NVDAc Inc.",
      address: NVDA,
      decimals: 8,
      iconUrl: "https://icons.example/NVDAc.png",
    });
  });

  it("does not take the API's floating-point multiplier (the multiplier is read onchain)", async () => {
    const f = fakeFetch({ [`${BASE}?page_size=500`]: { tokens: [rec("NVDAc", NVDA)] } });
    const r = await Registry.load(f, { baseUrl: BASE });
    expect(r.bySymbol("NVDAc")).not.toHaveProperty("multiplier");
  });

  it("refuses an API error, a bad address, a non-8-decimal stock and a page loop", async () => {
    await expect(Registry.load(fakeFetch({}), { baseUrl: BASE })).rejects.toThrow(/HTTP 404/);
    const bad = fakeFetch({ [`${BASE}?page_size=500`]: { tokens: [rec("BADc", "0x1234")] } });
    await expect(Registry.load(bad, { baseUrl: BASE })).rejects.toThrow(/address/);
    const six = fakeFetch({ [`${BASE}?page_size=500`]: { tokens: [rec("SIXc", NVDA, 6)] } });
    await expect(Registry.load(six, { baseUrl: BASE })).rejects.toThrow(/8 decimals/);
    const loop = fakeFetch({
      [`${BASE}?page_size=500`]: { tokens: [rec("NVDAc", NVDA)], next_page_token: "same" },
      [`${BASE}?page_size=500&page_token=same`]: { tokens: [], next_page_token: "same" },
    });
    await expect(Registry.load(loop, { baseUrl: BASE })).rejects.toThrow(/page/);
  });

  it("refuses a base URL with a trailing slash (the API answers 404 there)", async () => {
    await expect(Registry.load(fakeFetch({}), { baseUrl: `${BASE}/` })).rejects.toThrow(/trailing slash/);
  });
});

describe("readMultiplier", () => {
  it("reads uiMultiplier() and refuses zero", async () => {
    const client = { readContract: async () => 1_000_537_939_576_369_481n };
    expect(await readMultiplier(client, NVDA)).toBe(1_000_537_939_576_369_481n);
    await expect(readMultiplier({ readContract: async () => 0n }, NVDA)).rejects.toThrow(/multiplier/);
  });
});

describe("corporate actions", () => {
  const UUID = "3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c";
  it("takes the action id from the URI's UUID, not the event's own id", async () => {
    const client: CorporateActionClient = {
      getLogs: async () => [
        {
          blockNumber: 10n,
          transactionHash: "0xaa",
          args: {
            caller: TSLA,
            id: "17",
            description: "2-for-1 split",
            uri: `https://api.example/corporate-actions/${UUID}`,
          },
        },
        {
          blockNumber: 11n,
          transactionHash: "0xbb",
          args: { caller: TSLA, id: "18", description: "no link", uri: "" },
        },
      ],
    };
    const out = await corporateActions(client, NVDA, 5n);
    expect(out).toEqual([
      { asset: NVDA, actionId: UUID, eventId: "17", description: "2-for-1 split", blockNumber: 10n, txHash: "0xaa" },
    ]);
  });

  it("maps ANNOUNCED and APPLIED and refuses anything else", async () => {
    const f = fakeFetch({
      [`${BASE}/corporate-actions/${UUID}`]: { id: UUID, status: "ANNOUNCED", type: "SPLIT" },
      [`${BASE}/corporate-actions/b`]: { id: "b", status: "APPLIED" },
      [`${BASE}/corporate-actions/c`]: { id: "c", status: "WEIRD" },
    });
    expect(await fetchCorporateAction(f, UUID, { baseUrl: BASE })).toMatchObject({ id: UUID, status: "ANNOUNCED" });
    expect(await fetchCorporateAction(f, "b", { baseUrl: BASE })).toMatchObject({ status: "APPLIED" });
    await expect(fetchCorporateAction(f, "c", { baseUrl: BASE })).rejects.toThrow(/status/);
    await expect(fetchCorporateAction(f, "../x", { baseUrl: BASE })).rejects.toThrow(/id/);
  });

  it("accepts the live API's prefixed status values and still refuses unknown ones", async () => {
    // The live API (28 Nov 2026, SNDKc split 4d449eba-…) answers "CORPORATE_ACTION_STATUS_APPLIED".
    const f = fakeFetch({
      [`${BASE}/corporate-actions/${UUID}`]: {
        id: UUID,
        symbol: "SNDKc",
        status: "CORPORATE_ACTION_STATUS_APPLIED",
        multiplier_before: 1,
        multiplier_after: 8,
      },
      [`${BASE}/corporate-actions/a`]: { id: "a", status: "CORPORATE_ACTION_STATUS_ANNOUNCED" },
      [`${BASE}/corporate-actions/u`]: { id: "u", status: "CORPORATE_ACTION_STATUS_UNSPECIFIED" },
      [`${BASE}/corporate-actions/x`]: { id: "x", status: "CORPORATE_ACTION_STATUS_" },
      [`${BASE}/corporate-actions/l`]: { id: "l", status: "applied" },
      [`${BASE}/corporate-actions/n`]: { id: "n" },
    });
    expect(await fetchCorporateAction(f, UUID, { baseUrl: BASE })).toMatchObject({ id: UUID, status: "APPLIED" });
    expect(await fetchCorporateAction(f, "a", { baseUrl: BASE })).toMatchObject({ status: "ANNOUNCED" });
    for (const id of ["u", "x", "l", "n"])
      await expect(fetchCorporateAction(f, id, { baseUrl: BASE })).rejects.toThrow(/status/);
  });
});
