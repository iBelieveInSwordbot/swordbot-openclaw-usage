/**
 * SQLite session-store scanner.
 *
 * Since the 2026-11-13 OpenClaw storage migration, agents no longer write
 * per-session trajectory JSONL files. Every transcript event now lives in
 * the per-agent store at `agents/<agent>/agent/openclaw-agent.sqlite`,
 * table `transcript_events`. Assistant events still carry the same
 * `message.usage` block, so we reuse the trajectory extractor for costing.
 *
 * We only ever open those databases read-only. The watermark is the last
 * `created_at` seen per database, stored in `file_offsets` (offset column).
 * Ingesting history again is harmless: session ids and message timestamps
 * match the old JSONL rows, so the model_calls UNIQUE key dedupes them.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { getOffset, insertModelCalls, upsertOffset, resolveChannelLabel, ModelCall } from '../db';
import { extractCallsFromRecord } from './trajectory-scanner';

const BATCH = 5000;
// Re-read a small window behind the watermark: events can commit slightly
// out of created_at order across concurrent sessions. UNIQUE dedupes repeats.
const OVERLAP_MS = 5 * 60 * 1000;

/** agent:wozbot:slack:channel:c0aju4x0dg9 -> channel:C0AJU4X0DG9 (the trajectory-era chat_id shape). */
export function chatIdFromSessionKey(key: string | null | undefined): string | null {
  if (!key) return null;
  const m = /^agent:[^:]+:[a-z]+:(channel|group|room|direct|dm):(.+)$/i.exec(key);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const id = m[2];
  // Slack ids are case-insensitive in session keys but upper-case in chat_ids.
  return `${kind}:${/^[a-z0-9]+$/i.test(id) ? id.toUpperCase() : id}`;
}

export async function findAgentStores(openclawRoot: string): Promise<Array<{ agent: string; dbPath: string }>> {
  const agentsDir = path.join(openclawRoot, 'agents');
  let agents: string[] = [];
  try { agents = await fsp.readdir(agentsDir); } catch { return []; }
  const out: Array<{ agent: string; dbPath: string }> = [];
  for (const agent of agents) {
    const dbPath = path.join(agentsDir, agent, 'agent', 'openclaw-agent.sqlite');
    if (fs.existsSync(dbPath)) out.push({ agent, dbPath });
  }
  return out;
}

export function scanAgentStore(
  db: Database.Database,
  agent: string,
  dbPath: string,
): { inserted: number; events: number; errors: number } {
  const key = `sqlite:${dbPath}`;
  const prev = getOffset(db, key);
  let watermark = prev ? Math.max(0, prev.offset - OVERLAP_MS) : 0;
  let maxSeen = prev ? prev.offset : 0;

  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  let inserted = 0, events = 0, errors = 0;
  try {
    const sessionKeys = new Map<string, string>();
    for (const r of src.prepare('SELECT current_session_id AS id, session_key AS key FROM session_nodes').all() as any[]) {
      if (r.id) sessionKeys.set(r.id, r.key);
    }
    const page = src.prepare(`
      SELECT session_id, seq, created_at, event_json, event_zstd
      FROM transcript_events
      WHERE message_role = 'assistant' AND (created_at > ? OR (created_at = ? AND seq > ?))
      ORDER BY created_at, session_id, seq
      LIMIT ${BATCH}`);

    // Keyset pagination on (created_at, seq); session_id breaks ties well enough
    // for paging since UNIQUE handles any repeat.
    let cursorTs = watermark, cursorSeq = -1;
    for (;;) {
      const rows = page.all(cursorTs, cursorTs, cursorSeq) as any[];
      if (rows.length === 0) break;
      const calls: ModelCall[] = [];
      for (const row of rows) {
        events++;
        try {
          const text = row.event_json ?? (row.event_zstd ? zlib.zstdDecompressSync(row.event_zstd).toString('utf8') : null);
          if (!text) continue;
          const rec = JSON.parse(text);
          const { calls: found } = extractCallsFromRecord(rec, { agent, sessionId: row.session_id, filePath: dbPath });
          const chatId = chatIdFromSessionKey(sessionKeys.get(row.session_id));
          for (const c of found) {
            c.chat_id = chatId;
            c.channel = chatId ? resolveChannelLabel(db, chatId) : null;
            calls.push(c);
          }
        } catch { errors++; }
        if (row.created_at > maxSeen) maxSeen = row.created_at;
      }
      inserted += insertModelCalls(db, calls);
      const last = rows[rows.length - 1];
      cursorTs = last.created_at; cursorSeq = last.seq;
      if (rows.length < BATCH) break;
    }
  } finally {
    src.close();
  }
  upsertOffset(db, { path: key, inode: 0, size: 0, offset: maxSeen, last_scanned_ms: Date.now() });
  return { inserted, events, errors };
}

export async function scanAgentStores(db: Database.Database, openclawRoot: string) {
  let stores = 0, inserted = 0, errors = 0;
  for (const { agent, dbPath } of await findAgentStores(openclawRoot)) {
    try {
      const r = scanAgentStore(db, agent, dbPath);
      stores++; inserted += r.inserted; errors += r.errors;
    } catch (e) {
      errors++;
      console.error(`[sqlite-scan] ${agent}: ${(e as Error).message}`);
    }
  }
  return { stores, inserted, errors };
}
