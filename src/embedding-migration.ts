/**
 * Embedding migration.
 *
 * Version history of the search index of an exchange:
 *   0  start vector from all-MiniLM-L6-v2
 *   1  start vector from bge-small-en-v1.5
 *   2  plus keywords, and continuation pieces for text past the start piece (src/pieces.ts)
 *
 * Version 2 needs tables that an older database does not have, and hours of computing for a large one.
 * So it is switched on by hand: `index --upgrade-search` (upgradeSearchIndex) creates the tables, adds
 * every text to the keyword index, which needs no model, and then computes the missing pieces. It can be
 * stopped at any time and goes on where it was. Once it is switched on, each sync also brings a few stale
 * exchanges up to date, such as those that a process still running an older version has stored.
 *
 * The migration has a lock of its own and writes one text at a time, so searches and syncs go on meanwhile.
 */

import path from 'path';
import Database from 'better-sqlite3';
import { acquireFileLock, breathe, releaseFileLock, FileLockHandle } from './file-lock.js';
import { exchangeText, continuationPieces, needsContinuationPieces } from './pieces.js';
import { addPieces, addText, createSearchTables, hasPieces, keywordsComplete, markKeywordsComplete, searchIndexOn,
  vectorBlob } from './search-index.js';
import { textHash } from './db.js';

/** Bump when anything in the embedding pipeline changes (model, dtype, prefix, pieces). */
export const EMBEDDING_VERSION = 2;

/** Rows on this version have a current start vector, but their keywords or pieces may be missing. */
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

/** The version exchanges of this database are brought up to. */
function targetVersion(db: Database.Database): number {
  return searchIndexOn(db) ? EMBEDDING_VERSION : START_ONLY_EMBEDDING_VERSION;
}

export interface StaleRow {
  id: string;
  user_message: string;
  assistant_message: string;
  tools: string | null;
  embedding_version: number;
}

/**
 * Return up to `limit` rows that are not up to date, with their tool names so
 * the caller can reproduce the production exchange-text format.
 */
export function pickStaleBatch(db: Database.Database, limit: number): StaleRow[] {
  return db.prepare(`
    SELECT e.id, e.user_message, e.assistant_message, e.embedding_version,
      (SELECT GROUP_CONCAT(DISTINCT tool_name) FROM tool_calls WHERE exchange_id = e.id) AS tools
    FROM exchanges e
    WHERE e.embedding_version < ?
    LIMIT ?
  `).all(targetVersion(db), limit) as StaleRow[];
}

/**
 * Count rows that are not up to date.
 * Used to decide whether migration is needed and to report progress.
 */
export function countStale(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM exchanges WHERE embedding_version < ?')
    .get(targetVersion(db)) as { c: number }).c;
}

/** Path of the migration lock under the index directory. */
export function getMigrationLockPath(indexDir: string): string {
  return path.join(indexDir, '.embedding-migration.lock');
}

/**
 * The first form of version 2 kept pieces and keywords per exchange, in other tables. True when this
 * database has them: there the index was switched on already, and `upgradeSearchIndex` takes the pieces over.
 */
export function hasPiecesPerExchange(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'exchange_pieces'`).get() !== undefined;
}

async function takeOverPieces(db: Database.Database, pause: () => Promise<void>): Promise<void> {
  // Version 2 only: a row stored again since then has another text, and the pieces are of the old one.
  const pick = db.prepare(`SELECT id, text_hash, user_message, assistant_message FROM exchanges
    WHERE id > ? AND embedding_version = 2 AND id IN (SELECT exchange_id FROM exchange_pieces) ORDER BY id LIMIT 40`);
  const vectors = db.prepare(`SELECT v.embedding FROM exchange_pieces p JOIN vec_pieces v ON v.rowid = p.piece_id
    WHERE p.exchange_id = ? ORDER BY p.piece_index`).pluck();
  for (let last = ''; ;) {
    const rows = pick.all(last) as { id: string; text_hash: string; user_message: string; assistant_message: string }[];
    if (rows.length === 0) break;
    db.transaction(() => {
      for (const row of rows) {
        if (hasPieces(db, row.text_hash)) continue;
        addPieces(db, addText(db, row.text_hash, row.user_message, row.assistant_message), vectors.all(row.id) as Buffer[]);
      }
    }).immediate();
    last = rows[rows.length - 1].id;
    await pause();
  }
  db.transaction(() => db.exec(`DROP TABLE vec_pieces; DROP TABLE exchange_pieces;
    DROP TABLE IF EXISTS exchanges_fts; DROP TABLE IF EXISTS exchange_search_keys`)).immediate();
}

async function addAllKeywords(db: Database.Database, pause: () => Promise<void>): Promise<void> {
  const pick = db.prepare(`SELECT rowid AS n, text_hash, user_message, assistant_message FROM exchanges
    WHERE rowid > ? ORDER BY rowid LIMIT 40`);
  for (let last = 0; ;) {
    const rows = pick.all(last) as { n: number; text_hash: string | null; user_message: string; assistant_message: string }[];
    if (rows.length === 0) break;
    db.transaction(() => {
      for (const { text_hash, user_message, assistant_message } of rows) {
        if (text_hash) addText(db, text_hash, user_message, assistant_message);
      }
    }).immediate();
    last = rows[rows.length - 1].n;
    await pause();
  }
  markKeywordsComplete(db);
}

/**
 * Exchanges without a hash were stored by an older version, which knows nothing of the tables here: give them
 * the hash and their keywords. It may have called a long one complete although its pieces are missing, for
 * example when its tables were taken over in that moment. That one becomes stale, and gets them.
 */
async function addHashes(db: Database.Database, pause: () => Promise<void>): Promise<void> {
  const pick = db.prepare(`SELECT id, user_message, assistant_message, embedding_version FROM exchanges
    WHERE text_hash IS NULL LIMIT 40`);
  const store = db.prepare('UPDATE exchanges SET text_hash = ?, embedding_version = ? WHERE id = ? AND text_hash IS NULL');
  for (;;) {
    const rows = pick.all() as StaleRow[];
    if (rows.length === 0) return;
    db.transaction(() => {
      const old = hasPiecesPerExchange(db)
        ? db.prepare('SELECT 1 FROM exchange_pieces WHERE exchange_id = ? LIMIT 1') : undefined;
      for (const { id, user_message: user, assistant_message: assistant, embedding_version: v } of rows) {
        const hash = textHash(user, assistant);
        // Far below the limit, because the names of the tools count too.
        const complete = user.length + assistant.length < 1000 || hasPieces(db, hash) || old?.get(id) !== undefined;
        store.run(hash, complete ? v : Math.min(v, START_ONLY_EMBEDDING_VERSION), id);
        addText(db, hash, user, assistant);
      }
    }).immediate();
    await pause();
  }
}

/** The + keeps SQLite from going through all stale rows, for every single text, instead of the few with this hash. */
export const MARK_COPIES = 'UPDATE exchanges SET embedding_version = ? WHERE text_hash = ? AND +embedding_version = ?';

/**
 * Bring stale exchanges up to date until about `budget` pieces were embedded or nothing is left. A copy
 * of a text that has its pieces costs nothing. Protected by the migration lock; does nothing if another
 * process holds it. `pause` runs between two embeddings: it may throw to stop.
 *
 * Returns the number of exchanges brought up to date, or null when locked out.
 */
export async function runMigrationBatch(
  db: Database.Database,
  indexDir: string,
  budget: number,
  embedPiece: PieceEmbedder,
  pause: () => Promise<void> = breathe,
): Promise<number | null> {
  if (countStale(db) === 0) return 0;
  const lock = acquireMigrationLock(getMigrationLockPath(indexDir));
  if (!lock) return null;
  const rest = async () => { await pause(); await breathe(lock); };
  try {
    const on = searchIndexOn(db);
    const target = targetVersion(db);
    if (on) await addHashes(db, rest);

    let done = 0;
    for (let embedded = 0; embedded < budget;) {
      const rows = pickStaleBatch(db, 50);
      if (rows.length === 0) break;
      for (const row of rows) {
        if (embedded >= budget) break;
        const { user_message: user, assistant_message: assistant } = row;
        const text = exchangeText(user, assistant, row.tools ? row.tools.split(',') : undefined);
        const hash = textHash(user, assistant);
        // Computed outside the transaction, so nobody waits for it.
        const embed = async (piece: string) => { embedded++; await rest(); return embedPiece(piece); };
        const start = row.embedding_version < START_ONLY_EMBEDDING_VERSION ? await embed(text) : null;
        const pieces: number[][] = [];
        if (on && needsContinuationPieces(text) && !hasPieces(db, hash)) {
          for (const piece of continuationPieces(text)) pieces.push(await embed(piece));
        }
        await rest();
        done += db.transaction(() => {
          // A sync may have replaced or removed the exchange meanwhile.
          const now = db.prepare('SELECT user_message u, assistant_message a FROM exchanges WHERE id = ?')
            .get(row.id) as { u: string; a: string } | undefined;
          if (now?.u !== user || now.a !== assistant) return 0;
          if (start) {
            db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(row.id);
            db.prepare('INSERT INTO vec_exchanges (id, embedding) VALUES (?, ?)').run(row.id, vectorBlob(start));
          }
          if (on) addPieces(db, addText(db, hash, user, assistant), pieces);
          const self = db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id = ? AND embedding_version < ?')
            .run(target, row.id, target).changes;
          return !on ? self : self + db.prepare(MARK_COPIES).run(target, hash, START_ONLY_EMBEDDING_VERSION).changes;
        }).immediate();
      }
    }
    return done;
  } finally {
    releaseMigrationLock(lock);
  }
}

/**
 * Switch the piece and keyword index on for an existing database: create its tables, add all keywords, and
 * take over pieces of the earlier form. Needs no model. Safe to repeat; an interrupted run is continued.
 * Returns false when another process is at it.
 */
export async function upgradeSearchIndex(
  db: Database.Database,
  indexDir: string,
  pause: () => Promise<void> = breathe,
): Promise<boolean> {
  if (keywordsComplete(db) && !hasPiecesPerExchange(db)) return true;
  const lock = acquireMigrationLock(getMigrationLockPath(indexDir));
  if (!lock) return false;
  const rest = async () => { await pause(); await breathe(lock); };
  try {
    createSearchTables(db);
    await addHashes(db, rest);
    if (!keywordsComplete(db)) await addAllKeywords(db, rest);
    if (hasPiecesPerExchange(db)) await takeOverPieces(db, rest);
    return true;
  } finally {
    releaseMigrationLock(lock);
  }
}
