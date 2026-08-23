/**
 * FAL usage poller.
 *
 * Polls https://api.fal.ai/v1/models/usage on a fixed interval and inserts
 * one row per (bucket, endpoint_id) into the shared `model_calls` table so
 * fal spend appears in the same overview/spend/series aggregations as
 * OpenClaw-scanned providers.
 *
 * Row mapping:
 *   provider     = "fal"
 *   model        = <endpoint_id> e.g. "fal-ai/nano-banana-pro"
 *   agent        = "fal" (fixed — fal usage isn't attributable to an OC agent)
 *   session_id   = "fal-usage:<bucket-iso>"
 *   ts_ms        = bucket start (ms)
 *   input_tokens = 0
 *   output_tokens= Math.round(quantity) when unit is a token count, else 0
 *   cost_total_usd = cost from fal
 *   cost_source  = "fal-usage-api"
 *
 * De-dup: the existing UNIQUE(session_id, ts_ms, model, input_tokens,
 * output_tokens) constraint handles idempotent re-polls of the same bucket.
 * For the same bucket + endpoint, the tuple stays constant so
 * INSERT OR IGNORE is a no-op after the first insert.
 *
 * Requires an Admin-scope FAL key (FAL_ADMIN_KEY env). When unset the
 * poller is a no-op; the rest of the dashboard keeps working.
 */

import type Database from 'better-sqlite3';
import { insertModelCalls, type ModelCall } from '../db';

const FAL_API_BASE = 'https://api.fal.ai/v1';

export interface FalPollerOptions {
  adminKey: string;
  /** ISO date (YYYY-MM-DD) to backfill from on first run. */
  backfillStart: string;
  /** Rolling window on each subsequent poll — always re-poll last N days
   *  so late-arriving usage records land. */
  rollingDays?: number;
}

export interface FalPollSummary {
  ok: boolean;
  bucketsSeen: number;
  callsInserted: number;
  costUsdTotal: number;
  errors: number;
  durationMs: number;
  windowStart: string;
  windowEnd: string;
}

interface UsageRow {
  endpoint_id: string;
  unit: string;
  quantity: number;
  unit_price: number;
  cost: number;
  currency: string;
}

interface UsageBucket {
  bucket: string; // ISO-8601 with timezone offset
  results: UsageRow[];
}

interface UsageResponse {
  next_cursor: string | null;
  has_more: boolean;
  time_series: UsageBucket[];
}

/** Fetch all pages of /models/usage for a window. Returns flat bucket list. */
async function fetchUsageWindow(
  adminKey: string,
  startIso: string,
  endIso: string,
): Promise<UsageBucket[]> {
  const buckets: UsageBucket[] = [];
  let cursor: string | null = null;
  let safetyCounter = 0;
  do {
    const params = new URLSearchParams({
      start: startIso,
      end: endIso,
      timeframe: 'day',
      limit: '500',
      bound_to_timeframe: 'true',
    });
    if (cursor) params.set('cursor', cursor);
    const url = `${FAL_API_BASE}/models/usage?${params.toString()}`;
    const res = await fetch(url, {
      headers: { Authorization: `Key ${adminKey}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`fal /models/usage ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as UsageResponse;
    if (Array.isArray(json.time_series)) buckets.push(...json.time_series);
    cursor = json.has_more ? json.next_cursor : null;
    safetyCounter++;
    if (safetyCounter > 50) throw new Error('fal usage pagination runaway (>50 pages)');
  } while (cursor);
  return buckets;
}

/** Parse an ISO-8601 bucket like "2026-07-10T00:00:00+00:00" to epoch ms. */
function parseBucketMs(bucketIso: string): number {
  const ms = Date.parse(bucketIso);
  if (!Number.isFinite(ms)) throw new Error(`fal poller: bad bucket "${bucketIso}"`);
  return ms;
}

/** Convert one FAL usage row into a synthetic `model_calls` row. */
function bucketToCalls(bucket: UsageBucket): ModelCall[] {
  const tsMs = parseBucketMs(bucket.bucket);
  return bucket.results.map((r) => {
    // For token-priced endpoints (unit === "1m tokens") we can approximate
    // an output_tokens count so token-based dashboards look sane. quantity
    // there is in *millions* of tokens; multiply out. For "compute seconds"
    // / "images" / "seconds" leave tokens at 0.
    const isTokens = /tokens/i.test(r.unit);
    const outputTokens = isTokens ? Math.round(r.quantity * 1_000_000) : 0;
    return {
      agent: 'fal',
      session_id: `fal-usage:${bucket.bucket}`,
      provider: 'fal',
      model: r.endpoint_id,
      api: 'fal',
      chat_id: null,
      channel: null,
      ts_ms: tsMs,
      input_tokens: 0,
      output_tokens: outputTokens,
      cache_read: 0,
      cache_write: 0,
      cost_input_usd: 0,
      cost_output_usd: r.cost,
      cost_cache_read_usd: 0,
      cost_cache_write_usd: 0,
      cost_total_usd: r.cost,
      cost_source: 'fal-usage-api',
      stop_reason: null,
    };
  });
}

/**
 * Run one poll cycle. Idempotent — safe to call every few minutes.
 * On first call, uses `backfillStart` as the window start.
 * On subsequent calls, re-polls the trailing `rollingDays` (default 3)
 * so late-arriving records get picked up without ballooning the request.
 */
export async function pollFalUsage(
  db: Database.Database,
  opts: FalPollerOptions,
  isFirstRun: boolean,
): Promise<FalPollSummary> {
  const started = Date.now();
  const summary: FalPollSummary = {
    ok: false,
    bucketsSeen: 0,
    callsInserted: 0,
    costUsdTotal: 0,
    errors: 0,
    durationMs: 0,
    windowStart: '',
    windowEnd: '',
  };
  try {
    const now = new Date();
    const endIso = new Date(now.getTime() + 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10); // tomorrow, exclusive
    const startIso = isFirstRun
      ? opts.backfillStart
      : new Date(now.getTime() - (opts.rollingDays ?? 3) * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10);
    summary.windowStart = startIso;
    summary.windowEnd = endIso;

    const buckets = await fetchUsageWindow(opts.adminKey, startIso, endIso);
    summary.bucketsSeen = buckets.length;

    const calls: ModelCall[] = [];
    for (const b of buckets) {
      if (!b.results || b.results.length === 0) continue;
      calls.push(...bucketToCalls(b));
    }
    summary.costUsdTotal = calls.reduce((s, c) => s + (c.cost_total_usd || 0), 0);
    summary.callsInserted = insertModelCalls(db, calls);
    summary.ok = true;
  } catch (err) {
    summary.errors++;
    console.error('[fal-poller]', (err as Error).message);
  }
  summary.durationMs = Date.now() - started;
  return summary;
}

/** Start the poller: one immediate backfill, then interval-based re-polls. */
export function startFalPoller(
  db: Database.Database,
  opts: FalPollerOptions & { intervalMs: number },
): { stop: () => void; getLastSummary: () => FalPollSummary | null } {
  let lastSummary: FalPollSummary | null = null;
  let stopped = false;

  const tick = async (isFirst: boolean) => {
    if (stopped) return;
    const s = await pollFalUsage(db, opts, isFirst);
    lastSummary = s;
    if (s.ok && (s.callsInserted > 0 || isFirst)) {
      console.log(
        `[fal-poller] window=${s.windowStart}..${s.windowEnd} ` +
          `buckets=${s.bucketsSeen} +${s.callsInserted} calls ` +
          `spend=$${s.costUsdTotal.toFixed(2)} in ${s.durationMs}ms`,
      );
    } else if (!s.ok) {
      console.log(`[fal-poller] failed after ${s.durationMs}ms (errors=${s.errors})`);
    }
  };

  // Kick off immediately, then repeat.
  tick(true).catch((e) => console.error('[fal-poller] initial tick threw', e));
  const timer = setInterval(() => {
    tick(false).catch((e) => console.error('[fal-poller] tick threw', e));
  }, opts.intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    getLastSummary: () => lastSummary,
  };
}
