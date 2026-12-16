import Database from 'better-sqlite3';
import { ConversationExchange } from './types.js';
export declare function migrateSchema(db: Database.Database): void;
/**
 * Earlier versions created `tool_calls` with a plain
 * `FOREIGN KEY (exchange_id) REFERENCES exchanges(id)`.
 * Without ON DELETE CASCADE, deleting an exchange that had tool calls
 * raised SQLITE_CONSTRAINT_FOREIGNKEY (#81), and orphans accumulated.
 *
 * This migration:
 *   1. Detects the legacy schema by inspecting sqlite_master.sql.
 *   2. Drops orphaned tool_calls rows.
 *   3. Recreates the table with ON DELETE CASCADE and copies surviving rows.
 */
export declare function migrateToolCallsCascade(db: Database.Database): void;
export declare function initDatabase(): Database.Database;
/**
 * Store an exchange with its search index entries.
 *
 * `embeddings` is what generateExchangeEmbeddings returns: the start vector,
 * then one vector per continuation piece. A single vector (the start vector
 * only, as older callers pass) is accepted too; a long exchange stored that
 * way is stamped START_ONLY_EMBEDDING_VERSION, so the embedding migration
 * adds its continuation pieces later.
 */
export declare function insertExchange(db: Database.Database, exchange: ConversationExchange, embeddings: number[] | number[][], toolNames?: string[]): void;
export declare function getAllExchanges(db: Database.Database): Array<{
    id: string;
    archivePath: string;
}>;
export declare function getFileLastIndexed(db: Database.Database, archivePath: string): number | null;
export declare function deleteExchange(db: Database.Database, id: string): void;
