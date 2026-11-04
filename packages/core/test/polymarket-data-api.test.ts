// packages/core/test/polymarket-data-api.test.ts
// Polymarket Data API v2 positions: the /v2 route and filters, cursor paging, the
// {data, pagination} envelope, the v1→v2 field mapping into Position, and the
// fail-closed contract (an outage or a wrong-shape page is never "no positions").

import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitError, RequestRejectedError, TransportError, UnexpectedResponseError } from "@polymarket/client";
import { fetchPolymarketPositions } from "../src/polymarket/data-api.js";
import { PolymarketAdapter } from "../src/venues/polymarket.js";
import { VenueUrlsSchema } from "../src/config.js";
import { isRateLimitError, isTransientVenueError } from "../src/venues/transient.js";
import type { VenueAccount } from "../src/types.js";

const BASE = "https://data-api.polymarket.com";
const WALLET = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const CONDITION = `0x${"c1".repeat(32)}`;
const YES = "71321045190000000000000000000000000000000000000000000000000000001";
const NO = "71321045190000000000000000000000000000000000000000000000000000002";

/** A v2 position row as the live API serves it (2026-11-04). */
function v2Row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    proxy_wallet: WALLET, token_id: YES, condition_id: CONDITION,
    current_size: 12.5, avg_price: 0.4, entry_cost_usdc: 5, entry_fees_usdc: 0.01, total_cost_usdc: 5.01,
    current_price: 0.55, current_value: 6.875, total_size: 40, realized_pnl: 3, unrealized_pnl: 1.875, total_pnl: 4.875,
    percent_pnl: 37.5, percent_realized_pnl: 37.5, status: "OPEN", redeemable: false, mergeable: false,
    negative_risk: false, archived: false, title: "Will it happen?", slug: "will-it-happen", icon: "", event_id: "1",
    event_slug: "event", outcome: "Yes", outcome_index: 0, opposite_outcome: "No", opposite_token_id: NO,
    end_date: "2026-12-31", last_event_at: 1793818530, first_entry_at: 1793781553, name: "", profile_image: "", verified: false,
    ...overrides,
  };
}

function page(data: unknown[], nextCursor: string | null = null): Response {
  return json({ data, pagination: { limit: 1000, offset: 0, has_more: nextCursor !== null, next_cursor: nextCursor } });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function recorder(...responses: Array<Response | Error>) {
  const urls: URL[] = [];
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    urls.push(new URL(input instanceof Request ? input.url : String(input)));
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

const query = (url: URL) => Object.fromEntries(url.searchParams.entries());

describe("Data API v2 positions read", () => {
  it("reads /v2/positions with the v1 sizeThreshold=0 filters and no offset", async () => {
    const { urls, fetchImpl } = recorder(page([v2Row()]));
    const rows = await fetchPolymarketPositions(BASE, WALLET, { fetchImpl });
    expect(rows).toEqual([expect.objectContaining({ token_id: YES, condition_id: CONDITION, current_size: 12.5, current_price: 0.55 })]);
    expect(urls).toHaveLength(1);
    expect(urls[0]!.origin + urls[0]!.pathname).toBe(`${BASE}/v2/positions`);
    expect(query(urls[0]!)).toEqual({
      user: WALLET, status: "OPEN", filter_type: "TOKENS", filter_amount: "0", include_archived: "true", limit: "1000",
    });
    expect(urls[0]!.searchParams.has("offset")).toBe(false);
    expect(urls[0]!.searchParams.has("sizeThreshold")).toBe(false);
  });

  it("keeps a path prefix on the configured base", async () => {
    const { urls, fetchImpl } = recorder(page([]));
    await fetchPolymarketPositions("https://proxy.example/polymarket-data/", WALLET, { fetchImpl });
    expect(urls[0]!.pathname).toBe("/polymarket-data/v2/positions");
  });

  it("follows next_cursor until null, re-sending the anchor and filters on every page", async () => {
    const { urls, fetchImpl } = recorder(
      page([v2Row({ token_id: "1" })], "cursor-a"),
      page([v2Row({ token_id: "2" })], "cursor-b"),
      page([v2Row({ token_id: "3" })]),
    );
    const rows = await fetchPolymarketPositions(BASE, WALLET, { fetchImpl });
    expect(rows.map((row) => row.token_id)).toEqual(["1", "2", "3"]);
    expect(urls.map((url) => url.searchParams.get("cursor"))).toEqual([null, "cursor-a", "cursor-b"]);
    for (const url of urls) {
      expect(url.searchParams.get("user")).toBe(WALLET);
      expect(url.searchParams.get("status")).toBe("OPEN");
      expect(url.searchParams.get("filter_type")).toBe("TOKENS");
      expect(url.searchParams.get("filter_amount")).toBe("0");
      expect(url.searchParams.get("include_archived")).toBe("true");
      expect(url.searchParams.has("offset")).toBe(false);
    }
  });

  it("fails the whole read when a later page fails, never returning the pages before it", async () => {
    const { fetchImpl } = recorder(page([v2Row()], "cursor-a"), json({ error: "upstream unavailable", code: "unavailable" }, 503, { "retry-after": "3" }));
    const read = fetchPolymarketPositions(BASE, WALLET, { fetchImpl });
    await expect(read).rejects.toBeInstanceOf(RequestRejectedError);
    await expect(read).rejects.toMatchObject({ status: 503, code: "unavailable", retryAfter: 3 });
    await expect(read.catch((error: unknown) => isTransientVenueError(error))).resolves.toBe(true);
  });

  it("surfaces a retired route (410) as a definitive rejection with the venue's text and URL", async () => {
    const { fetchImpl } = recorder(json({ error: "Data API v1 has been retired", migration: `${BASE}/v2/` }, 410));
    const error = await fetchPolymarketPositions(BASE, WALLET, { fetchImpl }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RequestRejectedError);
    expect(error).toMatchObject({ status: 410 });
    expect((error as Error).message).toMatch(/^Data API v1 has been retired \(https:\/\/data-api\.polymarket\.com\/v2\/positions\?user=/);
    expect(isTransientVenueError(error)).toBe(false);
  });

  it("maps a 429 to the SDK's RateLimitError with the Retry-After seconds", async () => {
    const { fetchImpl } = recorder(json({ error: "slow down", code: "rate_limited", retryable: true, trace_id: "t" }, 429, { "retry-after": "2" }));
    const error = await fetchPolymarketPositions(BASE, WALLET, { fetchImpl }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ name: "RateLimitError", retryAfter: 2 });
    expect((error as Error).message).toMatch(/^Request to https:\/\/data-api\.polymarket\.com\/v2\/positions\?.* was rate limited$/);
    expect(isRateLimitError(error)).toBe(true);
  });

  it("maps a transport failure to a transient TransportError", async () => {
    const { fetchImpl } = recorder(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }));
    const error = await fetchPolymarketPositions(BASE, WALLET, { fetchImpl }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransportError);
    expect(isTransientVenueError(error)).toBe(true);
  });

  it.each([
    ["a v1 bare array", [v2Row()]],
    ["a missing pagination block", { data: [v2Row()] }],
    ["a non-array data field", { data: {}, pagination: { has_more: false, next_cursor: null } }],
    ["has_more without a cursor", { data: [v2Row()], pagination: { has_more: true, next_cursor: null } }],
    ["a cursor without has_more", { data: [v2Row()], pagination: { has_more: false, next_cursor: "more" } }],
    ["a row without a condition id", { data: [v2Row({ condition_id: undefined })], pagination: { has_more: false, next_cursor: null } }],
    ["a row with a malformed condition id", { data: [v2Row({ condition_id: "condition" })], pagination: { has_more: false, next_cursor: null } }],
    ["a row with a non-numeric size", { data: [v2Row({ current_size: "lots" })], pagination: { has_more: false, next_cursor: null } }],
    ["a row with a non-boolean redeemable", { data: [v2Row({ redeemable: "yes" })], pagination: { has_more: false, next_cursor: null } }],
    ["a non-object row", { data: ["row"], pagination: { has_more: false, next_cursor: null } }],
  ])("refuses %s instead of reading an empty book", async (_label, body) => {
    const { fetchImpl } = recorder(json(body));
    await expect(fetchPolymarketPositions(BASE, WALLET, { fetchImpl })).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it("refuses a body that is not JSON", async () => {
    const { fetchImpl } = recorder(new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(fetchPolymarketPositions(BASE, WALLET, { fetchImpl })).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it("refuses a repeated cursor instead of looping", async () => {
    const { fetchImpl } = recorder(page([v2Row()], "same"), page([v2Row()], "same"));
    await expect(fetchPolymarketPositions(BASE, WALLET, { fetchImpl })).rejects.toThrow(/repeated a pagination cursor/);
  });

  it("accepts the v1-style nullable fields and numeric strings the SDK schema allowed", async () => {
    const { fetchImpl } = recorder(page([{ condition_id: CONDITION, token_id: YES, current_size: "3.5", avg_price: null, current_price: undefined }]));
    await expect(fetchPolymarketPositions(BASE, WALLET, { fetchImpl })).resolves.toEqual([
      expect.objectContaining({ token_id: YES, current_size: 3.5, avg_price: null }),
    ]);
  });
});

describe("Polymarket adapter positions from Data API v2", () => {
  const account: VenueAccount = { venue: "polymarket", signerAddress: "0x1111111111111111111111111111111111111111", funder: WALLET, signatureType: 3 };

  function adapterWith(fetchImpl: typeof fetch) {
    vi.stubGlobal("fetch", fetchImpl);
    const adapter = new PolymarketAdapter({ urls: VenueUrlsSchema.parse({}) });
    (adapter as unknown as { secure: () => Promise<unknown> }).secure = async () => ({ account: { wallet: WALLET } });
    return adapter;
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it("maps current_size (not total_size), avg_price, current_price, redeemable and title into Position", async () => {
    const { urls, fetchImpl } = recorder(page([
      v2Row(),
      v2Row({ token_id: NO, outcome: "No", opposite_outcome: "Yes", opposite_token_id: YES, current_size: 4, total_size: 9, avg_price: 0.3, current_price: 0, redeemable: true, status: "REDEEMABLE" }),
    ]));
    const positions = await adapterWith(fetchImpl).positions(account);
    expect(urls[0]!.searchParams.get("user")).toBe(WALLET);
    expect(positions).toEqual([
      expect.objectContaining({ marketRef: YES, tokenId: YES, conditionId: CONDITION, outcome: "YES", side: "YES", size: 12.5, avgPrice: 0.4,
        currentPrice: 0.55, redeemable: false, label: "Will it happen?" }),
      expect.objectContaining({ marketRef: YES, tokenId: NO, conditionId: CONDITION, outcome: "NO", side: "NO", size: 4, avgPrice: 0.3,
        currentPrice: 0, redeemable: true }),
    ]);
    expect(positions[0]!.unrealizedPnl).toBeCloseTo((0.55 - 0.4) * 12.5);
    expect(positions[1]!.unrealizedPnl).toBeCloseTo(-1.2);
  });

  it("skips rows with no held balance and no token, as the v1 read did", async () => {
    const { fetchImpl } = recorder(page([v2Row({ current_size: 0 }), v2Row({ token_id: null }), v2Row({ token_id: "3", outcome: "Yes", current_size: 1 })]));
    const positions = await adapterWith(fetchImpl).positions(account);
    expect(positions.map((position) => position.tokenId)).toEqual(["3"]);
  });

  it("propagates an outage instead of reporting an empty book", async () => {
    const { fetchImpl } = recorder(json({ error: "Data API v1 has been retired" }, 410));
    await expect(adapterWith(fetchImpl).positions(account)).rejects.toMatchObject({ name: "RequestRejectedError", status: 410 });
  });
});
