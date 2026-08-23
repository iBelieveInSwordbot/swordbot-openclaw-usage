import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from './config';
import { openDb } from './db';
import { scanAll, watchTrajectories } from './scanner/trajectory-scanner';
import {
  subscriptionCostForWindow,
  subscriptionSpendByGroup,
  subscriptionSeriesPoints,
} from './subscriptions';
import { startFalPoller } from './providers/fal-poller';

async function main() {
  const cfg = loadConfig();
  const db = openDb(cfg.dataDir);
  const app = Fastify({ logger: false });

  // Kick off an initial scan; log summary.
  console.log(`[scan] initial scan starting from ${cfg.openclawRoot}...`);
  const initial = await scanAll(db, cfg.openclawRoot);
  console.log(`[scan] initial: ${initial.filesScanned} files, ${initial.callsInserted} new calls, ${initial.errors} errors, ${initial.durationMs}ms`);

  // Interval + watcher based rescans.
  let lastScanSummary = initial;
  setInterval(async () => {
    try {
      lastScanSummary = await scanAll(db, cfg.openclawRoot);
      if (lastScanSummary.callsInserted > 0) {
        console.log(`[scan] +${lastScanSummary.callsInserted} calls (${lastScanSummary.durationMs}ms)`);
      }
    } catch (e) { /* swallow */ }
  }, cfg.scanIntervalMs);
  watchTrajectories(db, cfg.openclawRoot, (r) => { lastScanSummary = r; });

  // ==============================================================
  // FAL poller (external provider — not from trajectory logs)
  // ==============================================================
  let falPoller: ReturnType<typeof startFalPoller> | null = null;
  if (cfg.falAdminKey) {
    console.log(`[fal-poller] starting: backfill from ${cfg.falBackfillStart}, interval ${cfg.falPollIntervalMs}ms`);
    falPoller = startFalPoller(db, {
      adminKey: cfg.falAdminKey,
      backfillStart: cfg.falBackfillStart,
      intervalMs: cfg.falPollIntervalMs,
      rollingDays: 3,
    });
  } else {
    console.log('[fal-poller] FAL_ADMIN_KEY not set — skipping fal usage ingestion');
  }

  // ==============================================================
  // API
  // ==============================================================

  // Resolve OpenClaw install date once at startup. Falls back to first
  // seen model call if the directory birthtime isn't available.
  const installDateMs = (() => {
    try {
      const st = fs.statSync(cfg.openclawRoot);
      // birthtime is the real creation time on macOS/APFS; mtime is a
      // safer fallback on filesystems that don't preserve birthtime.
      const t = (st as any).birthtimeMs || st.birthtime.getTime() || st.mtime.getTime();
      if (t && Number.isFinite(t)) return t;
    } catch { /* ignore */ }
    const first = db.prepare(`SELECT MIN(ts_ms) AS t FROM model_calls`).get() as any;
    return first?.t || Date.now();
  })();
  console.log(`[install] openclaw install date resolved to ${new Date(installDateMs).toISOString()}`);

  app.get('/api/health', async () => ({
    ok: true,
    port: cfg.port,
    openclawRoot: cfg.openclawRoot,
    installDateMs,
    installDateIso: new Date(installDateMs).toISOString(),
    lastScan: lastScanSummary,
    fal: falPoller
      ? { enabled: true, lastPoll: falPoller.getLastSummary() }
      : { enabled: false },
    now: new Date().toISOString(),
  }));

  /** Aggregate spend for a time window, grouped by whatever dimension you ask. */
  app.get('/api/spend', async (req) => {
    const q = req.query as { window?: string; from?: string; to?: string; groupBy?: string };
    const { sinceMs, endMs, window } = resolveTimeRange(q, '30d');
    const groupBy = (q.groupBy ?? 'model') as string;
    const groupCol = ({
      agent: 'agent',
      provider: 'provider',
      model: 'model',
      channel: `COALESCE(channel, chat_id, '(direct)')`,
      chat: `COALESCE(channel, chat_id, '(direct)')`,
      day: `date(ts_ms / 1000, 'unixepoch', 'localtime')`,
      hour: `strftime('%Y-%m-%d %H:00', ts_ms / 1000, 'unixepoch', 'localtime')`,
    } as Record<string, string>)[groupBy] ?? 'model';

    const rows = db.prepare(`
      SELECT
        ${groupCol} AS key,
        COUNT(*) AS calls,
        SUM(input_tokens)  AS input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(cache_read)    AS cache_read,
        SUM(cache_write)   AS cache_write,
        SUM(cost_total_usd) AS cost_usd
      FROM model_calls
      WHERE ts_ms >= ? AND ts_ms <= ?
      GROUP BY key
      ORDER BY cost_usd DESC, calls DESC
    `).all(sinceMs, endMs) as any[];

    // Fold in subscription (fixed monthly) cost, attributed to the same
    // grouping key it belongs to (e.g. Minimax $20/mo lands on
    // model=minimax-m2.5:cloud or provider=ollama). Amortized per hour.
    const subRows = subscriptionSpendByGroup(sinceMs, endMs, groupBy as any);
    for (const s of subRows) {
      const existing = rows.find((r: any) => r.key === s.key);
      if (existing) {
        existing.cost_usd = (existing.cost_usd || 0) + s.cost_usd;
      } else {
        rows.push({ key: s.key, calls: 0, input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0, cost_usd: s.cost_usd });
      }
    }
    // Re-sort after subscription injection.
    rows.sort((a: any, b: any) => (b.cost_usd || 0) - (a.cost_usd || 0) || (b.calls || 0) - (a.calls || 0));

    return {
      window,
      sinceMs,
      endMs,
      groupBy,
      rows,
      totalCostUsd: rows.reduce((s, r) => s + (r.cost_usd || 0), 0),
      totalCalls:   rows.reduce((s, r) => s + (r.calls   || 0), 0),
    };
  });

  /** Time-series of spend, bucketed by hour, optionally filtered. */
  app.get('/api/series', async (req) => {
    const q = req.query as { window?: string; from?: string; to?: string; bucket?: string; agent?: string; model?: string; provider?: string; groupBy?: string };
    const { sinceMs, endMs, window } = resolveTimeRange(q, '7d');
    const bucketExpr = q.bucket === 'day'
      ? `strftime('%Y-%m-%d 00:00', ts_ms / 1000, 'unixepoch', 'localtime')`
      : `strftime('%Y-%m-%d %H:00', ts_ms / 1000, 'unixepoch', 'localtime')`;

    const filters: string[] = ['ts_ms >= ?', 'ts_ms <= ?'];
    const params: any[] = [sinceMs, endMs];
    if (q.agent)    { filters.push('agent = ?'); params.push(q.agent); }
    if (q.provider) { filters.push('provider = ?'); params.push(q.provider); }
    if (q.model)    { filters.push('model = ?'); params.push(q.model); }

    // Group by bucket and optionally an additional dimension for stacked series.
    const groupBy = q.groupBy;
    let seriesCol = "'total'";
    if (groupBy === 'provider') seriesCol = 'provider';
    else if (groupBy === 'model') seriesCol = 'model';
    else if (groupBy === 'agent') seriesCol = 'agent';

    const rows = db.prepare(`
      SELECT
        ${bucketExpr} AS bucket,
        ${seriesCol} AS series,
        SUM(cost_total_usd) AS cost_usd,
        SUM(input_tokens + output_tokens) AS tokens,
        COUNT(*) AS calls
      FROM model_calls
      WHERE ${filters.join(' AND ')}
      GROUP BY bucket, series
      ORDER BY bucket ASC
    `).all(...params) as any[];

    // Merge subscription synthetic points, matching the bucket/series shape.
    const bucketKind = (q.bucket === 'day' ? 'day' : 'hour') as 'day' | 'hour';
    const seriesLabelBy = (groupBy === 'provider' || groupBy === 'model' || groupBy === 'agent')
      ? groupBy : 'total';
    const subPoints = subscriptionSeriesPoints(sinceMs, endMs, bucketKind, seriesLabelBy as any, {
      provider: q.provider, model: q.model, agent: q.agent,
    });
    for (const p of subPoints) {
      const existing = rows.find((r: any) => r.bucket === p.bucket && r.series === p.series);
      if (existing) {
        existing.cost_usd = (existing.cost_usd || 0) + p.cost_usd;
      } else {
        rows.push(p);
      }
    }
    rows.sort((a: any, b: any) => a.bucket.localeCompare(b.bucket));

    return { window, sinceMs, endMs, bucket: q.bucket ?? 'hour', groupBy: groupBy ?? null, points: rows };
  });

  /** Live tail — most recent model calls.
   *
   * FAL usage is ingested as daily-bucket rows (ts_ms = midnight UTC of the
   * day), so a naive ORDER BY ts_ms DESC LIMIT 30 pushes fal below today's
   * per-request anthropic/openai chatter. To keep fal visible without
   * distorting timestamps, we always include the last few fal rows on top
   * of the standard tail. Callers can suppress via `?includeFal=0`. */
  app.get('/api/recent', async (req) => {
    const q = req.query as { limit?: string; agent?: string; sinceMs?: string; sinceDays?: string; includeFal?: string };
    const limit = Math.min(10000, Math.max(1, parseInt(q.limit ?? '30', 10)));
    const includeFal = q.includeFal !== '0';
    const filters: string[] = [];
    const params: any[] = [];
    if (q.agent) { filters.push('agent = ?'); params.push(q.agent); }
    let sinceMs: number | null = null;
    if (q.sinceMs) sinceMs = parseInt(q.sinceMs, 10);
    else if (q.sinceDays) sinceMs = Date.now() - parseInt(q.sinceDays, 10) * 86400_000;
    if (sinceMs && Number.isFinite(sinceMs)) { filters.push('ts_ms >= ?'); params.push(sinceMs); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const mainRows = db.prepare(`
      SELECT id, agent, provider, model, chat_id, channel, ts_ms,
             input_tokens, output_tokens, cache_read, cache_write,
             cost_total_usd, cost_source, stop_reason, session_id
      FROM model_calls
      ${where}
      ORDER BY ts_ms DESC
      LIMIT ?
    `).all(...params, limit) as any[];

    let rows = mainRows;
    if (includeFal) {
      // Grab the most recent fal rows (last 7 days) so users can see spend
      // per endpoint even when today's LLM chatter dominates the tail.
      // De-dup by id in case they're already in mainRows.
      const falRows = db.prepare(`
        SELECT id, agent, provider, model, chat_id, channel, ts_ms,
               input_tokens, output_tokens, cache_read, cache_write,
               cost_total_usd, cost_source, stop_reason, session_id
        FROM model_calls
        WHERE provider = 'fal' AND ts_ms >= ?
        ORDER BY ts_ms DESC, cost_total_usd DESC
        LIMIT 20
      `).all(Date.now() - 7 * 86400_000) as any[];
      const seen = new Set(mainRows.map((r) => r.id));
      const extras = falRows.filter((r) => !seen.has(r.id));
      if (extras.length > 0) {
        rows = [...mainRows, ...extras].sort((a, b) => b.ts_ms - a.ts_ms);
      }
    }
    return { rows };
  });

  /** Overview: KPIs for a window. */
  app.get('/api/overview', async (req) => {
    const q = req.query as { window?: string; from?: string; to?: string };
    const { sinceMs, endMs, window } = resolveTimeRange(q, '30d');

    const totals = db.prepare(`
      SELECT
        COUNT(*) AS calls,
        SUM(input_tokens + output_tokens) AS tokens,
        SUM(input_tokens) AS input_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(cache_read) AS cache_read,
        SUM(cache_write) AS cache_write,
        SUM(cost_total_usd) AS cost_usd,
        MAX(ts_ms) AS last_call_ts
      FROM model_calls
      WHERE ts_ms >= ? AND ts_ms <= ?
    `).get(sinceMs, endMs) as any;

    const today0 = new Date(); today0.setHours(0, 0, 0, 0);
    const today = db.prepare(`SELECT SUM(cost_total_usd) AS cost_usd, COUNT(*) AS calls FROM model_calls WHERE ts_ms >= ?`).get(today0.getTime()) as any;
    const week0 = new Date(); week0.setDate(week0.getDate() - 7);
    const week = db.prepare(`SELECT SUM(cost_total_usd) AS cost_usd, COUNT(*) AS calls FROM model_calls WHERE ts_ms >= ?`).get(week0.getTime()) as any;
    const month0 = new Date(); month0.setDate(1); month0.setHours(0, 0, 0, 0);
    const month = db.prepare(`SELECT SUM(cost_total_usd) AS cost_usd, COUNT(*) AS calls FROM model_calls WHERE ts_ms >= ?`).get(month0.getTime()) as any;
    const alltime = db.prepare(`SELECT SUM(cost_total_usd) AS cost_usd, COUNT(*) AS calls, MIN(ts_ms) AS first_ts FROM model_calls`).get() as any;

    // Add subscription (fixed monthly) cost to each KPI, prorated to the window.
    const nowMs = Date.now();
    totals.cost_usd = (totals.cost_usd || 0) + subscriptionCostForWindow(sinceMs, endMs);
    today.cost_usd = (today.cost_usd || 0) + subscriptionCostForWindow(today0.getTime(), nowMs);
    week.cost_usd  = (week.cost_usd  || 0) + subscriptionCostForWindow(week0.getTime(),  nowMs);
    month.cost_usd = (month.cost_usd || 0) + subscriptionCostForWindow(month0.getTime(), nowMs);
    alltime.cost_usd = (alltime.cost_usd || 0) + subscriptionCostForWindow(0, nowMs);

    return { window, sinceMs, endMs, totals, today, week, month, alltime };
  });

  /** List of known dimensions for UI filters. */
  app.get('/api/dimensions', async () => {
    const agents    = db.prepare(`SELECT DISTINCT agent    FROM model_calls ORDER BY agent`).all() as any[];
    const providers = db.prepare(`SELECT DISTINCT provider FROM model_calls ORDER BY provider`).all() as any[];
    const models    = db.prepare(`SELECT DISTINCT model    FROM model_calls ORDER BY model`).all() as any[];
    const channels  = db.prepare(`SELECT DISTINCT COALESCE(channel, chat_id) AS channel FROM model_calls WHERE COALESCE(channel, chat_id) IS NOT NULL ORDER BY channel`).all() as any[];
    return {
      agents:    agents.map((r: any) => r.agent),
      providers: providers.map((r: any) => r.provider),
      models:    models.map((r: any) => r.model),
      channels:  channels.map((r: any) => r.channel),
    };
  });

  /** Force a rescan on demand. */
  app.post('/api/rescan', async () => {
    const r = await scanAll(db, cfg.openclawRoot);
    lastScanSummary = r;
    return r;
  });

  // ==============================================================
  // Static frontend
  // ==============================================================
  const publicDir = path.join(__dirname, '..', 'public');
  await app.register(fastifyStatic, { root: publicDir, prefix: '/' });

  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  console.log(`[server] http://localhost:${cfg.port} — dashboard ready`);
}

function parseWindow(s: string): number {
  const m = /^(\d+)([hdwm])$/.exec(s);
  if (!m) return 30 * 24 * 60 * 60 * 1000;
  const n = parseInt(m[1], 10);
  switch (m[2]) {
    case 'h': return n * 60 * 60 * 1000;
    case 'd': return n * 24 * 60 * 60 * 1000;
    case 'w': return n * 7 * 24 * 60 * 60 * 1000;
    case 'm': return n * 30 * 24 * 60 * 60 * 1000;
    default: return 30 * 24 * 60 * 60 * 1000;
  }
}

/**
 * Resolve `{sinceMs, endMs}` from a query object supporting either a
 * rolling window (`window=7d`) or an absolute range (`from=YYYY-MM-DD&
 * to=YYYY-MM-DD` or ISO). Absolute range wins when both present. Dates
 * are interpreted as local time; from = start of day, to = end of day.
 */
function resolveTimeRange(
  q: { window?: string; from?: string; to?: string },
  fallbackWindow: string,
): { sinceMs: number; endMs: number; window: string } {
  const nowMs = Date.now();
  if (q.from || q.to) {
    const fromMs = q.from ? parseDateInput(q.from, 'start') : 0;
    const toMs = q.to ? parseDateInput(q.to, 'end') : nowMs;
    return { sinceMs: fromMs, endMs: Math.min(toMs, nowMs), window: `custom:${q.from ?? ''}..${q.to ?? ''}` };
  }
  const w = q.window ?? fallbackWindow;
  return { sinceMs: nowMs - parseWindow(w), endMs: nowMs, window: w };
}

/**
 * Parse a date input as either an ISO datetime, YYYY-MM-DD (local),
 * or epoch ms. `boundary` decides whether YYYY-MM-DD anchors at
 * start-of-day (00:00) or end-of-day (23:59:59.999).
 */
function parseDateInput(s: string, boundary: 'start' | 'end'): number {
  const trimmed = s.trim();
  // Epoch ms
  if (/^\d{10,13}$/.test(trimmed)) {
    return parseInt(trimmed, 10);
  }
  // YYYY-MM-DD (local): anchor to start or end of day
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const [_, y, m, d] = dateOnly;
    const dt = new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10));
    if (boundary === 'end') dt.setHours(23, 59, 59, 999);
    return dt.getTime();
  }
  // Full ISO datetime
  const isoMs = Date.parse(trimmed);
  if (!Number.isNaN(isoMs)) return isoMs;
  // Fallback: now
  return Date.now();
}

main().catch((e) => { console.error(e); process.exit(1); });
