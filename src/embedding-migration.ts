/**
 * Embedding migration.
 *
 * Version history of the per-exchange search index:
 *   0  start vector from all-MiniLM-L6-v2
 *   1  start vector from bge-small-en-v1.5
 *   2  plus continuation pieces for text past the start piece (src/pieces.ts)
 *
 * Existing databases carry rows on older versions. This module provides the
 * primitives for an incremental, lock-protected, resumable background
 * migration that brings stale rows up to date in batches during sync. A row on
 * version 1 keeps its start vector and only gets continuation pieces, so short
 * exchanges cost nothing; a row on version 0 also gets a new start vector.
 * Every run first adds all missing exchanges to the keyword index, which
 * needs no model.
 *
 *   EMBEDDING_VERSION   — bumped any time the encoder pipeline changes
 *   acquire/release lock — file-based with PID-liveness fallback
 *   pickStaleBatch       — find rows whose embedding_version is behind
 *   recordReembedded     — atomic update of the vectors + version bump
 */

import path from 'path';
import Database from 'better-sqlite3';
import { acquireFileLock, releaseFileLock, FileLockHandle } from './file-lock.js';
import { exchangeText, continuationPieces } from './pieces.js';
import { ensureSearchTables, replaceContinuationPieces, backfillKeywordIndex } from './search-index.js';

/** Bump when anything in the embedding pipeline changes (model, dtype, prefix, pieces). */
export const EMBEDDING_VERSION = 2;

/**
 * Rows on this version have a current start vector but no continuation
 * pieces yet. Rows below it also need a new start vector.
 */
export const START_ONLY_EMBEDDING_VERSION = 1;

/** Embeds one piece of text (the start piece or a continuation piece). */
export type PieceEmbedder = (text: string) => Promise<number[]>;

/**
 * Lock primitives for the migration are the same as for sync (#97) and any
 * other once-per-machine background task — see src/file-lock.ts for the shape.
 * Re-exported here so existing call sites keep their original import names.
 */
export type MigrationLockHandle = FileLockHandle;
export const acquireMigrationLock = acquireFileLock;
export const releaseMigrationLock = releaseFileLock;

export interface StaleRow {
  id: string;
  user_message: string;
  assistant_message: string;
  tools: string | null;
  embedding_version: number;
}

/**
 * Return up to `limit` rows whose embedding_version is older than
 * EMBEDDING_VERSION, joined with their tool names so the caller can
 * reproduce the production exchange-text format.
 */
export function pickStaleBatch(db: Database.Database, limit: number): StaleRow[] {
  return db.prepare(`
    SELECT
      e.id,
      e.user_message,
      e.assistant_message,
      e.embedding_version,
      GROUP_CONCAT(DISTINCT tc.tool_name) AS tools
    FROM exchanges e
    LEFT JOIN tool_calls tc ON tc.exchange_id = e.id
    WHERE e.embedding_version < ?
    GROUP BY e.id
    LIMIT ?
  `).all(EMBEDDING_VERSION, limit) as StaleRow[];
}

/**
 * Store a row's new vectors and stamp its embedding_version. `embedding` is
 * the new start vector, or null to keep the current one; `continuations`
 * replaces the row's continuation pieces. Wrap each batch's calls in a single
 * transaction at the caller for durability; this function executes its
 * statements in order without starting its own transaction.
 */
export function recordReembedded(
  db: Database.Database,
  id: string,
  embedding: number[] | null,
  continuations: number[][] = [],
): void {
  if (embedding) {
    db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(id);
    db.prepare('INSERT INTO vec_exchanges (id, embedding) VALUES (?, ?)')
      .run(id, Buffer.from(new Float32Array(embedding).buffer));
  }
  replaceContinuationPieces(db, id, continuations);
  db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ?')
    .run(EMBEDDING_VERSION, id);
}

/**
 * Count rows whose embedding is older than the current version.
 * Used to decide whether migration is needed and to report progress.
 */
export function countStale(db: Database.Database): number {
  const row = db.prepare(
    'SELECT COUNT(*) AS c FROM exchanges WHERE embedding_version < ?'
  ).get(EMBEDDING_VERSION) as { c: number };
  return row.c;
}

/** Path of the migration lock under the index directory. */
export function getMigrationLockPath(indexDir: string): string {
  return path.join(indexDir, '.embedding-migration.lock');
}

/**
 * Run a single migration batch: bring up to `batchSize` rows whose
 * embedding_version is behind up to date. Rows on version 1 get continuation
 * pieces only (nothing to embed when the exchange fits in the start piece);
 * rows on version 0 also get a new start vector. Before that, every exchange
 * missing from the keyword index is added to it. Lock-protected; exits
 * silently if another process holds the lock.
 *
 * Returns the number of rows brought up to date (0 if nothing to do or locked out).
 */
export async function runMigrationBatch(
  db: Database.Database,
  indexDir: string,
  batchSize: number,
  embedPiece: PieceEmbedder,
): Promise<number> {
  const remaining = countStale(db);
  if (remaining === 0) return 0;

  const lockPath = getMigrationLockPath(indexDir);
  const lock = acquireMigrationLock(lockPath);
  if (!lock) {
    console.error(`episodic-memory: another process is migrating embeddings (${remaining} rows still stale); skipping`);
    return 0;
  }

  try {
    ensureSearchTables(db);
    const indexed = backfillKeywordIndex(db);
    if (indexed > 0) {
      console.error(`episodic-memory: added ${indexed} exchange(s) to the keyword index`);
    }

    const rows = pickStaleBatch(db, batchSize);
    if (rows.length === 0) return 0;

    console.error(`episodic-memory: updating search vectors for a batch of ${rows.length} (${remaining} stale total)...`);

    // Compute embeddings outside the transaction (async work),
    // then write atomically (one transaction per batch for durability).
    const updates: Array<{ id: string; start: number[] | null; continuations: number[][] }> = [];
    for (const row of rows) {
      const tools = row.tools ? row.tools.split(',') : undefined;
      const text = exchangeText(row.user_message, row.assistant_message, tools);
      const start = row.embedding_version < START_ONLY_EMBEDDING_VERSION ? await embedPiece(text) : null;
      const continuations: number[][] = [];
      for (const piece of continuationPieces(text)) continuations.push(await embedPiece(piece));
      updates.push({ id: row.id, start, continuations });
    }
    const writeTx = db.transaction((items: typeof updates) => {
      for (const item of items) recordReembedded(db, item.id, item.start, item.continuations);
    });
    writeTx(updates);
    return updates.length;
  } finally {
    releaseMigrationLock(lock);
  }
}
