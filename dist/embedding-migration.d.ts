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
import Database from 'better-sqlite3';
import { acquireFileLock, releaseFileLock, FileLockHandle } from './file-lock.js';
/** Bump when anything in the embedding pipeline changes (model, dtype, prefix, pieces). */
export declare const EMBEDDING_VERSION = 2;
/**
 * Rows on this version have a current start vector but no continuation
 * pieces yet. Rows below it also need a new start vector.
 */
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
 * Return up to `limit` rows whose embedding_version is older than
 * EMBEDDING_VERSION, joined with their tool names so the caller can
 * reproduce the production exchange-text format.
 */
export declare function pickStaleBatch(db: Database.Database, limit: number): StaleRow[];
/**
 * Store a row's new vectors and stamp its embedding_version. `embedding` is
 * the new start vector, or null to keep the current one; `continuations`
 * replaces the row's continuation pieces. Wrap each batch's calls in a single
 * transaction at the caller for durability; this function executes its
 * statements in order without starting its own transaction.
 */
export declare function recordReembedded(db: Database.Database, id: string, embedding: number[] | null, continuations?: number[][]): void;
/**
 * Count rows whose embedding is older than the current version.
 * Used to decide whether migration is needed and to report progress.
 */
export declare function countStale(db: Database.Database): number;
/** Path of the migration lock under the index directory. */
export declare function getMigrationLockPath(indexDir: string): string;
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
export declare function runMigrationBatch(db: Database.Database, indexDir: string, batchSize: number, embedPiece: PieceEmbedder): Promise<number>;
