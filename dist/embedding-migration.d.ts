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
import Database from 'better-sqlite3';
import { acquireFileLock, releaseFileLock, FileLockHandle } from './file-lock.js';
/** Bump when anything in the embedding pipeline changes (model, dtype, prefix, pieces). */
export declare const EMBEDDING_VERSION = 2;
/** Rows on this version have a current start vector, but their keywords or pieces may be missing. */
export declare const START_ONLY_EMBEDDING_VERSION = 1;
/** Embeds one piece of text (the start piece or a continuation piece). */
export type PieceEmbedder = (text: string) => Promise<number[]>;
/**
 * Lock primitives for the migration are the same as for sync (#97) and any
 * other once-per-machine background task — see src/file-lock.ts for the shape.
 * Re-exported here so existing call sites keep their original import names.
 */
export type MigrationLockHandle = FileLockHandle;
export declare const acquireMigrationLock: typeof acquireFileLock;
export declare const releaseMigrationLock: typeof releaseFileLock;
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
export declare function pickStaleBatch(db: Database.Database, limit: number): StaleRow[];
/**
 * Count rows that are not up to date.
 * Used to decide whether migration is needed and to report progress.
 */
export declare function countStale(db: Database.Database): number;
/** Path of the migration lock under the index directory. */
export declare function getMigrationLockPath(indexDir: string): string;
/**
 * The first form of version 2 kept pieces and keywords per exchange, in other tables. True when this
 * database has them: there the index was switched on already, and `upgradeSearchIndex` takes the pieces over.
 */
export declare function hasPiecesPerExchange(db: Database.Database): boolean;
/** The + keeps SQLite from going through all stale rows, for every single text, instead of the few with this hash. */
export declare const MARK_COPIES = "UPDATE exchanges SET embedding_version = ? WHERE text_hash = ? AND +embedding_version = ?";
/**
 * Bring stale exchanges up to date until about `budget` pieces were embedded or nothing is left. A copy
 * of a text that has its pieces costs nothing. Protected by the migration lock; does nothing if another
 * process holds it. `pause` runs between two embeddings: it may throw to stop.
 *
 * Returns the number of exchanges brought up to date, or null when locked out.
 */
export declare function runMigrationBatch(db: Database.Database, indexDir: string, budget: number, embedPiece: PieceEmbedder, pause?: () => Promise<void>): Promise<number | null>;
/**
 * Switch the piece and keyword index on for an existing database: create its tables, add all keywords, and
 * take over pieces of the earlier form. Needs no model. Safe to repeat; an interrupted run is continued.
 * Returns false when another process is at it.
 */
export declare function upgradeSearchIndex(db: Database.Database, indexDir: string, pause?: () => Promise<void>): Promise<boolean>;
