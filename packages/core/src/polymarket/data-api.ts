// packages/core/src/polymarket/data-api.ts
// Polymarket Data API v2 reads. Every v1 route on data-api.polymarket.com
// (/positions, /activity, /trades, /value, ...) answers 410 "Data API v1 has been
// retired" since 2026-11-04, and the pinned @polymarket/client 0.6.0 still calls
// them, so wallet reads go to /v2 directly. Verified 2026-11-04 against
// https://data-api.polymarket.com/v2/openapi.json and live reads.
//
// v2 contract used here:
//  - Envelope `{ data: [...], pagination: { has_more, next_cursor, ... } }`; response
//    fields are snake_case only.
//  - Cursor paging: the first page sends `limit` (max 1000); each later page re-sends
//    the same anchor and filters plus `cursor=<next_cursor>`, until `next_cursor` is
//    null. `offset` and `market` are 400s.
//  - v1 `sizeThreshold=X` is `filter_type=TOKENS&filter_amount=X` (the default floor is
//    0.1 shares; 0 keeps dust).
//
// Failure contract, the same as the SDK reads this replaces: a 429 is a RateLimitError
// that carries Retry-After seconds, any other non-2xx is a RequestRejectedError with
// the status and the venue's `error` text, a transport failure is a TransportError,
// and a body that does not match the envelope or a row schema is an
// UnexpectedResponseError. A failed page fails the whole read: never a partial or an
// empty result.

import { RateLimitError, RequestRejectedError, TransportError, UnexpectedResponseError } from "@polymarket/client";
import { z } from "zod";
import { boundFetch } from "../http.js";

/** The SDK's own request deadline (ky's default), kept for the direct reads. */
const DATA_API_TIMEOUT_MS = 10_000;
/** v2 page maximum. */
const DATA_API_PAGE_LIMIT = 1000;
/** A wallet book longer than this is refused rather than read partially. */
const DATA_API_MAX_PAGES = 100;

// Field tolerance mirrors the pinned SDK's v1 PositionSchema: the condition id is
// required and must be a 31- or 32-byte hex string; other fields may be absent or
// null, but a present field of the wrong type fails the page.
const ConditionIdSchema = z.string().regex(/^0x(?:[0-9a-fA-F]{62}|[0-9a-fA-F]{64})$/, "expected a 31-byte or 32-byte hex condition id");
const NumericSchema = z.union([z.number(), z.string().trim().min(1)]).transform((value, ctx) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    ctx.addIssue({ code: "custom", message: "expected a finite number" });
    return z.NEVER;
  }
  return parsed;
});

const PositionRowSchema = z.object({
  token_id: z.string().nullish(),
  condition_id: ConditionIdSchema,
  /** The CURRENT holding in shares (v1 `size`); `total_size` is lifetime bought shares. */
  current_size: NumericSchema.nullish(),
  avg_price: NumericSchema.nullish(),
  /** Live mark per share (v1 `curPrice`). */
  current_price: NumericSchema.nullish(),
  redeemable: z.boolean().nullish(),
  outcome: z.string().nullish(),
  opposite_outcome: z.string().nullish(),
  opposite_token_id: z.string().nullish(),
  title: z.string().nullish(),
});
export type PolymarketPositionRow = z.output<typeof PositionRowSchema>;

const PageSchema = z.object({
  data: z.array(z.unknown()),
  pagination: z.object({
    has_more: z.boolean(),
    next_cursor: z.string().min(1).nullish(),
  }),
});

export interface PolymarketDataApiOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function dataApiUrl(base: string, path: string, params: Record<string, string>): URL {
  // Keep any path prefix on the configured base; only the route is appended.
  const url = new URL(`${base.replace(/\/+$/, "")}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

/** Whole seconds from a Retry-After header, as the SDK reads it. */
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** The SDK's rejection message: the venue's `error` text plus the request URL. */
async function rejectionDetail(response: Response, url: string): Promise<{ message: string; code?: string }> {
  const type = response.headers.get("content-type")?.toLowerCase();
  if (type?.includes("application/json")) {
    const body = await response.clone().json().catch(() => ({})) as { error?: unknown; code?: unknown };
    if (body.error) {
      return { message: `${String(body.error)} (${url})`, ...(typeof body.code === "string" && body.code !== "" ? { code: body.code } : {}) };
    }
  }
  if (type?.includes("text/plain")) {
    const text = await response.clone().text().then((value) => value.trim(), () => "");
    if (text) return { message: `${text} (${url})` };
  }
  if (response.headers.get("server")?.toLowerCase().includes("cloudflare")) {
    return { message: `Request to ${url} was blocked by Cloudflare with status ${response.status}` };
  }
  return { message: `Request to ${url} failed with status ${response.status}` };
}

async function getPage(fetchImpl: typeof fetch, url: URL, timeoutMs: number): Promise<z.output<typeof PageSchema>> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw TransportError.fromError(error);
  }
  const shownUrl = response.url || url.href;
  if (!response.ok) {
    const retryAfter = retryAfterSeconds(response);
    if (response.status === 429) {
      throw new RateLimitError(`Request to ${shownUrl} was rate limited`, retryAfter === undefined ? {} : { retryAfter });
    }
    const { message, code } = await rejectionDetail(response, shownUrl);
    throw new RequestRejectedError(message, {
      status: response.status,
      ...(code === undefined ? {} : { code }),
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new UnexpectedResponseError(`Polymarket Data API ${url.pathname} returned a body that is not JSON`, { cause: error });
  }
  const page = PageSchema.safeParse(body);
  if (!page.success) {
    throw new UnexpectedResponseError(`Polymarket Data API ${url.pathname} returned an unexpected envelope: ${z.prettifyError(page.error)}`, { cause: page.error });
  }
  const next = page.data.pagination.next_cursor ?? null;
  if (page.data.pagination.has_more !== (next !== null)) {
    throw new UnexpectedResponseError(`Polymarket Data API ${url.pathname} pagination disagrees: has_more=${page.data.pagination.has_more} with next_cursor=${next === null ? "null" : "set"}`);
  }
  return page.data;
}

/**
 * Every row of a cursor-paged v2 list route. `params` are the anchor and filters,
 * re-sent on every page; the first page adds `limit`, later pages add `cursor`.
 */
async function listAll<T>(
  base: string,
  path: string,
  params: Record<string, string>,
  rowSchema: z.ZodType<T>,
  options: PolymarketDataApiOptions,
): Promise<T[]> {
  const fetchImpl = boundFetch(options.fetchImpl);
  const timeoutMs = options.timeoutMs ?? DATA_API_TIMEOUT_MS;
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let pageIndex = 0; pageIndex < DATA_API_MAX_PAGES; pageIndex++) {
    const url = dataApiUrl(base, path, cursor === null ? { ...params, limit: String(DATA_API_PAGE_LIMIT) } : { ...params, cursor });
    const page = await getPage(fetchImpl, url, timeoutMs);
    for (const raw of page.data) {
      const row = rowSchema.safeParse(raw);
      if (!row.success) {
        throw new UnexpectedResponseError(`Polymarket Data API ${path} row ${rows.length} is invalid: ${z.prettifyError(row.error)}`, { cause: row.error });
      }
      rows.push(row.data);
    }
    const next = page.pagination.next_cursor ?? null;
    if (next === null) return rows;
    if (seen.has(next)) throw new UnexpectedResponseError(`Polymarket Data API ${path} repeated a pagination cursor`);
    seen.add(next);
    cursor = next;
  }
  throw new UnexpectedResponseError(`Polymarket Data API ${path} exceeded ${DATA_API_MAX_PAGES} pages`);
}

/**
 * A wallet's current holdings: `GET /v2/positions?user=&status=OPEN`, the v1
 * `/positions?sizeThreshold=0` equivalent. OPEN is the superset: it also returns
 * resolved-but-unredeemed rows, winners and losers (`redeemable: true`). The dust
 * floor is off (`filter_amount=0`), and archived markets are included because their
 * tokens are still held and can still be redeemable.
 */
export function fetchPolymarketPositions(
  base: string,
  user: string,
  options: PolymarketDataApiOptions = {},
): Promise<PolymarketPositionRow[]> {
  if (!user.trim()) return Promise.reject(new Error("Polymarket positions read requires a wallet address"));
  return listAll(base, "/v2/positions", {
    user,
    status: "OPEN",
    filter_type: "TOKENS",
    filter_amount: "0",
    include_archived: "true",
  }, PositionRowSchema, options);
}
